// @ts-check
'use strict';

// The connections the core relays that have not ended yet, for the Security view's Live tab
// (#372). The core reports each connection as it opens (`opened`, with its scope), once its
// destination is known (`dest`), its running byte counts once a second (`stats`), while it waits
// for an answer (`pending`), and when it ends (`finished`, which becomes an activity event).
// Connections are keyed by the run of the core and its own number, so a restarted core, whose
// numbers start again, never adds to or merges with the old ones; the old run's connections go
// when its process exits, since they were reset with it.
// The core drops events when Worktabs reads too slowly, a `finished` among them. Its stats list
// every open connection once a second while any is open, so a connection missing from them has
// ended and is dropped. Stats can be dropped too: a run that stops reporting has most likely
// nothing open, so its connections are hidden, shown again if its stats list them later, and
// forgotten after a long silence. A lost event never leaves a connection open for good.
// Testable without Electron.

/** @typedef {import('./activity').ActivityEvent['source']} ActivitySource */
/**
 * A connection shown in the view: its destination is known. `pending` is a connection the core
 * holds until the user answers (display only for now). Rates are bytes per second over the last
 * report. `path` is `core-bypass` for one that goes around the core (activity.js): the core sees that
 * it is open but not its bytes, and its host is null where the OS does not say it.
 * @typedef {{
 *   key: string, since: number, source: ActivitySource, protocol: string, host: string | null, port: number | null,
 *   path: string, kind: string | null, upstream: boolean, up: number, down: number, upRate: number, downRate: number, pending: boolean,
 * }} OpenConnection
 */

// A connection the stats leave out is dropped once it is older than this: one opened just after
// the core read its list is not in it yet.
const SETTLED = 1500;
// With nothing reported for this long, the run's connections are hidden...
const QUIET = 3000;
// ...and with nothing for this long, forgotten.
const FORGET = 60_000;

