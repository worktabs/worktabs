// Token usage per day, working folder, git branch, agent and model, read from the agents' own logs
// (usage-logs.js) and kept in <dataDir>/token-usage.json. Only numbers, model names, dates, folders,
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
//
// Version 1 had no branches. Its file is read again from the start once, and its counts are kept
// aside (`legacy`) meanwhile: days() takes the larger of the two for each count, the difference
// on branch '', so that the days of logs the agents deleted since (Claude Code keeps transcripts
// for 30 days by default) are not lost. Once every source version 1 read has been read again, the
// difference is kept for good and `legacy` goes.
//
// Runs no Electron code, so the tests can load it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { replaceFileSync } = require('../replace-file');
const { PARTS, claudeCalls, codexCalls } = require('./usage-logs');

// usage.json is Claude's limits (usage.js).
const FILE = 'token-usage.json';
const VERSION = 2;
// A call is written when its reply ends, with the time it started. Allow for a long reply.
const MARGIN = 60 * 60 * 1000;
// How long the IDs of counted calls are kept, as one-way hashes, to catch copies.
const SEEN_FOR = 2 * 24 * 60 * 60 * 1000;
// The WSL agent reads at most 8 MB at a time (readRange in wsl-agent.js).
const CHUNK = 8 * 1024 * 1024;
// A longer line holds pasted images or large tool output, never usage worth the memory.
const LONGEST_LINE = 64 * 1024 * 1024;
const SAVE_EVERY = 128 * 1024 * 1024;
// Twelve months for the Monthly view, and the month before it.
const KEEP_MONTHS = 13;

/** @typedef {import('./usage-logs').Call} Call */
/** @typedef {{ file: string, size: number, mtimeMs: number, kind: 'claude' | 'codex' }} LogFile */
/**
 * Where logs are read: this machine, or a connected WSL distribution (usage-sources.js).
 * `folder` turns a call's working folder into the folder the app uses (a WSL path as
 * \\wsl.localhost\...). `list` rejects when the logs cannot be listed.
 * @typedef {{ id: string, label: string, list: () => Promise<LogFile[]>,
 *   read: (file: string, start: number, end: number) => Promise<Buffer>, folder: (cwd: string) => string }} UsageSource
 */
/** @typedef {{ offset: number, model?: string, cwd?: string, branch?: string, total?: number }} FileState */
/** @typedef {[number, number, number, number, number]} Counts input, output, cache read, cache write, calls */
/** @typedef {Record<string, Record<string, Counts>>} AgentCounts agent -> model -> counts */
/** @typedef {Record<string, Record<string, Record<string, AgentCounts>>>} Days day -> folder -> branch -> agents */
/** @typedef {Record<string, Record<string, AgentCounts>>} LegacyDays version 1: day -> folder -> agents */
/**
 * @typedef {{ version: number, sources: Record<string, { readAt?: number, files: Record<string, FileState> }>,
 *   seen: Record<string, number>, folders: Record<string, { repo: string, worktree: string }>,
 *   days: Days, legacy?: { sources: string[], days: LegacyDays } }} UsageState
 */

