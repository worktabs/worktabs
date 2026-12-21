// @ts-check
'use strict';

// The outbound history behind the Security view's Report tab (docs/outbound.md#history): every
// decision the activity records (activity.js), as the row the view shows (security-feed.js),
// kept on this machine in <data folder>/outbound-history.jsonl, bounded by count and age, and
// cleared from the view.
//
// A record says where a connection went, what was decided and how it ended, never what was
// sent. It is built from a fixed list of fields (historyRecord), each checked, so nothing else a
// caller passes reaches the file: no URL path or query, credentials, headers, bodies or command
// arguments. Lines read back are built the same way, so a damaged or edited file cannot add
// fields either. Each activity event is final when it is recorded (the core reports a connection
// when it ends), so a record is written once and never changed.
// Testable without Electron.

const fs = require('node:fs');
const path = require('node:path');
const { replaceFileSync } = require('../replace-file');

/** @typedef {import('./security-feed').FeedRecord} FeedRecord */
/**
 * One connection, as the Report reads it: the fields of a feed row, with the history's own
 * number. Bytes and duration are null where they were not measured (Electron reports neither).
 * A link handed to another app by its scheme keeps only that scheme: its host and port are null.
 * @typedef {FeedRecord} HistoryRecord
 */

const FILE = 'outbound-history.jsonl';
const LIMIT = 20000;
const DAY = 24 * 60 * 60 * 1000;
const MAX_AGE = 30 * DAY;
const FLUSH_DELAY = 1000;

const OUTCOMES = ['ok', 'closed', 'rejected', 'error', 'handoff'];
const SOURCE_KINDS = ['app', 'workload', 'unknown'];
// A scheme's name (https, tcp, mailto), never what follows it.
const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;

