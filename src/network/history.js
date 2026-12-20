// The outbound activity history the Security view reads (docs/outbound.md#security-view): every
// recorded decision and how its connection ended, kept on this machine in
// <dataDir>/outbound-history.jsonl, bounded by count and age, and cleared from the view.
//
// A record says where a connection went and what was decided, never what was sent. It is built
// from a fixed list of fields (historyRecord), so nothing else a caller passes reaches the file:
// no URL path or query, credentials, headers, bodies or command arguments. Lines read back are
// built the same way, so a damaged or edited file cannot add fields either.
// Testable without Electron.
const fs = require('node:fs');
const path = require('node:path');
const { replaceFileSync } = require('../replace-file');

/**
 * How a connection ended, as the view labels it. `pending` waits for the user; the others are
 * final. `handoff` went to another app (the system browser for a web link, or the app a link's
 * scheme opens), whose own connections are outside Worktabs.
 * @typedef {'ok' | 'closed' | 'rejected' | 'error' | 'pending' | 'handoff'} Outcome
 */
/**
 * @typedef {{
 *   kind: 'app' | 'workload' | 'unknown', repository: string | null, worktree: string | null,
 *   environment: string, agent: string | null, process: string | null,
 * }} RecordSource
 */
/**
 * One connection. `violation` is a rule the connection broke without being stopped: in Monitor,
 * or on a path that can only observe. `bytesUp` and `bytesDown` are null where they are not
 * measured (Electron does not report them). A link handed to another app by its scheme (handoff
 * `app`) keeps only that scheme: its host and port are null.
 * @typedef {{
 *   id: number, time: number, path: string, outcome: Outcome, action: 'allow' | 'deny',
 *   reason: string, rule: string | null, mode: string | null, scope: string | null,
 *   via: string | null, handoff: string | null, unresolved: boolean, level: 'enforce' | 'observe' | null,
 *   protocol: string, host: string | null, port: number | null, source: RecordSource,
 *   violation: { reason: string, rule: string | null } | null,
 *   bytesUp: number | null, bytesDown: number | null, duration: number | null,
 * }} HistoryRecord
 */

const FILE = 'outbound-history.jsonl';
const LIMIT = 20000;
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
// A record waits this long for its end (finish) before it is written as it is.
const SETTLE = 15 * 1000;
const FLUSH_DELAY = 1000;

const OUTCOMES = ['ok', 'closed', 'rejected', 'error', 'pending', 'handoff'];
const SOURCE_KINDS = ['app', 'workload', 'unknown'];
const PROTOCOLS = ['http', 'https', 'ws', 'wss', 'tcp', 'udp'];
// A link's scheme as activity.js keeps it (mailto, vscode, file): a name, never what follows it.
const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;