const count = (/** @type {unknown} */ value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : 0;

/** A connection's key: the core's own number starts again with each run. */
const keyOf = (/** @type {number} */ run, /** @type {unknown} */ conn) => Number.isSafeInteger(conn) ? `${run}:${conn}` : null;

/**
 * @param {{ now?: () => number, schedule?: (fn: () => void, ms: number) => any }} [options]
 */
function createConnections({ now = Date.now, schedule = unrefTimer } = {}) {
  /** @type {Map<string, OpenConnection & { at: number, shown: boolean, run: number, quiet: boolean }>} */
  const open = new Map();
  // When each run last reported its open connections.
  /** @type {Map<number, number>} */
  const reported = new Map();
  let sweeping = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();

  function changed() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  }

  /**
   * @param {number} run
   * @param {unknown} conn
   * @param {import('./policy').Source & { process?: string }} source the scope's
   * @param {boolean} upstream whether the scope chains through the user's own proxy
   * @param {string} [path]
   */
  function opened(run, conn, source, upstream, path = 'core-local') {
    const key = keyOf(run, conn);
    // Told twice (it cannot be, within a run), it stays one connection.
    if (!key || open.has(key)) return;
    /** @type {ActivitySource} */
    const who = { kind: source.kind };
    if (source.kind === 'workload') {
      if (source.repository) who.repository = source.repository;
      if (source.worktree) who.worktree = source.worktree;
      if (source.process) who.process = source.process;
    }
    const time = now();
    open.set(key, {
      key, run, since: time, at: time, source: who, protocol: '', host: '', port: 0, path, kind: null, upstream,
      up: 0, down: 0, upRate: 0, downRate: 0, pending: false, shown: false, quiet: false,
    });
    arm();
  }

  /**
   * The destination, once the core read it. Only from then on is the connection shown: one that
   * never shows its scope's token never gets this far.
   * @param {number} run
   * @param {unknown} conn
   * @param {{ protocol: string, host: string | null, port: number | null }} destination
   * @param {string | null} kind
   */
  function destination(run, conn, { protocol, host, port }, kind) {
    const item = open.get(keyOf(run, conn) || '');
    if (!item) return;
    Object.assign(item, { protocol, host, port, kind, shown: true });
    changed();
  }

  /**
   * The running byte counts of the run's open connections.
   * @param {number} run
   * @param {unknown} conns
   */
  function bytes(run, conns) {
    if (!Array.isArray(conns)) return;
    const time = now();
    reported.set(run, time);
    let any = false;
    const listed = new Set(conns.map((entry) => keyOf(run, entry && entry.conn)));
    for (const [key, item] of open) {
      if (item.run !== run || listed.has(key) || time - item.since < SETTLED) continue;
      open.delete(key);
      any = any || item.shown;
    }
    for (const entry of conns) {
      const item = open.get(keyOf(run, entry && entry.conn) || '');
      if (!item) continue;
      const up = count(entry.up), down = count(entry.down);
      const seconds = Math.max(time - item.at, 1) / 1000;
      // Counts only grow within a run; a smaller one would be a new count, not negative traffic.
      item.upRate = Math.round(Math.max(0, up - item.up) / seconds);
      item.downRate = Math.round(Math.max(0, down - item.down) / seconds);
      Object.assign(item, { up: Math.max(up, item.up), down: Math.max(down, item.down), at: time, quiet: false });
      any = any || item.shown;
    }
    if (any) changed();
  }

  /**
   * @param {number} run
   * @param {unknown} conn
   * @param {boolean} waiting
   */
  function pending(run, conn, waiting) {
    const item = open.get(keyOf(run, conn) || '');
    if (!item || item.pending === waiting) return;
    item.pending = waiting;
    if (item.shown) changed();
  }

  /**
   * @param {number} run
   * @param {unknown} conn
   */
  function ended(run, conn) {
    const key = keyOf(run, conn) || '';
    const item = open.get(key);
    if (!item) return;
    open.delete(key);
    if (item.shown) changed();
  }

  /**
   * The run's process exited: its connections were reset with it.
   * @param {number} run
   */
  function endRun(run) {
    reported.delete(run);
    let any = false;
    for (const [key, item] of open) {
      if (!key.startsWith(`${run}:`)) continue;
      open.delete(key);
      any = any || item.shown;
    }
    if (any) changed();
  }

  // A run that stopped reporting most likely has nothing open: the core reports every second while
  // it has. Its stats may have been dropped too, so its connections are hidden, not deleted, until
  // the silence is long.
  function sweep() {
    sweeping = null;
    const time = now();
    let any = false;
    for (const [key, item] of open) {
      const silent = time - Math.max(reported.get(item.run) ?? 0, item.since);
      if (silent >= FORGET) open.delete(key);
      else if (silent >= QUIET && !item.quiet) item.quiet = true;
      else continue;
      any = any || item.shown;
    }
    if (any) changed();
    arm();
  }

  function arm() {
    if (!sweeping && open.size) sweeping = schedule(sweep, QUIET);
  }

  /**
   * The connections with a known destination, oldest first.
   * @returns {OpenConnection[]}
   */
  function list() {
    return [...open.values()].filter((item) => item.shown && !item.quiet).map((item) => ({
      key: item.key, since: item.since, source: { ...item.source }, protocol: item.protocol, host: item.host, port: item.port,
      path: item.path, kind: item.kind, upstream: item.upstream, up: item.up, down: item.down, upRate: item.upRate, downRate: item.downRate, pending: item.pending,
    }));
  }

  /**
   * @param {() => void} listener
   * @returns {() => void} unsubscribes
   */
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { opened, destination, bytes, pending, ended, endRun, list, subscribe };
}

/**
 * A timer that does not keep the process alive.
 * @param {() => void} fn
 * @param {number} ms
 */
function unrefTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

module.exports = { createConnections, keyOf };
