// Token usage per day, working folder, git branch, agent and model, read from the agents' own logs
// (each agent's logs.js) and kept in <dataDir>/token-usage.json. Only numbers, model names, dates, folders,
// branch names and the log files' read positions are kept, never a prompt, a reply or a tool's
// contents. The branch ties tokens to pull requests (pull-usage.js); '' is a call outside git, on
// a detached HEAD, or from a Codex rollout that does not say.
//
// The logs are read from where the last read stopped, so opening the Dashboard does not parse
// them again. A call is counted once:
// - Claude Code writes a call once per content block, and a forked subagent's transcript starts
//   with a copy of its parent's calls. Claude calls are counted once by their message ID, and
//   Codex calls by their time and totals (a rollout moved to archived_sessions right after a read).
// - A resumed or forked conversation, or a log moved to an archive, can start a new file with
//   a copy of older calls. After a source's first read, a call older than that read (less a
//   margin for calls still being written then) can only be such a copy.
// - The last line of a log still being written is read when it is complete.
// - A source counts as read when all its logs were. If one cannot be read, or the read is stopped,
//   the others are counted, but the time of the last read stays (`incomplete`): the older calls left
//   out would be taken for copies later. Copies of the calls counted meanwhile are not older than
//   that time, so the hashes of these calls are kept until then (#775).
//
// A call goes to the worktree its conversation works in: the last known worktree a tool call
// pointed into, in that log file (worktree-paths.js), with the branch that worktree had when it
// was read. Before any, the log's own folder and branch. The worktree followed is kept with the
// file's read position, and the worktrees found (`worktrees`), so a removed one keeps its branch.
//
// Remove after about 2027-01-20 (v0.30): token-usage.json version 1 from v0.26.0. See #485.
// Version 1 had no branches. A version 1 file is read again from the start once, and its counts
// are kept aside (`legacy`) meanwhile, so that the days of logs the agents deleted since (Claude
// Code keeps transcripts for 30 days by default) are not lost. The calls moved to other folders
// make the old and new counts of a folder differ, so days() compares each day, agent and model
// across folders: where the old file counted more calls (its logs are gone), it shows the old
// counts as they were, with the calls the old file cannot have counted (`fresh`), else the new ones. A call is fresh when it lies past where the old file
// had read its log file, or comes from a source the old file never read. A Codex rollout moved to
// archived_sessions since keeps its name, which finds where the old file had read it before the
// move. In a log file the old file had not read, or one replaced since (shorter than that read),
// or a moved rollout whose name the old file had read more than once, it is fresh when it is later
// than the old file's read of that source. Its time alone cannot say more: a call written while
// that read ran can be later than when it started and still be counted by it. Once every source
// the old file had read has been read again, that is kept for good and `legacy` goes.
//
// Fix rounds (prompts the user sent after a turn ended, usage-logs.js Prompt) are counted beside the
// tokens, in `rounds` by day, folder, branch and agent, placed as calls are and counted once by
// their IDs. Only their number is kept. `roundsSince` says when they started counting: 0 when the
// logs were read from the start, or when a version 1 file was read again, since the days kept from
// its deleted logs have none. A pull request whose tokens start before that day has no known fix
// rounds (usage-view.js).
//
// Any other file, such as one in a format only development builds wrote, is read again from the
// start like a missing one.
//
// Runs no Electron code, so the tests can load it.
const crypto = require('node:crypto');
const { crc32 } = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { providerOf } = require('../agents/providers');
const { readSavedSync } = require('../read-saved');
const { replaceFileSync } = require('../replace-file');
const { dayOf, monthStart } = require('../local-date');
const { own, setOwn } = require('../util');
const { PARTS } = require('./usage-logs');
const { folderKey, worktreeFinder } = require('./worktree-paths');

// usage.json is Claude's limits (usage.js).
const FILE = 'token-usage.json';
const VERSION = 3;
// A call is written when its reply ends, with the time it started. Allow for a long reply.
const MARGIN = 60 * 60 * 1000;
// How long the IDs of counted calls are kept, as one-way hashes, to catch copies. Longer for a
// source that was not read since (prune).
const SEEN_FOR = 2 * 24 * 60 * 60 * 1000;
// The WSL agent reads at most 8 MB at a time (readRange in wsl-agent.js).
const CHUNK = 8 * 1024 * 1024;
const MIN_PROJECTION = 256 * 1024;
// A longer line holds pasted images or large tool output, never usage worth the memory.
const LONGEST_LINE = 64 * 1024 * 1024;
const SAVE_EVERY = 128 * 1024 * 1024;
// Twelve months for the Monthly view, and the month before it.
const KEEP_MONTHS = 13;

