// @ts-check
'use strict';

// The outbound history behind the Security view's Report tab (docs/outbound.md#history): every
// decision the activity records (activity.js), as the row the view shows (security-feed.js),
// kept on this machine in the data folder, bounded by count and age, and cleared from the view.
//
// The file being written, outbound-history.jsonl, is rotated: at 10,000 records it is compressed
// into outbound-history/ (about a thirtieth of its size) and starts again. Only the file being
// written is kept in memory. The Report reads a period in parts, newest first, one file each, so
// weeks of records never hold up the main process.
//
// A record says where a connection went, what was decided and how it ended, never what was
// sent. It is built from a fixed list of fields (historyRecord), each checked, so nothing else a
// caller passes reaches the file: no URL path or query, credentials, headers or bodies. A program
// that went around the core also has its command line, as the core masked it (direct.js). Lines read back are built the same way, so a damaged or edited file cannot add
// fields either. Each activity event is final when it is recorded (the core reports a connection
// when it ends), so a record is written once and never changed.
// Testable without Electron.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { readSavedSync } = require('../read-saved');
const { replaceFileSync } = require('../replace-file');
const { directOf } = require('./direct');
const { hostName, processName, text } = require('./fields');
const { createListeners } = require('./listeners');

/** @typedef {import('./security-feed').FeedRecord} FeedRecord */
/**
 * One connection, as the Report reads it: the fields of a feed row, with the history's own
 * number. Bytes and duration are null where they were not measured (Electron reports neither).
 * A link handed to another app by its scheme keeps only that scheme: its host and port are null, as
 * are those of a UDP socket around the core whose peer the OS does not say.
 * @typedef {FeedRecord} HistoryRecord
 */

const FILE = 'outbound-history.jsonl';
const FOLDER = 'outbound-history';
const LIMIT = 1_000_000;
const ROTATE = 10_000;
const DAY = 24 * 60 * 60 * 1000;
const MAX_AGE = 90 * DAY;
// A rotated file is about 6 MB when read. One that unpacks to far more is not one of ours.
const MAX_UNPACKED = 128 * 1024 * 1024;
const FLUSH_DELAY = 1000;
// After a failure. A try can block the app for a moment.
const RETRY_DELAY = 10_000;

const OUTCOMES = ['ok', 'closed', 'rejected', 'error', 'handoff'];
const SOURCE_KINDS = ['app', 'workload', 'unknown'];
// A scheme's name (https, tcp, mailto), never what follows it.
const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;

/** @param {unknown} value */
const count = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : null;
/** A label from a fixed vocabulary: a reason code, a mode, a path name. */
const code = (/** @type {unknown} */ value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : null;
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
  const schemeOnly = (input.handoff === 'app' || (input.path === 'core-bypass' && input.protocol === 'udp')) && input.host === null && input.port === null;
  const host = schemeOnly ? null : hostName(input.host);
  const port = schemeOnly ? null : count(input.port);
  if (!schemeOnly && (!host || !port || port > 65535)) return null;
  const matched = input.matched && typeof input.matched === 'object' && ['allow', 'deny'].includes(input.matched.action) && code(input.matched.reason)
    // A reason code from the core as well as from Worktabs: checked for its form, not its name.
    ? { action: input.matched.action, reason: /** @type {any} */ (code(input.matched.reason)), rule: text(input.matched.rule, 128) } : null;
  const workload = source.kind === 'workload';
  const direct = input.path === 'core-bypass' ? directOf(source.direct) : null;
  return {
    id, time, path: code(input.path) || 'unknown', outcome: input.outcome, action: input.action,
    reason: code(input.reason) || 'unknown', rule: text(input.rule, 128), mode: code(input.mode), matched,
    via: input.via === 'upstream-proxy' ? 'upstream-proxy' : null,
    handoff: input.handoff === 'browser' || input.handoff === 'app' ? input.handoff : null,
    unresolved: input.unresolved === true, first: input.first === true, prompt: input.prompt === 'unavailable' ? 'unavailable' : null,
    protocol: input.protocol, host, port,
    // Electron's resource type (mainFrame, xhr) or the core's request kind (connect, http, socks).
    kind: typeof input.kind === 'string' && /^[A-Za-z]{1,32}$/.test(input.kind) ? input.kind : null,
    source: {
      kind: source.kind,
      repository: workload ? text(source.repository) : null,
      worktree: workload ? text(source.worktree) : null,
      environment: environment(source.environment) || 'unknown',
      agent: code(source.agent),
      process: processName(source.process),
      ...(direct ? { direct } : {}),
    },
    // The core's reason code for how the connection ended (token_missing, upstream_reset).
    result: typeof input.result === 'string' && /^[a-z_]{1,40}$/.test(input.result) ? input.result : null,
    bytesUp: count(input.bytesUp), bytesDown: count(input.bytesDown), duration: count(input.duration),
  };
}

