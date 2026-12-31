// @ts-check
'use strict';

// The destinations a tab reached for the first time on this computer (docs/outbound.md#new-destinations),
// so that one an agent was talked into stands out from the many it uses every day. A host is new
// until the user marks it as checked. That is a signal to look, not a verdict: nothing is blocked.
//
// Only what a tab sends counts: its tools and its VS Code page. Worktabs' own requests and the
// links the user opens do not, and do not make a host known either, so an agent's first
// connection to a host Worktabs also uses is still new.
//
// Kept apart from the history (history.js), whose records leave with age, in
// <data folder>/outbound-hosts.json: the names of the hosts checked, and for each new one its
// first connection. With no file, or a damaged one, the list is made again from the history. A
// file that cannot be read is left alone and tried again.
// Testable without Electron.

const fs = require('node:fs');
const path = require('node:path');
const { readSavedSync } = require('../read-saved');
const { replaceFileSync } = require('../replace-file');
const { historyRecord } = require('./history');
const { isLoopbackHost } = require('./destinations');
const { createListeners } = require('./listeners');

/** @typedef {import('./security-feed').FeedRecord} FeedRecord */
/** @typedef {import('./security-feed').FeedOpen} FeedOpen */
/**
 * A host not checked yet, with its first connection. `count` and `up` add up what ended since; `up`
 * is null while nothing was measured. `reason`, `matched` and `unresolved` say how it was decided,
 * for a rule made from it; `reason` is null until a connection to the host ended. They are kept
 * here because the history may no longer have its record. `number` grows with each host found.
 * `root` is the top folder of the tab's worktree as Git gives it: `source.worktree` is the folder the
 * tab was opened by, which can be a link or a subfolder. It is null when no top folder was known, as
 * outside Git, and in an entry made from the history or by an earlier version.
 * @typedef {{ number: number, time: number, path: string, protocol: string, host: string, port: number,
 *   source: FeedRecord['source'], root: string | null, count: number, up: number | null, reason: string | null, matched: FeedRecord['matched'], unresolved: boolean }} NewHost
 */
/** @typedef {{ total: number, last: number, items: NewHost[] }} NewHosts newest first, at most SHOWN unless asked for more; `last` is the newest number */

const FILE = 'outbound-hosts.json';
const PATHS = ['core-local', 'core-bypass', 'electron-tabs'];
const SHOWN = 100;
// The hosts checked: the oldest go first, and are new again when they come back.
const CHECKED = 20_000;
// The new ones: past this, the first ones stay, so a flood of names cannot push out what came before it.
const NEW = 5_000;
const SAVE_DELAY = 1000;
const COUNT_DELAY = 30_000;
// After a failure. A try can block the app for a moment.
const RETRY_DELAY = 10_000;

// How the core ends a connection that never showed its scope's token (activity.js tells such a
// connection apart as it happens; the history has the result alone).
const NO_TOKEN = ['token_missing', 'token_invalid', 'auth_challenge'];

/**
 * Whether it counts. The update probe's page uses the tabs' paths too, but it is Worktabs itself.
 * An unknown source counts: a tab's page that could not be told apart, or an extension that the
 * update probe started. A host inside this computer does not: nothing leaves it there, and the
 * names under .localhost that VS Code's page uses would hide the hosts that matter.
 * @param {any} row
 */
const counts = (row) => PATHS.includes(row.path) && row.source?.kind !== 'app' && !NO_TOKEN.includes(row.result) &&
  !(typeof row.host === 'string' && isLoopbackHost(row.host));