/** @typedef {import('./usage-logs').Call} Call */
/** @typedef {import('../agents/providers').LogRules} LogRules */
/** @typedef {Pick<UsageSource, 'id' | 'label' | 'folder'> & {
 *    snapshot: (since: number, signal: AbortSignal) => Promise<{ calls: Call[], failed: string[] }>
 * }} HistorySource */
/** @typedef {{ file: string, size: number, mtimeMs: number, kind: string }} LogFile `kind`: the agent's id */
/**
 * Where logs are read: this machine, or a connected WSL distribution (usage-sources.js).
 * `folder` turns a call's working folder, or a path in a tool call, into the folder the app uses
 * (a WSL path as \\wsl.localhost\...), '' when it cannot. `list` rejects when the logs cannot be
 * listed. It calls `failed` for each folder or log it had to leave out, with the code ENOENT for a
 * log folder that does not exist. `read` rejects with a `code` when only that log is refused, and
 * without one when the source has gone away or does not answer.
 * @typedef {{ id: string, label: string,
 *   list: (signal?: AbortSignal, failed?: (file: string, error: Error) => void) => Promise<LogFile[]>,
 *   read: (file: string, start: number, end: number, signal?: AbortSignal) => Promise<Buffer>, folder: (cwd: string) => string }} UsageSource
 */
/**
 * Where a reply read on several lines (LogRules' splitsReplies) was counted: its hash (as in `seen`), place and counts, so a later block of
 * the reply, read after it, can still move it to the worktree its tool call names.
 * `fresh`: whether it was also counted among the calls an older file cannot have counted.
 * @typedef {{ hash: string, day: string, folder: string, branch: string, model: string, counts: number[], fresh?: boolean }} CountedReply
 */
/**
 * A log file's read position, with what its agent's reader keeps for later lines (such as the
 * model and running total), the worktree its conversation works in (WorktreeState) and the last
 * reply counted, when the agent's replies can be read apart.
 * @typedef {{ offset: number, reply?: CountedReply } & import('./usage-logs').WorktreeState} FileState
 */
/** @typedef {[number, number, number, number, number]} Counts input, output, cache read, cache write, calls */
/** @typedef {Record<string, Record<string, Counts>>} AgentCounts agent -> model -> counts */
/** @typedef {Record<string, Record<string, Record<string, AgentCounts>>>} Days day -> folder -> branch -> agents */
/** @typedef {Record<string, Record<string, AgentCounts>>} Version1Days version 1: day -> folder -> agents */
/** @typedef {Record<string, Record<string, Record<string, Record<string, number>>>>} Rounds day -> folder -> branch -> agent -> fix rounds */
/** @typedef {import('./worktree-paths').Worktree} Worktree */
/**
 * `worktrees`: the worktrees calls were attributed to, by key (folderKey), with their branch then.
 * `legacy`: a version 1 file's counts, by day, folder and branch, while its sources are read again,
 * with when it last read each (`readAt`), how far it had read each log file (`offsets`, by source
 * and file) and the counts of the calls since (`fresh`).
 * @typedef {{ sources: string[], readAt: Record<string, number>, offsets: Record<string, Record<string, number>>,
 *   days: Days, fresh: Days }} Legacy
 * @typedef {{ version: number, sources: Record<string, { readAt?: number, incomplete?: boolean, files: Record<string, FileState> }>,
 *   seen: Record<string, number>, folders: Record<string, { repo: string, worktree: string }>,
 *   worktrees: Record<string, Worktree>, days: Days, rounds: Rounds, roundsSince: number, legacy?: Legacy }} UsageState
 */