/** @param {unknown} value */
const count = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : null;
/** A label from a fixed vocabulary: a reason code, a mode, a path name. */
const code = (/** @type {unknown} */ value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : null;
/** A name the user chose (a rule id), a folder or a repository: no control characters. */
const text = (/** @type {unknown} */ value, max = 4096) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
/**
 * A host as the rules spell it (destinations.js): a name, an IPv4 address or an IPv6 address
 * without brackets. Anything else, such as `user:secret@host` or a path, is refused whole.
 * @param {unknown} value
 */
const hostName = (value) => typeof value === 'string' && value.length <= 253
  && (/^(?:[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?\.?$/i.test(value) || /^[0-9a-f:.]+$/i.test(value))
  ? value.toLowerCase() : null;
/** Where the source's programs run (security-feed.js environmentOf). */
const environment = (/** @type {unknown} */ value) => typeof value === 'string'
  && (/^(?:windows|macos|linux)$/.test(value) || /^(?:wsl|ssh):[^\u0000-\u001f\u007f]{1,200}$/.test(value)) ? value : null;

/**
 * Builds a record from the fields it keeps, or null when a required one is missing or malformed.
 * @param {any} input
 * @returns {HistoryRecord | null}
 */
function historyRecord(input) {
  if (!input || typeof input !== 'object') return null;
  const id = count(input.id);
  const time = count(input.time);
  const source = input.source && typeof input.source === 'object' ? input.source : null;
  if (id === null || time === null || !source || !SOURCE_KINDS.includes(source.kind)) return null;
  if (!OUTCOMES.includes(input.outcome) || !['allow', 'deny'].includes(input.action)) return null;
  if (typeof input.protocol !== 'string' || !SCHEME.test(input.protocol)) return null;
  const schemeOnly = input.handoff === 'app' && input.host === null && input.port === null;
  const host = schemeOnly ? null : hostName(input.host);
  const port = schemeOnly ? null : count(input.port);
  if (!schemeOnly && (!host || !port || port > 65535)) return null;
  const matched = input.matched && typeof input.matched === 'object' && ['allow', 'deny'].includes(input.matched.action) && code(input.matched.reason)
    // A reason code from the core as well as from Worktabs: checked for its form, not its name.
    ? { action: input.matched.action, reason: /** @type {any} */ (code(input.matched.reason)), rule: text(input.matched.rule, 128) } : null;
  const workload = source.kind === 'workload';
  return {
    id, time, path: code(input.path) || 'unknown', outcome: input.outcome, action: input.action,
    reason: code(input.reason) || 'unknown', rule: text(input.rule, 128), mode: code(input.mode), matched,
    via: input.via === 'upstream-proxy' ? 'upstream-proxy' : null,
    handoff: input.handoff === 'browser' || input.handoff === 'app' ? input.handoff : null,
    unresolved: input.unresolved === true, prompt: input.prompt === 'unavailable' ? 'unavailable' : null,
    protocol: input.protocol, host, port,
    // Electron's resource type (mainFrame, xhr) or the core's request kind (connect, http, socks).
    kind: typeof input.kind === 'string' && /^[A-Za-z]{1,32}$/.test(input.kind) ? input.kind : null,
    source: {
      kind: source.kind,
      repository: workload ? text(source.repository) : null,
      worktree: workload ? text(source.worktree) : null,
      environment: environment(source.environment) || 'unknown',
      agent: code(source.agent),
      // A process name only (node.exe), never a path or its arguments.
      process: typeof source.process === 'string' && /^[\w.+-]{1,100}$/.test(source.process) ? source.process : null,
    },
    // The core's reason code for how the connection ended (token_missing, upstream_reset).
    result: typeof input.result === 'string' && /^[a-z_]{1,40}$/.test(input.result) ? input.result : null,
    bytesUp: count(input.bytesUp), bytesDown: count(input.bytesDown), duration: count(input.duration),
  };
}

/**
 * @param {{ dir: string, limit?: number, maxAge?: number, now?: () => number,
 *   schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void, log?: (line: string) => void }} options
 */
function createHistory({ dir, limit = LIMIT, maxAge = MAX_AGE, now = Date.now, schedule = setTimeout, cancel = clearTimeout, log = () => {} }) {
  const file = path.join(dir, FILE);
  /** @type {HistoryRecord[]} oldest first */
  let records = [];
  /** @type {HistoryRecord[]} added, not written yet */
  let queue = [];
  let flushTimer = null;
  // The lines in the file and the time of the oldest, to know when to rewrite it.
  let lines = 0;
  let oldest = Infinity;
  let nextId = 1;
  // Ids continue from the file's, so the file is read before the first record is added.
  let loaded = false;
  /** @type {Set<(change: { type: 'add', record: HistoryRecord } | { type: 'clear' }) => void>} */
  const listeners = new Set();

  // How far past the limit the records go before the oldest are dropped together.
  const slack = Math.max(1, Math.ceil(limit / 10));
  const fresh = (/** @type {HistoryRecord} */ record) => now() - record.time <= maxAge;
  const failed = (/** @type {unknown} */ error) => log(`outbound history: ${/** @type {Error} */ (error).message}`);

  /** Reads the file. Lines past the limits, damaged or repeated are dropped, and the file rewritten without them. */
  function load() {
    loaded = true;
    let content = '';
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') failed(error);
    }
    /** @type {Map<number, HistoryRecord>} */
    const byId = new Map();
    lines = 0;
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      lines++;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const record = historyRecord(value);
      if (record && fresh(record)) byId.set(record.id, record);
    }
    records = [...byId.values()].sort((a, b) => a.time - b.time || a.id - b.id).slice(-limit);
    nextId = records.reduce((max, record) => Math.max(max, record.id), 0) + 1;
    oldest = records.length ? records[0].time : Infinity;
    if (lines !== records.length) compact();
    return records.length;
  }

  // Writes what is kept, in place of the file.
  function compact() {
    records = records.slice(-limit);
    try {
      if (!records.length) {
        fs.rmSync(file, { force: true });
      } else {
        fs.mkdirSync(dir, { recursive: true });
        replaceFileSync(file, records.map((record) => JSON.stringify(record) + '\n').join(''));
      }
      lines = records.length;
      oldest = records.length ? records[0].time : Infinity;
    } catch (error) {
      failed(error);
    }
  }

  // Drops the records past the age limit, which are the oldest.
  function prune() {
    const first = records.findIndex(fresh);
    if (first !== 0) records = first < 0 ? [] : records.slice(first);
  }

  function flush() {
    if (flushTimer) cancel(flushTimer);
    flushTimer = null;
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(file, batch.map((record) => JSON.stringify(record) + '\n').join(''));
      lines += batch.length;
      for (const record of batch) oldest = Math.min(oldest, record.time);
    } catch (error) {
      failed(error);
    }
    // Rewrite once the file holds a quarter more than the limit, or a day past the age limit.
    if (lines > limit * 1.25 || now() - oldest > maxAge + DAY) {
      prune();
      compact();
    }
  }

  /** @param {{ type: 'add', record: HistoryRecord } | { type: 'clear' }} change */
  function emit(change) {
    for (const listener of listeners) {
      // A listener that fails must not stop the record or the other listeners.
      try {
        listener(change);
      } catch {}
    }
  }

  /**
   * Adds a connection that ended (or was decided, for a request Electron sends) and writes it
   * within a second. The history numbers it; the time comes with it.
   * @param {Omit<HistoryRecord, 'id'>} input
   * @returns {HistoryRecord | null} null when a required field is missing or malformed
   */
  function add(input) {
    if (!loaded) load();
    const record = historyRecord({ ...input, id: nextId });
    if (!record) return null;
    nextId++;
    records.push(record);
    // Past the limit, the oldest leave in batches, not one copy of the list per record, so a
    // flood of requests costs little per record. What waits to be written is bounded the same
    // way: the file keeps no more than the limit either.
    if (records.length > limit + slack) records = records.slice(-limit);
    queue.push(record);
    if (queue.length > limit + slack) queue = queue.slice(-limit);
    if (!flushTimer) flushTimer = schedule(flush, FLUSH_DELAY);
    emit({ type: 'add', record });
    return record;
  }

  /**
   * The records of a period, oldest first.
   * @param {{ since?: number, until?: number }} [range]
   */
  function list({ since = -Infinity, until = Infinity } = {}) {
    if (!loaded) load();
    prune();
    return records.slice(-limit).filter((record) => record.time >= since && record.time <= until);
  }

  /**
   * One record by its number, while it is kept: a rule made from a Report row reads its
   * destination and source here, not from the page.
   * @param {number} id
   * @returns {HistoryRecord | null}
   */
  function get(id) {
    if (!loaded) load();
    prune();
    // As list() reads it: the slack beyond the limit is not kept.
    return records.slice(-limit).find((record) => record.id === id) || null;
  }

  /** Forgets every record and removes the file. */
  function clear() {
    loaded = true;
    if (flushTimer) cancel(flushTimer);
    flushTimer = null;
    queue = [];
    records = [];
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      failed(error);
    }
    lines = 0;
    oldest = Infinity;
    emit({ type: 'clear' });
  }

  /** @param {(change: { type: 'add', record: HistoryRecord } | { type: 'clear' }) => void} listener */
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  // close: writes what waits, for a quit.
  return { load, add, list, get, clear, flush, close: flush, subscribe, file };
}

module.exports = { FILE, LIMIT, MAX_AGE, createHistory, historyRecord };
