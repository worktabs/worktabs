// @ts-check
'use strict';

// The connections the core relays that have not ended yet, for the Security view's Live tab
// (#372). The core reports each connection as it opens (`opened`, with its scope), once its
// destination is known (`dest`), its running byte counts once a second (`stats`), while it waits
// for an answer (`pending`), and when it ends (`finished`, which becomes an activity event).
// Connections are keyed by the run of the core and its own number, so a restarted core, whose
// numbers start again, never adds to or merges with the old ones; the old run's connections go
// when its process exits, since they were reset with it.
// Testable without Electron.

/** @typedef {import('./activity').ActivityEvent['source']} ActivitySource */
/**
 * A connection shown in the view: its destination is known. `pending` is a connection the core
 * holds until the user answers (display only for now). Rates are bytes per second over the last
 * report.
 * @typedef {{
 *   key: string, since: number, source: ActivitySource, protocol: string, host: string, port: number,
 *   kind: string | null, upstream: boolean, up: number, down: number, upRate: number, downRate: number, pending: boolean,
 * }} OpenConnection
 */

const count = (/** @type {unknown} */ value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : 0;

/** @param {{ now?: () => number }} [options] */
function createConnections({ now = Date.now } = {}) {
  /** @type {Map<string, OpenConnection & { at: number, shown: boolean }>} */
  const open = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();

  function changed() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  }

  const keyOf = (/** @type {number} */ run, /** @type {unknown} */ conn) => Number.isSafeInteger(conn) ? `${run}:${conn}` : null;

  /**
   * @param {number} run
   * @param {unknown} conn
   * @param {import('./policy').Source} source the scope's
   * @param {boolean} upstream whether the scope chains through the user's own proxy
   */
  function opened(run, conn, source, upstream) {
    const key = keyOf(run, conn);
    // Told twice (it cannot be, within a run), it stays one connection.
    if (!key || open.has(key)) return;
    /** @type {ActivitySource} */
    const who = { kind: source.kind };
    if (source.kind === 'workload') {
      if (source.repository) who.repository = source.repository;
      if (source.worktree) who.worktree = source.worktree;
    }
    const time = now();
    open.set(key, {
      key, since: time, at: time, source: who, protocol: '', host: '', port: 0, kind: null, upstream,
      up: 0, down: 0, upRate: 0, downRate: 0, pending: false, shown: false,
    });
  }

  /**
   * The destination, once the core read it. Only from then on is the connection shown: one that
   * never shows its scope's token never gets this far.
   * @param {number} run
   * @param {unknown} conn
   * @param {{ protocol: string, host: string, port: number }} destination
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
    let any = false;
    for (const entry of conns) {
      const item = open.get(keyOf(run, entry && entry.conn) || '');
      if (!item) continue;
      const up = count(entry.up), down = count(entry.down);
      const seconds = Math.max(time - item.at, 1) / 1000;
      // Counts only grow within a run; a smaller one would be a new count, not negative traffic.
      item.upRate = Math.round(Math.max(0, up - item.up) / seconds);
      item.downRate = Math.round(Math.max(0, down - item.down) / seconds);
      Object.assign(item, { up: Math.max(up, item.up), down: Math.max(down, item.down), at: time });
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
    let any = false;
    for (const [key, item] of open) {
      if (!key.startsWith(`${run}:`)) continue;
      open.delete(key);
      any = any || item.shown;
    }
    if (any) changed();
  }

  /**
   * The connections with a known destination, oldest first.
   * @returns {OpenConnection[]}
   */
  function list() {
    return [...open.values()].filter((item) => item.shown).map((item) => ({
      key: item.key, since: item.since, source: { ...item.source }, protocol: item.protocol, host: item.host, port: item.port,
      kind: item.kind, upstream: item.upstream, up: item.up, down: item.down, upRate: item.upRate, downRate: item.downRate, pending: item.pending,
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

module.exports = { createConnections };