/** @returns {UsageState} */
function emptyState() {
  return { version: VERSION, sources: {}, seen: {}, folders: {}, worktrees: {}, days: {}, rounds: {}, roundsSince: 0 };
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Version 1's counts on branch '', as version 3 keeps them.
/** @param {Version1Days} days @returns {Days} */
function version1Days(days) {
  return Object.fromEntries(Object.entries(days).map(([day, folders]) => [day,
    Object.fromEntries(Object.entries(folders).map(([folder, agents]) => [folder, { '': agents }]))]));
}

// The calls of each agent and model on a day, across folders and branches.
function callsOf(folders) {
  /** @type {Map<string, number>} */
  const calls = new Map();
  for (const branches of Object.values(folders || {})) {
    for (const agents of Object.values(branches)) {
      for (const [agent, models] of Object.entries(agents)) {
        for (const [model, counts] of Object.entries(models)) {
          const id = JSON.stringify([agent, model]);
          calls.set(id, (calls.get(id) || 0) + (Number(counts[4]) || 0));
        }
      }
    }
  }
  return calls;
}

// The object at `keys` in `object`, made where there is none yet.
function inside(object, ...keys) {
  return keys.reduce((at, key) => own(at, key) || setOwn(at, key, {}), object);
}

// Adds `counts` to a day's folder, branch, agent and model.
function addCounts(days, day, folder, branch, agent, model, counts) {
  const models = inside(days, day, folder, branch, agent);
  const sum = own(models, model) || setOwn(models, model, [0, 0, 0, 0, 0]);
  counts.forEach((value, i) => { sum[i] += Number(value) || 0; });
}

/**
 * `days` with an older file's counts, and the calls since (`fresh`), where they hold more calls of
 * a day, agent and model (see the top of this file). Changes `days` in place.
 * @param {Days} days @param {Days} legacy @param {Days} [fresh]
 */
function addLegacy(days, legacy, fresh = {}) {
  for (const [day, old] of Object.entries(legacy)) {
    // The calls read again that the older file had counted too: all but the fresh ones.
    const counted = callsOf(days[day]);
    const added = callsOf(fresh[day]);
    for (const [id, calls] of callsOf(old)) {
      if (calls <= (counted.get(id) || 0) - (added.get(id) || 0)) continue;
      const [agent, model] = JSON.parse(id);
      const folders = (days[day] ||= {});
      for (const [folder, branches] of Object.entries(folders)) {
        for (const [branch, agents] of Object.entries(branches)) {
          if (!agents[agent]) continue;
          delete agents[agent][model];
          if (!Object.keys(agents[agent]).length) delete agents[agent];
          if (!Object.keys(agents).length) delete branches[branch];
        }
        if (!Object.keys(branches).length) delete folders[folder];
      }
      for (const counted of [old, fresh[day] || {}]) {
        for (const [folder, branches] of Object.entries(counted)) {
          for (const [branch, agents] of Object.entries(branches)) {
            const counts = own(agents[agent], model);
            if (counts) addCounts(days, day, folder, branch, agent, model, counts);
          }
        }
      }
    }
  }
  return days;
}

// The time from which a source's calls can be new, given its last whole read.
/** @param {number | undefined} readAt */
const newSince = (readAt) => (Number.isFinite(readAt) ? Number(readAt) - MARGIN : -Infinity);

class TokenUsage {
  /**
   * @param {{ dataDir: string, sources: () => (UsageSource | HistorySource)[], now?: () => number,
   *   analyze?: import('../analysis-service').Analyze, isAnalysisRunning?: () => boolean,
   *   pause?: () => Promise<void>, worktrees?: (used: Set<string>) => Promise<Worktree[]>,
   *   log?: (line: string) => void }} options
   * `pause` lets the main process handle other work between chunks of a long first read.
   * `worktrees`: the known repositories' worktrees with their branches now (worktreeLister in
   * worktree-paths.js), given the keys of the repositories with usage.
   */
  constructor({ dataDir, sources, analyze, isAnalysisRunning, now = Date.now, pause = () => new Promise((resolve) => setImmediate(resolve)), worktrees, log = () => {} }) {
    this.file = path.join(dataDir, FILE);
    this.sources = sources;
    this.analyze = analyze;
    this.isAnalysisRunning = isAnalysisRunning;
    this.listWorktrees = worktrees;
    /** @type {(folder: string) => Worktree | null} the worktree a folder lies in, for this read */
    this.findWorktree = () => null;
    this.now = now;
    this.pause = pause;
    this.log = log;
    /** @type {UsageState | null} */
    this.loaded = null;
    // Until the file can be read, nothing is saved (#772). No log is read either, because the counts
    // and the read positions belong together.
    /** @type {Error | null} */
    this.readError = null;
    /** What the page gets meanwhile. */
    this.blank = emptyState();
    // The hashes of the calls counted, with their times. All of them while reading, so that a copy
    // read later in the same pass is caught; those still needed are saved (prune).
    /** @type {Map<string, number>} */
    this.seen = new Map();
    /** @type {Promise<boolean> | null} */
    this.scanning = null;
    this.scannedAt = 0;
    this.controller = new AbortController();
    // The refusals logged already, by source, until it is read whole or they are over.
    /** @type {Map<string, Set<string>>} */
    this.reported = new Map();
    this.unsaved = 0;
    this.dirty = false;
    // The folders git could not place in this run (usage-view.js).
    /** @type {Set<string>} */
    this.misses = new Set();
    // An older file's offsets by file name, per source (oldOffset).
    /** @type {WeakMap<object, Map<string, number | undefined>>} */
    this.offsetNames = new WeakMap();
  }

  /** @returns {UsageState} */
  get state() {
    if (!this.loaded && !this.readError) this.load();
    return this.loaded || this.blank;
  }

  load() {
    try {
      this.loaded = this.parse(readSavedSync(this.file, Boolean(this.readError)));
    } catch (error) {
      this.readError = error;
      return;
    }
    this.readError = null;
    this.seen = new Map(Object.entries(this.loaded.seen).filter(([, time]) => Number.isFinite(time)));
  }

  /** @param {string | null} text @returns {UsageState} */
  parse(text) {
    try {
      const saved = JSON.parse(text ?? 'null');
      const valid = ['sources', 'seen', 'folders', 'days'].every((key) => isObject(saved?.[key]));
      // Every release that wrote version 3 kept fix rounds, and `offsets` with `legacy`.
      if (valid && saved.version === VERSION && isObject(saved.rounds) && Number.isFinite(saved.roundsSince)
        && (saved.legacy === undefined || isObject(saved.legacy?.offsets))) {
        return { ...saved, worktrees: isObject(saved.worktrees) ? saved.worktrees : {} };
      }
      // Remove after about 2027-01-20 (v0.30): token-usage.json version 1 from v0.26.0. See #485.
      // Read the logs again for their branches and worktrees, keeping the old counts and folder
      // places.
      if (valid && saved.version === 1) {
        this.dirty = true;
        const days = version1Days(saved.days);
        const sources = Object.keys(saved.sources);
        const readAt = Object.fromEntries(Object.entries(saved.sources).map(([id, item]) => [id, item?.readAt])
          .filter(([, time]) => Number.isFinite(time)));
        // A file read to 0 gave the old file nothing: it is left to readAt like an unread file, which
        // keeps a copy of older calls (a forked conversation's first lines) from counting as fresh.
        const offsets = Object.fromEntries(Object.entries(saved.sources).map(([id, item]) => [id, Object.fromEntries(
          Object.entries(isObject(item?.files) ? item.files : {}).map(([file, known]) => [file, known?.offset])
            .filter(([, offset]) => Number.isFinite(offset) && offset > 0))]));
        // Logs the agents deleted since are in the old counts only, without their fix rounds.
        return {
          ...emptyState(), folders: saved.folders, roundsSince: this.now(),
          legacy: { sources, readAt, offsets, days, fresh: {} },
        };
      }
    } catch {}
    return emptyState();
  }

  /**
   * The counts by day, folder, branch, agent and model, with an older file's counts where it
   * counted more, while its logs are read again (see the top of this file).
   * @returns {Days}
   */
  days() {
    const { days, legacy } = this.state;
    return legacy ? addLegacy(structuredClone(days), legacy.days, legacy.fresh) : days;
  }

  /** The fix rounds by day, folder, branch and agent. @returns {Rounds} */
  rounds() {
    return this.state.rounds;
  }

  // Keeps the older file's counts for good once all its sources were read again.
  settleLegacy() {
    const state = this.state;
    if (!state.legacy || !state.legacy.sources.every((id) => Number.isFinite(state.sources[id]?.readAt))) return;
    addLegacy(state.days, state.legacy.days, state.legacy.fresh);
    delete state.legacy;
    this.dirty = true;
  }

  // Synchronous, for the last write when the app quits.
  save() {
    if (!this.dirty || !this.loaded) return;
    this.prune();
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      replaceFileSync(this.file, JSON.stringify(this.loaded));
      this.dirty = false;
    } catch {}
    this.unsaved = 0;
  }

  // The first day kept: the first of the month KEEP_MONTHS - 1 months back.
  keepFrom() {
    return monthStart(this.now(), KEEP_MONTHS - 1);
  }

  prune() {
    const state = this.state;
    const first = dayOf(this.keepFrom());
    for (const days of [state.days, state.rounds]) for (const day of Object.keys(days)) if (day < first) delete days[day];
    if (state.legacy) {
      for (const days of [state.legacy.days, state.legacy.fresh]) for (const day of Object.keys(days)) if (day < first) delete days[day];
      if (!Object.keys(state.legacy.days).length) delete state.legacy;
    }
    // Of a source read whole, only the calls of its last hour can come again as copies that its read
    // time does not tell. It may not be read again for days (a WSL distribution that is not running).
    const recent = this.now() - SEEN_FOR;
    const windows = Object.values(state.sources).map(({ incomplete, readAt }) => ({
      from: Math.max(this.keepFrom(), newSince(readAt)), to: incomplete ? Infinity : Number(readAt) + MARGIN }));
    const needed = (time) => time >= recent || windows.some(({ from, to }) => time >= from && time <= to);
    state.seen = Object.fromEntries([...this.seen].filter(([, time]) => needed(time)));
    if (!this.scanning) for (const [key, time] of this.seen) if (!needed(time)) this.seen.delete(key);
  }

  /**
   * Where a call or a fix round counts: the worktree its conversation's tool calls worked in, or
   * the log's folder and branch before any. When that worktree is the log's own folder, the log's
   * folder and branch stay: the branch the log gives is the one checked out then, or none on a
   * detached HEAD.
   * @param {UsageSource | HistorySource} source @param {{ cwd: string, branch: string, worktree?: Worktree }} call
   * @returns {Worktree}
   */
  placeCall(source, call) {
    const folder = source.folder(call.cwd);
    if (!call.worktree) return { folder, branch: call.branch };
    const own = this.findWorktree(folder);
    if (own && folderKey(own.folder) === folderKey(call.worktree.folder)) return { folder, branch: call.branch };
    // The branch it has now, as listed, which the file's state may have from before a switch.
    const listed = this.findWorktree(call.worktree.folder);
    return listed && folderKey(listed.folder) === folderKey(call.worktree.folder) ? listed : call.worktree;
  }

  /**
   * @param {string} day @param {string} folder @param {string} branch @param {string} provider the agent's id
   * @param {Call} call
   */
  add(day, folder, branch, provider, call) {
    addCounts(this.state.days, day, folder, branch || '', provider, call.model, [...PARTS.map((part) => call[part]), 1]);
  }

  /** @param {string} day @param {Worktree} place @param {string} provider */
  addRound(day, place, provider) {
    const agents = inside(this.state.rounds, day, place.folder, place.branch || '');
    agents[provider] = (agents[provider] || 0) + 1;
  }

  /**
   * Moves a reply counted before to where a later block of it goes, when its tool call names
   * another worktree (the blocks of a reply can be read apart).
   * @param {string} agent @param {CountedReply} reply @param {Worktree} to
   */
  moveReply(agent, reply, to) {
    const legacy = this.state.legacy;
    for (const days of [this.state.days, ...(reply.fresh && legacy ? [legacy.fresh] : [])]) {
      const cell = own(days[reply.day]?.[reply.folder], reply.branch)?.[agent];
      const sum = own(cell, reply.model);
      if (!sum) continue;
      reply.counts.forEach((value, i) => { sum[i] -= value; });
      if (!sum.some(Boolean)) delete cell[reply.model];
      addCounts(days, reply.day, to.folder, to.branch || '', agent, reply.model, reply.counts);
    }
    reply.folder = to.folder;
    reply.branch = to.branch || '';
    this.dirty = true;
  }

  // Reads what the logs gained since the last read. Resolves whether the counts changed.
  scan() {
    this.scanning ||= this.readSources().finally(() => {
      this.scanning = null;
      if (!this.readError) this.scannedAt = this.now();
    });
    return this.scanning;
  }

  // Reads again when the last read is older than `age` milliseconds.
  refresh(age = 60 * 1000) {
    if (this.scanning) return this.scanning;
    return this.now() - this.scannedAt < age ? Promise.resolve(false) : this.scan();
  }

  get stopped() {
    return this.controller.signal.aborted;
  }

  stop() {
    this.controller.abort();
    this.save();
  }

  async readSources() {
    // Saved counts read only now are new to the page.
    let counted = Boolean(this.readError);
    if (!this.loaded) this.load();
    if (this.readError) return false;
    this.findWorktree = await this.worktreeFinder();
    if (this.stopped) return false;
    for (const source of this.sources()) {
      if (this.stopped) break;
      try {
        const changed = 'snapshot' in source ? await this.readHistory(source) : await this.readSource(source);
        counted ||= changed;
      } catch (error) {
        // A WSL distribution that went away is read again when it is back.
        if (!this.stopped) this.report(source, '', error);
      }
      if (this.stopped) break;
      this.settleLegacy();
      this.save();
    }
    return counted;
  }

  /**
   * The worktrees calls can go to: those listed now with their branches, then those calls went to
   * before and the worktrees of the folders placed (usage-view.js), for the removed ones.
   * @returns {Promise<(folder: string) => Worktree | null>}
   */
  async worktreeFinder() {
    const { folders, worktrees } = this.state;
    /** @type {Map<string, Worktree>} */
    const known = new Map();
    for (const place of Object.values(folders)) if (place?.worktree) known.set(folderKey(place.worktree), { folder: place.worktree, branch: '' });
    for (const [key, item] of Object.entries(worktrees)) known.set(key, item);
    const used = new Set(Object.values(folders).filter((place) => place?.repo).map((place) => folderKey(place.repo)));
    const listed = this.listWorktrees ? await this.listWorktrees(used).catch(() => []) : [];
    for (const item of listed) known.set(folderKey(item.folder), item);
    return worktreeFinder([...known.values()]);
  }

  /**
   * The worktree of the first of `paths`, as the source names them, that lies in a known one. Kept
   * with its branch, for when it is removed.
   * @param {UsageSource} source @param {string[]} paths
   */
  resolve(source, paths) {
    for (const p of paths) {
      const found = this.findWorktree(source.folder(p));
      if (!found) continue;
      const key = folderKey(found.folder);
      const saved = this.state.worktrees[key];
      if (saved?.folder !== found.folder || saved.branch !== found.branch) {
        this.state.worktrees[key] = { folder: found.folder, branch: found.branch };
        this.dirty = true;
      }
      return found;
    }
    return null;
  }

  /** @param {UsageSource | HistorySource} source @param {string} file '' for the source itself @param {Error} error */
  report(source, file, error) {
    const reported = this.reported.get(source.id) || new Set();
    this.reported.set(source.id, reported);
    if (reported.has(file)) return;
    reported.add(file);
    this.log([source.label, file, error.message].filter(Boolean).join(': '));
  }

  // Database rows change in place. Give each reader its own last successful scan
  // so enabling it later still imports earlier calls, even after years of JSONL scans.
  /** @param {HistorySource} source */
  async readHistory(source) {
    const started = this.now();
    const state = (this.state.sources[source.id] ||= { files: {} });
    const since = Math.max(this.keepFrom(), newSince(state.readAt));
    const { calls, failed } = await source.snapshot(since, this.controller.signal);
    if (this.stopped) return false;
    for (const file of failed) this.report(source, file, new Error('Could not read history'));
    if (!failed.length) {
      state.readAt = started;
      delete state.incomplete;
      this.reported.delete(source.id);
    } else {
      state.incomplete = true;
    }
    this.dirty = true;
    return this.takeCalls(source, source.id, calls, since);
  }

  /** @param {UsageSource} source */
  async readSource(source) {
    const started = this.now();
    /** @type {Set<string>} */
    const failed = new Set();
    /** @param {string} file @param {Error} error */
    const fail = (file, error) => {
      failed.add(file);
      this.report(source, file, error);
    };
    const read = Object.keys(this.state.sources[source.id]?.files || {});
    const files = await source.list(this.controller.signal, (file, error) => {
      // An agent that is not used has no log folder. One whose logs were read before may be on a
      // drive that is away.
      if (/** @type {any} */ (error).code !== 'ENOENT' || read.some((log) => log.startsWith(file))) fail(file, error);
    });
    if (this.stopped) return false;
    const state = (this.state.sources[source.id] ||= { files: {} });
    state.incomplete = true;
    const after = newSince(state.readAt);
    const keepFrom = this.keepFrom();
    const useWorker = this.shouldAnalyze(source, files, keepFrom);
    const listed = new Set();
    let counted = false;
    for (const entry of files) {
      if (this.stopped) return counted;
      listed.add(entry.file);
      if (entry.mtimeMs < keepFrom) continue;
      const known = state.files[entry.file];
      if (known && known.offset === entry.size) continue;
      const file = (state.files[entry.file] ||= { offset: 0 });
      const { offset } = file;
      try {
        counted = (await this.readFile(source, entry, file, after, keepFrom, useWorker)) || counted;
      } catch (error) {
        if (!this.stopped) fail(entry.file, error);
        counted ||= file.offset !== offset;
        if (typeof error.code !== 'string') return counted;
      }
      // Advancing readAt after an interrupted last file would skip its remaining older calls.
      if (this.stopped) return counted;
      this.dirty = true;
    }
    this.reported.set(source.id, failed);
    if (failed.size) return counted;
    // Forget files the agents deleted. A file moved elsewhere is new there, and its calls are
    // older than this read.
    for (const file of Object.keys(state.files)) if (!listed.has(file)) delete state.files[file];
    state.readAt = started;
    delete state.incomplete;
    this.dirty = true;
    return counted;
  }

  /**
   * For small scans, startup can cost more than local parsing. Count only unread
   * spans large enough to submit, including those on each side of a legacy cursor.
   * @param {UsageSource} source @param {LogFile[]} files @param {number} keepFrom
   */
  shouldAnalyze(source, files, keepFrom) {
    if (!this.analyze || source.id !== 'local') return false;
    if (!this.isAnalysisRunning || this.isAnalysisRunning()) return true;
    const known = this.state.sources[source.id].files;
    let unread = 0;
    for (const entry of files) {
      if (entry.mtimeMs < keepFrom) continue;
      const offset = known[entry.file]?.offset ?? 0;
      const start = offset > entry.size ? 0 : offset;
      if (entry.size - start < MIN_PROJECTION) continue;
      const old = this.oldOffset(source, entry);
      const split = old !== undefined && old > start && old < entry.size ? old : start;
      if (split - start >= MIN_PROJECTION) unread += split - start;
      if (entry.size - split >= MIN_PROJECTION) unread += entry.size - split;
      if (unread > CHUNK) return true;
    }
    return false;
  }

  /**
   * The worker returns byte ranges for lines the provider still needs to parse.
   * This keeps prompts and tool inputs out of the process pipe.
   * @param {UsageSource} source @param {LogFile} entry @param {number} start @param {number} end
   * @returns {Promise<{ bytes: number, records: import('./usage-logs').LogChunk } | null>}
   */
  async projected(source, entry, start, end) {
    if (!this.analyze || end - start < MIN_PROJECTION) return null;
    const { signal } = this.controller;
    // The worker can signal before it knows where the last complete line ends.
    /** @param {number} limit */
    const reread = async (limit) => {
      const data = await source.read(entry.file, start, limit, signal);
      if (signal.aborted) return null;
      const chunk = data.subarray(0, data.lastIndexOf(10) + 1);
      return { chunk, checksum: crc32(chunk) };
    };
    /** @type {ReturnType<typeof reread> | undefined} */
    let pending;
    try {
      const fields = { kind: entry.kind, file: entry.file, start, end };
      const { bytes, checksum, records } = await this.analyze('usage', fields, signal, () => {
        if (!signal.aborted) pending ??= reread(end).catch(() => null);
      });
      const early = await pending;
      if (this.stopped) return null;
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > end - start || !Array.isArray(records)) return null;
      let chunk;
      for (let i = 0; i < records.length; i++) {
        if (!Array.isArray(records[i])) {
          if (typeof records[i]?.type !== 'string') return null;
          continue;
        }
        const [from, to] = records[i];
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to || to >= bytes) return null;
        if (!chunk) {
          // Older workers send only the final reply. Never mix records from two file versions.
          const read = pending ? early : await reread(start + bytes);
          if (!read || read.chunk.length !== bytes || checksum !== read.checksum) return null;
          chunk = read.chunk;
        }
        if (chunk[to] !== 10 || (from && chunk[from - 1] !== 10)) return null;
        records[i] = chunk.toString('utf8', from, to);
      }
      return { records, bytes };
    } catch {
      // Drain an early read before retrying a declined chunk with the original reader.
      await pending;
      return null;
    }
  }

  /**
   * @param {UsageSource} source @param {LogFile} entry @param {FileState} known
   * @param {number} after @param {number} keepFrom @param {boolean} useWorker
   */
  async readFile(source, entry, known, after, keepFrom, useWorker) {
    // A shorter file was replaced: read it again. What it repeats is older than the last read, or its hash is kept.
    if (entry.size < known.offset) {
      for (const key of Object.keys(known)) delete known[key];
      known.offset = 0;
    }
    // How far an older file had read this one, while its counts are kept aside (see the top of
    // this file). Chunks stop there, so each lies wholly before or past it.
    const old = this.oldOffset(source, entry);
    const boundary = Number.isFinite(old) && entry.size >= old ? old : Infinity;
    let counted = false;
    let position = known.offset;
    /** @type {Buffer[]} */
    let held = [];
    let heldBytes = 0;
    let skipping = false;
    while (position < entry.size && !this.stopped) {
      const start = position;
      const limit = Math.min(entry.size, position + CHUNK, position < boundary ? boundary : Infinity);
      const parsed = useWorker && position === known.offset ? await this.projected(source, entry, start, limit) : null;
      if (this.stopped) break;
      let input;
      if (parsed) {
        position = known.offset = start + parsed.bytes;
        this.unsaved += parsed.bytes;
        input = parsed.records;
      } else {
        const chunk = await source.read(entry.file, start, limit, this.controller.signal);
        if (!chunk.length || this.stopped) break;
        position += chunk.length;
        this.unsaved += chunk.length;
        const end = chunk.lastIndexOf(10);
        if (end < 0) {
          // Part of a long line: keep it until the line ends, or give up on the line.
          if (!skipping) {
            held.push(chunk);
            heldBytes += chunk.length;
            if (heldBytes > LONGEST_LINE) {
              held = [];
              heldBytes = 0;
              skipping = true;
            }
          }
          continue;
        }
        const complete = chunk.subarray(0, end + 1);
        let lines = held.length ? Buffer.concat([...held, complete]) : complete;
        held = [];
        heldBytes = 0;
        if (skipping) {
          lines = lines.subarray(lines.indexOf(10) + 1);
          skipping = false;
        }
        // The rest of the chunk starts the next read. Until a line ends with a newline, it may
        // still be being written.
        position = known.offset = start + end + 1;
        input = lines.toString('utf8');
      }
      const past = boundary === Infinity ? undefined : start >= boundary;
      counted = this.take(source, entry.kind, input, known, after, keepFrom, past) || counted;
      if (this.unsaved >= SAVE_EVERY) {
        this.dirty = true;
        this.save();
      }
      await this.pause();
    }
    return counted;
  }

  /**
   * How far an older file had read a log file, while its counts are kept aside. An agent may move
   * a log under the same name (LogRules' movesLogs: a Codex rollout, rollout-<time>-<id>.jsonl,
   * goes to archived_sessions), so such a log not found at its path takes the offset of the one
   * file of that name the older file had read in the same source. With none, or more than one, the
   * older file's read time decides (see the top).
   * @param {UsageSource} source @param {LogFile} entry @returns {number | undefined}
   */
  oldOffset(source, entry) {
    const offsets = this.state.legacy?.offsets[source.id];
    if (!isObject(offsets)) return undefined;
    const own = offsets[entry.file];
    if (Number.isFinite(own) || !providerOf(entry.kind)?.logs?.movesLogs) return own;
    let names = this.offsetNames.get(offsets);
    if (!names) {
      names = new Map();
      for (const [file, offset] of Object.entries(offsets)) {
        const name = path.basename(file);
        names.set(name, names.has(name) ? undefined : offset);
      }
      this.offsetNames.set(offsets, names);
    }
    return names.get(path.basename(entry.file));
  }

  /**
   * @param {UsageSource} source @param {string} kind the agent's id @param {import('./usage-logs').LogChunk} text
   * @param {FileState} known @param {number} after @param {number} keepFrom
   * @param {boolean} [past] whether the lines lie past an older file's read of this file, when it
   * had read it
   */
  take(source, kind, text, known, after, keepFrom, past) {
    const resolve = (paths) => this.resolve(source, paths);
    /** @type {import('./usage-logs').Prompt[]} */
    const prompts = [];
    // Sources list the logs of agents that have these rules only (usage-sources.js).
    const rules = /** @type {LogRules} */ (providerOf(kind)?.logs);
    const calls = rules.read(text, known, resolve, prompts);
    let counted = false;
    for (const prompt of prompts) {
      if (prompt.time < after || prompt.time < keepFrom) continue;
      const hash = crypto.createHash('sha1').update(prompt.key).digest('hex').slice(0, 16);
      if (this.seen.has(hash)) continue;
      this.seen.set(hash, prompt.time);
      this.addRound(dayOf(prompt.time), this.placeCall(source, prompt), kind);
      counted = true;
    }
    if (counted) this.dirty = true;
    return this.takeCalls(source, kind, calls, Math.max(after, keepFrom), rules.splitsReplies ? known : undefined, past) || counted;
  }

  /** @param {UsageSource | HistorySource} source @param {string} kind @param {Call[]} calls
   * @param {number} since @param {FileState} [split] @param {boolean} [past] */
  takeCalls(source, kind, calls, since, split, past) {
    let counted = false;
    for (const call of calls) {
      if (call.time < since) continue;
      const place = this.placeCall(source, call);
      const hash = call.key ? crypto.createHash('sha1').update(call.key).digest('hex').slice(0, 16) : '';
      if (hash && this.seen.has(hash)) {
        const reply = split?.reply;
        if (reply?.hash === hash && (reply.folder !== place.folder || reply.branch !== (place.branch || ''))) this.moveReply(kind, reply, place);
        continue;
      }
      if (hash) this.seen.set(hash, call.time);
      const day = dayOf(call.time);
      this.add(day, place.folder, place.branch, kind, call);
      // A call the older file cannot have counted (see the top of this file).
      const legacy = this.state.legacy;
      const readAt = legacy?.readAt[source.id] ?? (legacy?.sources.includes(source.id) ? Infinity : -Infinity);
      const fresh = Boolean(legacy) && (past ?? call.time >= readAt);
      const counts = [...PARTS.map((part) => call[part]), 1];
      if (fresh && legacy) addCounts(legacy.fresh, day, place.folder, place.branch || '', kind, call.model, counts);
      if (hash && split) split.reply = { hash, day, folder: place.folder, branch: place.branch || '', model: call.model, counts, fresh };
      counted = true;
    }
    if (counted) this.dirty = true;
    return counted;
  }
}

module.exports = { TokenUsage, addLegacy, dayOf, FILE, MARGIN, VERSION };