const pad = (n) => String(n).padStart(2, '0');
// The local date, as the rest of the app keeps days (dayOf in harness-record.js).
function dayOf(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** @returns {UsageState} */
function emptyState() {
  return { version: VERSION, sources: {}, seen: {}, folders: {}, days: {} };
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * `days` with what `legacy` counted beyond them on branch '', for each day, folder, agent and model
 * (see the top of this file). Changes `days` in place.
 * @param {Days} days @param {LegacyDays} legacy
 */
function addLegacy(days, legacy) {
  for (const [day, folders] of Object.entries(legacy)) {
    for (const [folder, agents] of Object.entries(folders)) {
      for (const [agent, models] of Object.entries(agents)) {
        for (const [model, old] of Object.entries(models)) {
          const branches = Object.values(days[day]?.[folder] || {});
          const rest = old.map((value, i) => Math.max(0, (Number(value) || 0)
            - branches.reduce((sum, agents) => sum + (agents[agent]?.[model]?.[i] || 0), 0)));
          if (!rest.some(Boolean)) continue;
          const models = ((((days[day] ||= {})[folder] ||= {})[''] ||= {})[agent] ||= {});
          const counts = (models[model] ||= [0, 0, 0, 0, 0]);
          rest.forEach((value, i) => { counts[i] += value; });
        }
      }
    }
  }
  return days;
}

class TokenUsage {
  /**
   * @param {{ dataDir: string, sources: () => UsageSource[], now?: () => number,
   *   pause?: () => Promise<void> }} options
   * `pause` lets the main process handle other work between chunks of a long first read.
   */
  constructor({ dataDir, sources, now = Date.now, pause = () => new Promise((resolve) => setImmediate(resolve)) }) {
    this.file = path.join(dataDir, FILE);
    this.sources = sources;
    this.now = now;
    this.pause = pause;
    /** @type {UsageState | null} */
    this.loaded = null;
    // The hashes of the calls counted, with their times. All of them while reading, so that a copy
    // read later in the same pass is caught; only recent ones are saved.
    /** @type {Map<string, number>} */
    this.seen = new Map();
    /** @type {Promise<boolean> | null} */
    this.scanning = null;
    this.scannedAt = 0;
    this.stopped = false;
    this.unsaved = 0;
    this.dirty = false;
    // The folders git could not place in this run (usage-view.js).
    /** @type {Set<string>} */
    this.misses = new Set();
  }

  /** @returns {UsageState} */
  get state() {
    if (!this.loaded) {
      this.loaded = this.load();
      this.seen = new Map(Object.entries(this.loaded.seen).filter(([, time]) => Number.isFinite(time)));
    }
    return this.loaded;
  }

  /** @returns {UsageState} */
  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const valid = ['sources', 'seen', 'folders', 'days'].every((key) => isObject(saved?.[key]));
      if (valid && saved.version === VERSION) return saved;
      // Read the logs again for their branches, keeping the old counts and folder places.
      if (valid && saved.version === 1) {
        this.dirty = true;
        return { ...emptyState(), folders: saved.folders, legacy: { sources: Object.keys(saved.sources), days: saved.days } };
      }
    } catch {}
    return emptyState();
  }

  /**
   * The counts by day, folder, branch, agent and model, with what version 1 counted beyond them
   * while its logs are read again (see the top of this file).
   * @returns {Days}
   */
  days() {
    const { days, legacy } = this.state;
    return legacy ? addLegacy(structuredClone(days), legacy.days) : days;
  }

  // Keeps version 1's difference for good once all its sources were read again.
  settleLegacy() {
    const state = this.state;
    if (!state.legacy || !state.legacy.sources.every((id) => Number.isFinite(state.sources[id]?.readAt))) return;
    addLegacy(state.days, state.legacy.days);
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
    const now = new Date(this.now());
    return new Date(now.getFullYear(), now.getMonth() - (KEEP_MONTHS - 1), 1).getTime();
  }

  prune() {
    const state = this.state;
    const first = dayOf(this.keepFrom());
    for (const day of Object.keys(state.days)) if (day < first) delete state.days[day];
    if (state.legacy) {
      for (const day of Object.keys(state.legacy.days)) if (day < first) delete state.legacy.days[day];
      if (!Object.keys(state.legacy.days).length) delete state.legacy;
    }
    const since = this.now() - SEEN_FOR;
    state.seen = Object.fromEntries([...this.seen].filter(([, time]) => time >= since));
    if (!this.scanning) for (const [key, time] of this.seen) if (time < since) this.seen.delete(key);
  }

  /** @param {string} day @param {string} folder @param {'claude' | 'codex'} provider @param {Call} call */
  add(day, folder, provider, call) {
    const models = ((((this.state.days[day] ||= {})[folder] ||= {})[call.branch || ''] ||= {})[provider] ||= {});
    const counts = (models[call.model] ||= [0, 0, 0, 0, 0]);
    PARTS.forEach((part, i) => { counts[i] += call[part]; });
    counts[4] += 1;
  }

  // Reads what the logs gained since the last read. Resolves whether anything was counted.
  scan() {
    this.scanning ||= this.readSources().finally(() => {
      this.scanning = null;
      this.scannedAt = this.now();
    });
    return this.scanning;
  }

  // Reads again when the last read is older than `age` milliseconds.
  refresh(age = 60 * 1000) {
    if (this.scanning) return this.scanning;
    return this.now() - this.scannedAt < age ? Promise.resolve(false) : this.scan();
  }

  // Stops a read in progress at the next chunk and keeps what was counted.
  stop() {
    this.stopped = true;
    this.save();
  }

  async readSources() {
    let counted = false;
    for (const source of this.sources()) {
      if (this.stopped) break;
      try {
        counted = (await this.readSource(source)) || counted;
      } catch {
        // A WSL distribution that went away is read again when it is back.
      }
      this.settleLegacy();
      this.save();
    }
    return counted;
  }

  /** @param {UsageSource} source */
  async readSource(source) {
    const started = this.now();
    const files = await source.list();
    const state = (this.state.sources[source.id] ||= { files: {} });
    // After the first read, an older call in new lines is a copy (see the top of this file).
    const after = Number.isFinite(state.readAt) ? state.readAt - MARGIN : -Infinity;
    const keepFrom = this.keepFrom();
    const listed = new Set();
    let counted = false;
    for (const entry of files) {
      if (this.stopped) return counted;
      listed.add(entry.file);
      if (entry.mtimeMs < keepFrom) continue;
      const known = state.files[entry.file];
      if (known && known.offset === entry.size) continue;
      counted = (await this.readFile(source, entry, (state.files[entry.file] ||= { offset: 0 }), after, keepFrom)) || counted;
      this.dirty = true;
    }
    // Forget files the agents deleted. A file moved elsewhere is new there, and its calls are
    // older than this read.
    for (const file of Object.keys(state.files)) if (!listed.has(file)) delete state.files[file];
    state.readAt = started;
    this.dirty = true;
    return counted;
  }

  /**
   * @param {UsageSource} source @param {LogFile} entry @param {FileState} known
   * @param {number} after @param {number} keepFrom
   */
  async readFile(source, entry, known, after, keepFrom) {
    // A shorter file was replaced: read it again. What it repeats is older than the last read.
    if (entry.size < known.offset) {
      for (const key of Object.keys(known)) delete known[key];
      known.offset = 0;
    }
    let counted = false;
    let position = known.offset;
    /** @type {Buffer[]} */
    let held = [];
    let heldBytes = 0;
    let skipping = false;
    while (position < entry.size && !this.stopped) {
      const chunk = await source.read(entry.file, position, Math.min(entry.size, position + CHUNK));
      if (!chunk.length) break;
      const start = position;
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
      let lines = Buffer.concat([...held, chunk.subarray(0, end + 1)]);
      held = [];
      heldBytes = 0;
      if (skipping) {
        lines = lines.subarray(lines.indexOf(10) + 1);
        skipping = false;
      }
      // The rest of the chunk starts the next read. Until a line ends with a newline, it may
      // still be being written.
      position = known.offset = start + end + 1;
      counted = this.take(source, entry.kind, lines.toString('utf8'), known, after, keepFrom) || counted;
      if (this.unsaved >= SAVE_EVERY) {
        this.dirty = true;
        this.save();
      }
      await this.pause();
    }
    return counted;
  }

  /**
   * @param {UsageSource} source @param {'claude' | 'codex'} kind @param {string} text
   * @param {FileState} known @param {number} after @param {number} keepFrom
   */
  take(source, kind, text, known, after, keepFrom) {
    const calls = kind === 'claude' ? claudeCalls(text) : codexCalls(text, known);
    let counted = false;
    for (const call of calls) {
      if (call.time < after || call.time < keepFrom) continue;
      if (call.key) {
        const hash = crypto.createHash('sha1').update(call.key).digest('hex').slice(0, 16);
        if (this.seen.has(hash)) continue;
        this.seen.set(hash, call.time);
      }
      this.add(dayOf(call.time), source.folder(call.cwd), kind, call);
      counted = true;
    }
    if (counted) this.dirty = true;
    return counted;
  }
}

module.exports = { TokenUsage, addLegacy, dayOf, FILE, MARGIN, VERSION };