/**
 * A rotated file. Its name says what it holds, so a read opens only the files it needs:
 * `<first id>-<last id>-<records>_<oldest time>-<newest time>.jsonl.gz`.
 * @typedef {{ name: string, first: number, last: number, count: number, from: number, to: number }} Rotated
 */
/** @param {string} name @returns {Rotated | null} */
function rotatedFile(name) {
  const match = /^(\d{1,16})-(\d{1,16})-(\d{1,9})_(\d{1,16})-(\d{1,16})\.jsonl\.gz$/.exec(name);
  if (!match) return null;
  const [first, last, records, from, to] = match.slice(1).map(Number);
  return { name, first, last, count: records, from, to };
}

/** @param {HistoryRecord[]} records */
const toText = (records) => records.map((record) => JSON.stringify(record) + '\n').join('');

/**
 * The records in a file's text, oldest first, with the number of its lines. A line that is damaged
 * is dropped, and of two with one number the later stays.
 * @param {string} content
 */
function parseRecords(content) {
  /** @type {Map<number, HistoryRecord>} */
  const byId = new Map();
  let lines = 0;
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
    if (record) byId.set(record.id, record);
  }
  return { lines, records: [...byId.values()].sort((a, b) => a.time - b.time || a.id - b.id) };
}

/**
 * @param {{ dir: string, limit?: number, rotateAt?: number, maxAge?: number, now?: () => number,
 *   analyze?: import('../analysis-service').Analyze,
 *   schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void, log?: (line: string) => void }} options
 */