/** A label from a fixed vocabulary: a reason code, a mode, a path name. */
const code = (/** @type {unknown} */ value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : null;
/** A name the user chose (a rule id), a folder or a repository id: no control characters. */
const text = (/** @type {unknown} */ value, max = 4096) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
/**
 * A host as the rules spell it (destinations.js): a name, an IPv4 address or an IPv6 address
 * without brackets. Anything else, such as `user:secret@host` or a path, is refused whole.
 */
const hostName = (/** @type {unknown} */ value) =>
  typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?\.?$|^[0-9a-f:.]+$/i.test(value)
    && !/[@/?#\s]/.test(value) ? value.toLowerCase() : null;
const count = (/** @type {unknown} */ value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : null;

/**
 * Builds a record from the fields it keeps, or null when a required one is missing or malformed.
 * @param {any} input
 * @returns {HistoryRecord | null}
 */
function historyRecord(input) {
  if (!input || typeof input !== 'object') return null;
  const time = count(input.time);
  const id = count(input.id);
  const source = input.source && typeof input.source === 'object' ? input.source : {};
  if (time === null || id === null) return null;
  const schemeOnly = input.handoff === 'app' && input.host === null && input.port === null;
  const host = schemeOnly ? null : hostName(input.host);
  const port = schemeOnly ? null : count(input.port);
  if (schemeOnly ? typeof input.protocol !== 'string' || !SCHEME.test(input.protocol)
    : !host || !port || port > 65535 || !PROTOCOLS.includes(input.protocol)) return null;
  if (!OUTCOMES.includes(input.outcome) || !['allow', 'deny'].includes(input.action) || !SOURCE_KINDS.includes(source.kind)) return null;
  const violation = input.violation && typeof input.violation === 'object' && code(input.violation.reason)
    ? { reason: /** @type {string} */ (code(input.violation.reason)), rule: text(input.violation.rule, 200) } : null;
  return {
    id, time, path: code(input.path) || 'unknown', outcome: input.outcome, action: input.action,
    reason: code(input.reason) || 'unknown', rule: text(input.rule, 200), mode: code(input.mode), scope: text(input.scope),
    via: code(input.via), handoff: code(input.handoff), unresolved: input.unresolved === true,
    level: input.level === 'enforce' || input.level === 'observe' ? input.level : null,
    protocol: input.protocol, host, port,
    source: {
      kind: source.kind,
      repository: source.kind === 'workload' ? text(source.repository) : null,
      worktree: source.kind === 'workload' ? text(source.worktree) : null,
      environment: text(source.environment, 200) || 'unknown',
      agent: code(source.agent),
      // A process name only (node.exe), never a path or its arguments.
      process: typeof source.process === 'string' && /^[\w.+-]{1,100}$/.test(source.process) ? source.process : null,
    },
    violation,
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
  /** Records not written yet, by id: they wait for their end, up to SETTLE. */
  /** @type {Map<number, { record: HistoryRecord, timer: any }>} */
  const unsettled = new Map();
  /** @type {HistoryRecord[]} */
  let queue = [];
  let flushTimer = null;
  let lines = 0;
  let nextId = 1;
  /** @type {Set<(change: { type: 'add' | 'update' | 'clear', record?: HistoryRecord }) => void>} */
  const listeners = new Set();

  const fresh = (/** @type {HistoryRecord} */ record) => now() - record.time <= maxAge;

  function load() {
    let content = '';
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') log(`outbound history: ${/** @type {Error} */ (error).message}`);
    }
    const byId = new Map();
    lines = 0;
    for (const line of content.split('\n')) {
      if (!line) continue;
      lines++;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const record = historyRecord(value);
      // A record written again later (its end) replaces the earlier line.
      if (record && fresh(record)) byId.set(record.id, record);
    }
    records = [...byId.values()].sort((a, b) => a.time - b.time || a.id - b.id).slice(-limit);
    nextId = records.reduce((max, record) => Math.max(max, record.id), 0) + 1;
    // Rewrite when old, damaged or repeated lines make up much of the file.
    if (lines > records.length * 1.25 + 100) compact();
    return records.length;
  }

  function compact() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      replaceFileSync(file, records.map(record => JSON.stringify(record) + '\n').join(''));
      lines = records.length;
    } catch (error) {
      log(`outbound history: ${/** @type {Error} */ (error).message}`);
    }
  }

  function flush() {
    if (flushTimer) cancel(flushTimer);
    flushTimer = null;
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(file, batch.map(record => JSON.stringify(record) + '\n').join(''));
      lines += batch.length;
    } catch (error) {
      log(`outbound history: ${/** @type {Error} */ (error).message}`);
    }
    if (lines > limit * 1.25) compact();
  }

  /** @param {HistoryRecord} record */
  function write(record) {
    queue.push(record);
    if (!flushTimer) flushTimer = schedule(flush, FLUSH_DELAY);
  }

  /** @param {{ type: 'add' | 'update' | 'clear', record?: HistoryRecord }} change */
  function emit(change) {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch {}
    }
  }

  /**
   * Adds a record. One that is still `pending`, or that may still end differently (`settle`),
   * is written once it ends, or after SETTLE as it is.
   * @param {Omit<HistoryRecord, 'id' | 'time'> & { time?: number }} input
   * @param {{ settle?: boolean }} [options]
   * @returns {HistoryRecord | null}
   */
  function add(input, { settle = false } = {}) {
    const record = historyRecord({ ...input, id: nextId, time: input.time ?? now() });
    if (!record) return null;
    nextId++;
    records.push(record);
    if (records.length > limit) records = records.slice(-limit);
    if (settle || record.outcome === 'pending') {
      unsettled.set(record.id, { record, timer: schedule(() => settleRecord(record.id), SETTLE) });
    } else {
      write(record);
    }
    emit({ type: 'add', record });
    return record;
  }

  /** @param {number} id */
  function settleRecord(id) {
    const entry = unsettled.get(id);
    if (!entry) return;
    unsettled.delete(id);
    write(entry.record);
  }

  /**
   * The end of a connection added earlier: its outcome, and the bytes and duration where known.
   * @param {number} id
   * @param {{ outcome?: Outcome, action?: 'allow' | 'deny', reason?: string, rule?: string | null,
   *   bytesUp?: number | null, bytesDown?: number | null, duration?: number | null }} change
   */
  function finish(id, change) {
    const at = records.findIndex(record => record.id === id);
    if (at < 0) return null;
    const record = historyRecord({ ...records[at], ...change });
    if (!record) return null;
    records[at] = record;
    const entry = unsettled.get(id);
    if (entry) {
      cancel(entry.timer);
      unsettled.delete(id);
    }
    // A record already written is written again; the later line wins when the file is read.
    if (record.outcome !== 'pending') write(record);
    emit({ type: 'update', record });
    return record;
  }

  /**
   * The records of a period, oldest first.
   * @param {{ since?: number, until?: number }} [range]
   */
  function list({ since = -Infinity, until = Infinity } = {}) {
    return records.filter(record => record.time >= since && record.time <= until && fresh(record));
  }

  function clear() {
    for (const entry of unsettled.values()) cancel(entry.timer);
    unsettled.clear();
    queue = [];
    records = [];
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      log(`outbound history: ${/** @type {Error} */ (error).message}`);
    }
    lines = 0;
    emit({ type: 'clear' });
  }

  /** Writes what waits, for a quit. */
  function close() {
    for (const [id] of unsettled) settleRecord(id);
    flush();
  }

  /** @param {(change: { type: 'add' | 'update' | 'clear', record?: HistoryRecord }) => void} listener */
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { load, add, finish, list, clear, close, flush, subscribe, file };
}

module.exports = { FILE, LIMIT, MAX_AGE, createHistory, historyRecord };
