// What Activity observed, kept across restarts in <dataDir>/activity-time.json for Dashboard's
// Time view (#422):
// - `days`: per local day, conversation and working folder, how long a conversation worked, how
//   long it waited for an approval or an answer, and how long it waited for the next prompt after
//   a finished turn, with the waits' durations for medians. Kept 13 months, as token-usage.json.
// - `recent`: each Activity row's latest intervals (activity-history.js), so the timeline's longer
//   periods survive a restart. Kept 24 hours, at most RECENT_ROWS rows of RECENT_SPANS intervals.
// Only one-way hashes of conversation IDs, states, times, durations and working folders are kept,
// never a title, a prompt or a reply.
//
// The counting rules (docs/usage.md):
// - A family (a parent and its subagents) is one conversation, in the state Activity shows for it.
// - Time counts only while Worktabs observes the conversation. A gap (the app closed, the tab
//   stopped, a row restored after a restart) ends what was open and starts nothing.
// - A wait for the next prompt starts when a turn ends while observed and counts at most
//   PROMPT_CAP, so a conversation left open overnight does not swamp the totals.
// - Medians use only waits that ended with an answer or a prompt. Time cut short by a gap still
//   counts in the totals.
//
// Runs no Electron code, so the tests can load it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { dayOf, monthStart } = require('../local-date');
const { readSavedSync } = require('../read-saved');
const { replaceFileSync } = require('../replace-file');
const { WINDOW_MS } = require('./activity-history');

const FILE = 'activity-time.json';
const VERSION = 1;
// Twelve months for the Monthly view, and the month before it (as token-usage.js).
const KEEP_MONTHS = 13;
const PROMPT_CAP = 60 * 60 * 1000;
const RECENT_ROWS = 256;
const RECENT_SPANS = 256;
// Durations kept per entry and kind for medians. A day of one conversation rarely has more.
const MAX_SAMPLES = 200;
// Conversations per day and folder. More share one entry per folder, so the totals stay right.
const MAX_ENTRIES = 256;
const SAVE_DELAY = 30 * 1000;

/**
 * @typedef {{ folder: string, work: number, approval: number, prompt: number, approvals: number,
 *   prompts: number, approvalTimes: number[], promptTimes: number[] }} Entry
 * Times in milliseconds; the durations for medians in seconds.
 * @typedef {{ spans: [string, number, number | null][], completedAt: number | null }} SavedTrack
 * @typedef {{ version: number, savedAt: number, days: Record<string, Record<string, Entry>>,
 *   recent: Record<string, SavedTrack> }} ActivityState
 * @typedef {{ kind: 'working' | 'waiting' | 'finished', since: number, counted: number, folder: string, turnEnd: number | null }} Live
 * `since`: when the state began, for a wait's duration; `counted`: how far its time is already in `days`.
 * @typedef {{ id: string, folder: string, state: string | null }} Family a family's state, null when not observed
 * @typedef {{ id: string, spans: { state: string, start: number, end: number | null }[], completedAt: number | null }} Timeline
 */

function nextMidnight(time) {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

const hash = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isTime = (value) => Number.isFinite(value) && value >= 0;

/** @returns {ActivityState} */
function emptyState() {
  return { version: VERSION, savedAt: 0, days: {}, recent: {} };
}

/** @param {string} folder @returns {Entry} */
function emptyEntry(folder) {
  return { folder, work: 0, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] };
}

/** @param {any} entry */
function validEntry(entry) {
  return isObject(entry) && typeof entry.folder === 'string'
    && ['work', 'approval', 'prompt', 'approvals', 'prompts'].every((key) => isTime(entry[key]))
    && ['approvalTimes', 'promptTimes'].every((key) => Array.isArray(entry[key]) && entry[key].every(isTime));
}

/** @param {any} track */
function validTrack(track) {
  return isObject(track) && Array.isArray(track.spans) && (track.completedAt === null || isTime(track.completedAt))
    && track.spans.every((span) => Array.isArray(span) && ['working', 'waiting'].includes(span[0]) && isTime(span[1])
      && (span[2] === null || (isTime(span[2]) && span[2] >= span[1])));
}