function createHistory({ dir, analyze, limit = LIMIT, rotateAt = ROTATE, maxAge = MAX_AGE, now = Date.now, schedule = setTimeout, cancel = clearTimeout, log = () => {} }) {
  const file = path.join(dir, FILE);
  const folder = path.join(dir, FOLDER);
  /** @type {HistoryRecord[]} those of the file being written, oldest first */
  let records = [];
  /** @type {HistoryRecord[]} added, not written yet */
  let queue = [];
  /** @type {Rotated[]} oldest first */
  let rotated = [];
  let flushTimer = null;
  // How many records make the file being written full. More than rotateAt after a rotation failed.
  let full = rotateAt;
  let nextId = 1;
  // Ids continue from the files', so they are read before the first record is added.
  let loaded = false;
  // The file or the folder could not be read. Until both can, nothing is written (#773).
  let unreadable = false;
  // The file does not hold what `records` does: a write failed, or was cut off. It is then replaced
  // as a whole, so nothing is in it twice.
  let behind = false;
  /** @type {import('./listeners').Listeners<[{ type: 'add', record: HistoryRecord } | { type: 'clear' }]>} */
  const { subscribe, emit } = createListeners();

  const fresh = (/** @type {HistoryRecord} */ record) => now() - record.time <= maxAge;
  const failed = (/** @type {unknown} */ error) => log(`outbound history: ${/** @type {Error} */ (error).message}`);

  /** @template T @param {() => T} run @param {T} missing what a file or folder that is not there reads as */
  function attempt(run, missing) {
    try {
      return run();
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') failed(error);
      return missing;
    }
  }

  /** @param {string[]} names */
  const rotatedOf = (names) => names.map(rotatedFile).filter((item) => item !== null).sort((a, b) => a.first - b.first);

  function readFolder() {
    try {
      return fs.readdirSync(folder);
    } catch (error) {
      // ENOTDIR: a file is in its place, so there are no archives.
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return [];
      throw error;
    }
  }

  /**
   * Reads the file being written and lists the rotated ones. What is past the limits or damaged is
   * dropped. What was recorded while they could not be read follows.
   */
  function load() {
    let names, content;
    try {
      names = readFolder();
      content = readSavedSync(file, unreadable) ?? '';
    } catch (error) {
      failed(error);
      // The numbers in use are not known. The time is above any count of records.
      if (!unreadable) nextId = Math.max(nextId, now());
      loaded = unreadable = true;
      retry();
      return;
    }
    const added = records;
    loaded = true;
    unreadable = false;
    queue = [];
    full = rotateAt;
    rotated = rotatedOf(names);
    const done = rotated.at(-1)?.last ?? 0;
    const read = parseRecords(content);
    // Records also in a rotated file are there because Worktabs ended between writing it and
    // starting this one again.
    records = read.records.filter((record) => record.id > done && fresh(record));
    // The last line's end is missing when an append was cut off right before it.
    behind = read.lines !== records.length || added.length > 0 || (content !== '' && !content.endsWith('\n'));
    const last = records.reduce((max, record) => Math.max(max, record.id), done);
    // The clock was set back since numbers came from it.
    const taken = added.length > 0 && added[0].id <= last;
    records = records.concat(taken ? added.map((record, i) => ({ ...record, id: last + 1 + i })) : added);
    nextId = (records.at(-1)?.id ?? last) + 1;
    if (behind) rewrite();
    rotate();
    dropOld();
  }

  function retry() {
    if (!flushTimer) flushTimer = schedule(flush, RETRY_DELAY);
  }

  // Writes the records in place of the file being written.
  function rewrite() {
    behind = true;
    attempt(() => {
      if (records.length) {
        fs.mkdirSync(dir, { recursive: true });
        replaceFileSync(file, toText(records));
      } else {
        fs.rmSync(file, { force: true });
      }
      behind = false;
    }, undefined);
    if (behind) retry();
  }

  // Memory stays bounded while the disk takes nothing. The next try waits for more records.
  function hold() {
    if (records.length >= 2 * rotateAt) records = records.slice(-rotateAt);
    full = records.length + Math.ceil(rotateAt / 10);
  }

  // Once the file being written is full, compresses it into the folder and starts it again.
  function rotate() {
    if (records.length < full) return;
    const ids = records.map((record) => record.id);
    const name = `${ids.reduce((a, b) => Math.min(a, b))}-${ids.reduce((a, b) => Math.max(a, b))}-${records.length}`
      + `_${records.reduce((min, record) => Math.min(min, record.time), Infinity)}-${records.reduce((max, record) => Math.max(max, record.time), 0)}.jsonl.gz`;
    try {
      fs.mkdirSync(folder, { recursive: true });
      replaceFileSync(path.join(folder, name), zlib.gzipSync(toText(records)));
    } catch (error) {
      failed(error);
      // Another program may hold the file for a moment, so try again soon, but not for each record.
      hold();
      return;
    }
    full = rotateAt;
    rotated.push(/** @type {Rotated} */ (rotatedFile(name)));
    records = [];
    rewrite();
  }

  // Removes the rotated files past the age limit, and the oldest ones while there are too many records.
  function dropOld() {
    let total = rotated.reduce((sum, item) => sum + item.count, records.length);
    rotated = rotated.filter((item) => {
      if (now() - item.to <= maxAge && total <= limit) return true;
      total -= item.count;
      attempt(() => fs.rmSync(path.join(folder, item.name), { force: true }), undefined);
      return false;
    });
  }

  function flush() {
    if (flushTimer) cancel(flushTimer);
    flushTimer = null;
    if (unreadable) {
      load();
      if (unreadable && records.length >= full) hold();
      return;
    }
    if (!queue.length && !behind) return;
    const batch = queue;
    queue = [];
    if (behind) {
      rewrite();
    } else {
      behind = true;
      attempt(() => {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(file, toText(batch));
        behind = false;
      }, undefined);
      if (behind) retry();
    }
    // Rewrite once the oldest record is a day past the age limit, not for each one that passes it.
    if (records.length && now() - records[0].time > maxAge + DAY) {
      records = records.filter(fresh);
      rewrite();
    }
    rotate();
    dropOld();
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
    queue.push(record);
    // A flood is written as it comes, so memory never holds more than one file's records.
    if (records.length >= full) flush();
    else if (!flushTimer) flushTimer = schedule(flush, FLUSH_DELAY);
    emit({ type: 'add', record });
    return record;
  }

  /** @param {Rotated} item */
  const readRotated = (item) => parseRecords(attempt(
    () => zlib.gunzipSync(fs.readFileSync(path.join(folder, item.name)), { maxOutputLength: MAX_UNPACKED }).toString('utf8'), '')).records;

  /**
   * A part of a period's records, oldest first in the part. The first part is the file being
   * written; each next one is an older file. `before` asks for the next part, and is null after the
   * last. It is a record's number, so a rotation between two parts repeats and skips nothing.
   * @param {{ since?: number, until?: number, before?: number }} [range]
   * @returns {Promise<{ records: HistoryRecord[], before: number | null }>}
   */
  async function read({ since = -Infinity, until = Infinity, before } = {}) {
    if (!loaded) load();
    const start = Math.max(since, now() - maxAge);
    /** @param {number} id */
    const older = (id) => rotated.findLast((item) => item.first < id && item.to >= start && item.from <= until);
    const item = before === undefined ? null : older(before);
    const next = before === undefined ? older(Infinity) : item && older(item.first);
    // Only a period boundary needs a filter. Sending a whole archive back over the pipe
    // costs more than unpacking it here.
    if (item && analyze && (start > item.from || until < item.to)) {
      const rows = await analyze('history', {
        files: [path.join(folder, item.name)], since: Math.max(0, Math.ceil(start)),
        ...(Number.isFinite(until) ? { until: Math.floor(until) } : {}),
      }).catch(() => null);
      // Clearing or pruning the history while a read was in flight retires this file.
      if (!rotated.includes(item)) return { records: [], before: null };
      if (Array.isArray(rows)) return { records: rows, before: next ? next.last + 1 : null };
    }
    const from = before === undefined ? records : item ? readRotated(item) : [];
    return { records: from.filter((record) => record.time >= start && record.time <= until), before: next ? next.last + 1 : null };
  }

  // Only immutable archives go to the worker. The last file may contain unwritten rows.
  function recoverHosts() {
    if (!loaded) load();
    if (!analyze || !rotated.length) return null;
    const since = Math.max(0, now() - maxAge);
    const files = rotated.map((item) => path.join(folder, item.name));
    const tail = records.filter((row) => row.time >= since);
    return analyze('hosts', { files, since }).then((hosts) => ({ hosts, tail }));
  }

  /** Every record, oldest first, one file at a time. */
  function* all() {
    if (!loaded) load();
    for (const item of rotated) yield* readRotated(item).filter(fresh);
    yield* records.filter(fresh);
  }

  /**
   * One record by its number, while it is kept: a rule made from a Report row reads its
   * destination and source here, not from the page.
   * @param {number} id
   * @returns {HistoryRecord | null}
   */
  function get(id) {
    if (!loaded) load();
    const item = rotated.find((one) => one.first <= id && id <= one.last);
    return (item ? readRotated(item) : records).find((record) => record.id === id && fresh(record)) || null;
  }

  /** Forgets every record and removes the files. */
  function clear() {
    loaded = true;
    unreadable = false;
    if (flushTimer) cancel(flushTimer);
    flushTimer = null;
    queue = [];
    records = [];
    rewrite();
    attempt(() => fs.rmSync(folder, { recursive: true, force: true }), undefined);
    // A file that could not be removed is still there to read, so it stays listed.
    rotated = rotatedOf(attempt(readFolder, /** @type {string[]} */ ([])));
    emit({ type: 'clear' });
  }

  /** Writes what waits, for a quit. */
  function close() {
    flush();
    if (flushTimer) cancel(flushTimer);
    flushTimer = null;
  }

  return { load, add, read, all, recoverHosts, get, clear, flush, close, subscribe, file, folder };
}

module.exports = { FILE, FOLDER, LIMIT, MAX_AGE, createHistory, historyRecord };