/** @param {any} value @param {number} number @returns {NewHost | null} */
function newHost(value, number) {
  // The same checks as a history record: nothing else in an edited file is taken over.
  const row = historyRecord({ ...value, id: 0, outcome: 'ok', action: 'allow' });
  if (!row || row.host === null || row.port === null || !counts(row)) return null;
  const count = (/** @type {unknown} */ n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0 ? /** @type {number} */ (n) : null;
  return {
    number, time: row.time, path: row.path, protocol: row.protocol, host: row.host, port: row.port, source: row.source,
    root: typeof value.root === 'string' && value.root ? value.root : null,
    count: count(value.count) ?? 0, up: count(value.up),
    reason: value.reason === null ? null : row.reason, matched: row.matched, unresolved: row.unresolved,
  };
}

/**
 * @param {{ dir: string, replay?: () => Iterable<FeedRecord>, schedule?: (fn: () => void, ms: number) => any,
 *   recover?: () => Promise<{ hosts: NewHosts, tail: FeedRecord[] }> | null,
 *   cancel?: (timer: any) => void, log?: (line: string) => void }} options
 * `replay`: the history, oldest first, to make the list from when there is no file.
 */
function createNewHosts({ dir, recover, replay = () => [], schedule = setTimeout, cancel = clearTimeout, log = () => {} }) {
  const file = path.join(dir, FILE);
  /** @type {Set<string>} */
  let checked = new Set();
  /** @type {Map<string, NewHost>} in the order they were found */
  let found = new Map();
  /** @type {Map<string, string>} the open connection a host was found by, until it ends */
  const openers = new Map();
  let last = 0;
  /** @type {{ handle: any, delay: number, retry?: boolean } | null} */
  let timer = null;
  /** @type {import('./listeners').Listeners<[]>} */
  const { subscribe, emit } = createListeners();

  function changed(delay = SAVE_DELAY) {
    // A new host is written soon; counts that only grow wait longer.
    if (!timer || (!timer.retry && delay < timer.delay)) {
      if (timer) cancel(timer.handle);
      timer = { delay, handle: schedule(save, delay) };
    }
    emit();
  }

  function retry() {
    if (timer) cancel(timer.handle);
    timer = { delay: RETRY_DELAY, handle: schedule(save, RETRY_DELAY), retry: true };
  }

  function save() {
    if (!timer) return;
    cancel(timer.handle);
    timer = null;
    if (unreadable) {
      load();
      if (unreadable) return;
      emit();
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      replaceFileSync(file, JSON.stringify({ version: 1, checked: [...checked], new: [...found.values()] }));
    } catch (error) {
      log(`outbound hosts: ${/** @type {Error} */ (error).message}`);
      retry();
    }
  }

  // The file could not be read. Until it can, nothing is saved, and every host counts as new until it is
  // checked again (#773).
  let unreadable = false;
  let recovering = false;

  // First-connection flags must be final when recorded. If a tab arrives before the worker,
  // finish the original replay now and ignore the late answer.
  function finishReplay() {
    if (!recovering) return;
    recovering = false;
    for (const row of replay()) seen(row);
  }

  /** @param {{ hosts: NewHosts, tail: FeedRecord[] }} result */
  function restore({ hosts, tail }) {
    if (!recovering) return;
    const entries = new Map();
    if (hosts.total !== hosts.items.length || hosts.total > NEW || !Number.isSafeInteger(hosts.last)) return finishReplay();
    let previous = 0;
    for (const item of hosts.items.slice().reverse()) {
      const entry = newHost(item, item.number);
      if (!entry || !Number.isSafeInteger(entry.number) || entry.number <= previous ||
        entry.number > hosts.last || entries.has(entry.host)) return finishReplay();
      entries.set(entry.host, entry);
      previous = entry.number;
    }
    recovering = false;
    last = hosts.last;
    found = entries;
    if (found.size) changed();
    for (const row of tail) seen(row);
  }

  function load() {
    const late = unreadable;
    let text;
    try {
      text = readSavedSync(file, late);
    } catch (error) {
      log(`outbound hosts: ${/** @type {Error} */ (error).message}`);
      unreadable = true;
      retry();
      return;
    }
    unreadable = false;
    let value;
    try {
      value = JSON.parse(text ?? 'null');
    } catch (error) {
      log(`outbound hosts: ${/** @type {Error} */ (error).message}`);
    }
    const seenMeanwhile = [...found.values()];
    found = new Map();
    if (value?.version !== 1 || !Array.isArray(value.checked) || !Array.isArray(value.new)) {
      recovering = true;
      // The history has the connections that ended meanwhile. Not the worker: its numbers start again,
      // and "Mark all as checked" would take hosts that the page has not shown.
      const pending = late ? null : recover?.();
      if (pending) return pending.then(restore).catch(finishReplay);
      return finishReplay();
    }
    const checkedMeanwhile = checked;
    checked = new Set(value.checked.filter((/** @type {unknown} */ host) => typeof host === 'string' && host.length <= 253).slice(-CHECKED));
    for (const host of checkedMeanwhile) checked.add(host);
    for (const item of value.new.slice(0, NEW)) take(item);
    for (const item of seenMeanwhile) {
      const known = found.get(item.host);
      if (!known) {
        take(item);
        continue;
      }
      known.count += item.count;
      if (item.up !== null) known.up = (known.up ?? 0) + item.up;
      if (known.reason === null) Object.assign(known, { reason: item.reason, matched: item.matched, unresolved: item.unresolved });
    }
  }

  // Every host taken gets a number above those the page may have been drawn with.
  function take(/** @type {any} */ item) {
    const entry = newHost(item, last + 1);
    if (!entry || checked.has(entry.host) || found.has(entry.host) || found.size >= NEW) return;
    last++;
    found.set(entry.host, entry);
  }

  /**
   * The host's entry while it is new, made at its first connection.
   * @param {any} row
   */
  function entryOf(row) {
    if (row.host === null || !counts(row)) return null;
    const host = row.host.toLowerCase();
    const known = found.get(host);
    // Found by a source that is not known, a host is still new to the first tab that reaches it.
    const byTab = known?.source?.kind === 'unknown' && row.source?.kind === 'workload';
    if (known ? !byTab : checked.has(host) || found.size >= NEW) return known ?? null;
    const entry = newHost({ ...row, count: known?.count ?? 0, up: known?.up ?? null, reason: null }, last + 1);
    if (!entry) return known ?? null;
    last++;
    found.delete(host);
    openers.delete(host);
    found.set(host, entry);
    changed();
    return entry;
  }

  /**
   * A connection that ended, or a request that was decided.
   * @param {FeedRecord & { root?: string | null }} row
   * @param {string | null} [connection] the core's, as connections.js keys it
   * @returns {boolean} whether it is the first one to its host
   */
  function seen(row, connection = null) {
    if (recovering && row.host !== null && counts(row)) finishReplay();
    const before = last;
    const entry = entryOf(row);
    if (!entry) return false;
    entry.count++;
    if (row.bytesUp !== null) entry.up = (entry.up ?? 0) + row.bytesUp;
    // The first one to start, not the first to end. It can also go without a word (the core or
    // Worktabs exited, or its last event was lost): then none is marked.
    const first = entry.number > before || (connection !== null && openers.get(entry.host) === connection);
    if (first) openers.delete(entry.host);
    // The first one says how the host was decided. Until it ends, any other does.
    const decides = first || entry.reason === null;
    if (decides) Object.assign(entry, { reason: row.reason, matched: row.matched, unresolved: row.unresolved });
    changed(decides ? SAVE_DELAY : COUNT_DELAY);
    return first;
  }

  /**
   * The connections not ended yet: a long one to a new host is listed while it still sends.
   * @param {(FeedOpen & { root?: string | null })[]} open
   */
  function opened(open) {
    // Only the core has open ones.
    for (const item of open) {
      finishReplay();
      const before = last;
      const entry = entryOf({ ...item, time: item.since });
      if (entry && entry.number > before) openers.set(entry.host, item.key);
    }
  }

  /**
   * A host's first connection, for a rule made from it, once it is known how it was decided.
   * @param {string} host
   */
  function get(host) {
    const entry = found.get(host);
    return entry && entry.reason !== null ? { ...entry, reason: entry.reason } : null;
  }

  /**
   * Marks one host as checked, several by name, or every one up to a number, so that one found
   * after the page was drawn is not marked unseen.
   * @param {unknown} choice
   */
  function check(choice) {
    finishReplay();
    const { host, hosts, through } = choice && typeof choice === 'object' ? /** @type {Record<string, unknown>} */ (choice) : {};
    for (const entry of [...found.values()]) {
      if (entry.host !== host && !(Array.isArray(hosts) && hosts.includes(entry.host)) && !(typeof through === 'number' && entry.number <= through)) continue;
      found.delete(entry.host);
      openers.delete(entry.host);
      checked.add(entry.host);
    }
    if (checked.size > CHECKED) checked = new Set([...checked].slice(-CHECKED));
    changed();
  }

  /** @param {number} [limit] @returns {NewHosts} */
  function list(limit = SHOWN) {
    return { total: found.size, last, items: [...found.values()].slice(-limit).reverse() };
  }

  /** Forgets every host, with the history: what comes next is new again. */
  function clear() {
    recovering = unreadable = false;
    checked = new Set();
    found = new Map();
    openers.clear();
    changed();
    save();
  }

  function close() {
    recovering = false;
    save();
    if (timer) cancel(timer.handle);
    timer = null;
  }

  return { load, seen, opened, get, check, list, clear, subscribe, close, file };
}

module.exports = { createNewHosts, CHECKED, NEW, SHOWN };