/** @param {ActivityState['days']} days @param {ActivityState['days']} observed added to `days` */
function mergeDays(days, observed) {
  for (const [day, entries] of Object.entries(observed)) {
    for (const [id, entry] of Object.entries(entries)) {
      const into = entryOf(days, day, id, entry.folder);
      for (const field of /** @type {const} */ (['work', 'approval', 'prompt', 'approvals', 'prompts'])) into[field] += entry[field];
      for (const field of /** @type {const} */ (['approvalTimes', 'promptTimes'])) into[field] = [...into[field], ...entry[field]].slice(0, MAX_SAMPLES);
    }
  }
}

/** @param {ActivityState['days']} days @param {string} day @param {string} id @param {string} folder @returns {Entry} */
function entryOf(days, day, id, folder) {
  const entries = (days[day] ||= {});
  const key = !entries[id] && Object.keys(entries).length >= MAX_ENTRIES ? hash(`\n${folder}`) : id;
  return (entries[key] ||= emptyEntry(folder));
}

class ActivityLog {
  /**
   * @param {{ dataDir: string, timelines?: () => Timeline[], now?: () => number,
   *   schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void }} options
   * `timelines`: Activity's rows and their intervals now (ConversationStore.timelines).
   */
  constructor({ dataDir, timelines = () => [], now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
    this.file = path.join(dataDir, FILE);
    this.timelines = timelines;
    this.now = now;
    this.schedule = schedule;
    this.cancel = cancel;
    /** @type {ActivityState | null} */
    this.loaded = null;
    // Until the file can be read, nothing is saved (#772).
    /** @type {Error | null} */
    this.readError = null;
    /** @type {Map<string, Live>} keyed by the hash of the family's ID */
    this.live = new Map();
    this.timer = null;
    this.stopped = false;
  }

  /** @returns {ActivityState} */
  get state() {
    if (!this.loaded) this.load();
    return /** @type {ActivityState} */ (this.loaded);
  }

  // Adds what was observed while the file could not be read to what it holds.
  load() {
    let text;
    try {
      text = readSavedSync(this.file, Boolean(this.readError));
    } catch (error) {
      this.readError = error;
      this.loaded ||= emptyState();
      // So that a save tries again even if nothing is observed.
      this.touch();
      return;
    }
    const state = this.parse(text);
    if (this.loaded) mergeDays(state.days, this.loaded.days);
    this.loaded = state;
    this.readError = null;
  }

  // A file that does not parse, or whose parts are not what this version writes, starts empty. One
  // bad entry or row is dropped alone.
  /** @param {string | null} text @returns {ActivityState} */
  parse(text) {
    const state = emptyState();
    try {
      const saved = JSON.parse(text ?? 'null');
      if (saved?.version !== VERSION || !isObject(saved.days) || !isObject(saved.recent)) return state;
      state.savedAt = isTime(saved.savedAt) ? saved.savedAt : 0;
      for (const [day, entries] of Object.entries(saved.days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isObject(entries)) continue;
        for (const [key, entry] of Object.entries(entries)) if (validEntry(entry)) (state.days[day] ||= {})[key] = entry;
      }
      // An interval still open then ended where the record did: what came after was not observed.
      for (const [key, track] of Object.entries(saved.recent)) {
        if (!validTrack(track)) continue;
        const spans = track.spans.map(([kind, start, end]) => [kind, start, Math.min(end ?? state.savedAt, state.savedAt)]);
        state.recent[key] = { spans: spans.filter((span) => span[2] > span[1]), completedAt: track.completedAt };
      }
    } catch {}
    return state;
  }

  /**
   * The intervals saved for an Activity row before the restart, once. null when there are none in
   * the last 24 hours.
   * @param {string} id
   * @returns {{ spans: { state: string, start: number, end: number }[], completedAt: number | null } | null}
   */
  recall(id) {
    const key = hash(id);
    const track = this.state.recent[key];
    if (!track) return null;
    delete this.state.recent[key];
    const from = this.now() - WINDOW_MS;
    const spans = track.spans.map(([state, start, end]) => ({ state, start, end: end ?? start })).filter((span) => span.end > from);
    const completedAt = track.completedAt !== null && track.completedAt >= from ? track.completedAt : null;
    return spans.length || completedAt !== null ? { spans, completedAt } : null;
  }

  /**
   * Takes the states of the families Activity shows now. A family that is gone or no longer
   * observed ends what it had open.
   * @param {Family[]} families
   */
  sync(families, at = this.now()) {
    if (this.stopped) return;
    const seen = new Set();
    for (const family of families) {
      if (!family.state) continue;
      const key = hash(family.id);
      seen.add(key);
      this.observe(key, family.folder, family.state, at);
    }
    for (const key of [...this.live.keys()]) if (!seen.has(key)) this.observe(key, '', null, at);
    if (this.counting(at)) this.touch();
  }

  // Whether an open state still adds time: then saves go on, so that what has elapsed is kept
  // (save) even if the app does not quit cleanly.
  counting(at) {
    return [...this.live.values()].some((live) => live.kind !== 'finished' || (live.turnEnd !== null && at < live.turnEnd + PROMPT_CAP));
  }

  /** @param {string} key @param {string} folder @param {string | null} state @param {number} at */
  observe(key, folder, state, at) {
    const live = this.live.get(key);
    /** @type {Live['kind'] | null} */
    const kind = state === 'working' || state === 'waiting' ? state : state ? 'finished' : null;
    if (live && live.kind === kind) {
      // A move to another folder (Claude following a worktree) gives the time so far to the old
      // one. The wait goes on, for its duration.
      if (folder && folder !== live.folder) {
        if (at >= live.counted) this.close(this.state.days, key, live, at, false);
        live.counted = Math.max(live.counted, at);
        live.folder = folder;
        this.touch();
      }
      return;
    }
    if (live && at >= live.counted) this.close(this.state.days, key, live, at, kind !== null);
    if (!kind) this.live.delete(key);
    else {
      // A turn ends when the family stops working or waiting. A finished state seen first (a row
      // loaded idle or done) starts no wait.
      const turnEnd = kind === 'finished' && live && live.kind !== 'finished' ? at : null;
      this.live.set(key, { kind, since: at, counted: at, folder: folder || live?.folder || '', turnEnd });
    }
    this.touch();
  }

  /**
   * Adds what `live` held until `at` to `days`. `answered`: the family is still observed, so a wait
   * that ends here gives a duration for the medians.
   * @param {ActivityState['days']} days @param {string} key @param {Live} live @param {number} at @param {boolean} answered
   */
  close(days, key, live, at, answered) {
    if (live.kind === 'working') this.add(days, key, live.folder, 'work', live.counted, at);
    else if (live.kind === 'waiting') {
      this.add(days, key, live.folder, 'approval', live.counted, at);
      if (answered) this.sample(days, key, live.folder, 'approval', live.since, at - live.since);
    } else if (live.turnEnd !== null) {
      const end = Math.min(at, live.turnEnd + PROMPT_CAP);
      this.add(days, key, live.folder, 'prompt', live.counted, end);
      if (answered) this.sample(days, key, live.folder, 'prompt', live.turnEnd, end - live.turnEnd);
    }
  }

  /** @param {ActivityState['days']} days @param {string} key @param {string} folder @param {string} day @returns {Entry} */
  entry(days, key, folder, day) {
    return entryOf(days, day, hash(`${key}\n${folder}`), folder);
  }

  // Splits a stretch at local midnights, so each day gets its own part.
  /** @param {ActivityState['days']} days @param {string} key @param {string} folder @param {'work' | 'approval' | 'prompt'} field @param {number} from @param {number} to */
  add(days, key, folder, field, from, to) {
    for (let start = from; start < to;) {
      const end = Math.min(to, nextMidnight(start));
      this.entry(days, key, folder, dayOf(start))[field] += end - start;
      start = end;
    }
  }

  // A wait's duration belongs to the day it started.
  /** @param {ActivityState['days']} days @param {string} key @param {string} folder @param {'approval' | 'prompt'} kind @param {number} start @param {number} duration */
  sample(days, key, folder, kind, start, duration) {
    const entry = this.entry(days, key, folder, dayOf(start));
    entry[kind === 'approval' ? 'approvals' : 'prompts'] += 1;
    const times = kind === 'approval' ? entry.approvalTimes : entry.promptTimes;
    if (times.length < MAX_SAMPLES) times.push(Math.round(duration / 1000));
  }

  /**
   * Every entry, with what is open now counted up to `now` (without durations: those waits have
   * not ended).
   * @returns {(Entry & { day: string })[]}
   */
  entries(now = this.now()) {
    /** @type {ActivityState['days']} */
    const open = {};
    for (const [key, live] of this.live) if (now >= live.counted) this.close(open, key, live, now, false);
    return [this.state.days, open].flatMap((days) => Object.entries(days)
      .flatMap(([day, entries]) => Object.values(entries).map((entry) => ({ ...entry, day }))));
  }

  // Saves soon: once per SAVE_DELAY at most, as a burst of hooks changes the states, and again
  // while time counts.
  touch() {
    if (this.timer || this.stopped) return;
    this.timer = this.schedule(() => {
      this.timer = null;
      this.save();
      if (this.counting(this.now())) this.touch();
    }, SAVE_DELAY);
    this.timer?.unref?.();
  }

  // The first day kept: the first of the month KEEP_MONTHS - 1 months back.
  keepFrom(now) {
    return dayOf(monthStart(now, KEEP_MONTHS - 1));
  }

  // Activity's rows now, and the saved ones no row has taken back yet: the latest RECENT_ROWS,
  // each with its latest RECENT_SPANS intervals in the last 24 hours.
  /** @returns {Record<string, SavedTrack>} */
  recent(now) {
    const from = now - WINDOW_MS;
    /** @type {Map<string, SavedTrack>} */
    const rows = new Map(Object.entries(this.state.recent));
    for (const { id, spans, completedAt } of this.timelines()) {
      // Only after a late read: a row that came before it could not recall these.
      const saved = rows.get(hash(id));
      rows.set(hash(id), {
        spans: [...(saved?.spans || []), ...spans.map(({ state, start, end }) => /** @type {[string, number, number | null]} */ ([state, start, end]))],
        completedAt: completedAt ?? saved?.completedAt ?? null,
      });
    }
    const last = (track) => Math.max(track.completedAt ?? 0, ...track.spans.map((span) => span[2] ?? now));
    const kept = [...rows]
      .map(([key, track]) => /** @type {[string, SavedTrack]} */ ([key, {
        spans: track.spans.filter((span) => (span[2] ?? now) > from).slice(-RECENT_SPANS),
        completedAt: track.completedAt !== null && track.completedAt >= from ? track.completedAt : null,
      }]))
      .filter(([, track]) => track.spans.length || track.completedAt !== null)
      .sort((a, b) => last(b[1]) - last(a[1]))
      .slice(0, RECENT_ROWS);
    return Object.fromEntries(kept);
  }

  // Synchronous, for the last write when the app quits. Each write replaces the whole file, with
  // what is open counted up to now (without durations), so a crash loses at most SAVE_DELAY.
  save() {
    if (this.timer) this.cancel(this.timer);
    this.timer = null;
    if (this.readError) this.load();
    const now = this.now();
    const state = this.state;
    if (this.readError) return;
    const first = this.keepFrom(now);
    for (const day of Object.keys(state.days)) if (day < first) delete state.days[day];
    const days = this.live.size ? structuredClone(state.days) : state.days;
    for (const [key, live] of this.live) if (now >= live.counted) this.close(days, key, live, now, false);
    const text = JSON.stringify({ version: VERSION, savedAt: now, days, recent: this.recent(now) });
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      replaceFileSync(this.file, text);
    } catch {
      // Kept in memory for the next save or quit.
    }
  }

  // The app quits: what is open counts until now, then the last write. Later changes (the tabs
  // closing) are not observations.
  stop() {
    if (this.stopped) return;
    this.sync([]);
    this.stopped = true;
    this.save();
  }
}

module.exports = { ActivityLog, FILE, PROMPT_CAP, RECENT_ROWS, RECENT_SPANS, MAX_SAMPLES, MAX_ENTRIES, SAVE_DELAY, dayOf, hash };
