// Outbound decisions as they happen, kept in memory, bounded, for the activity view (#372) to
// read and persist. An event names where a connection went and what was decided, never what
// was sent: no URL path or query, headers, cookies, bodies or command arguments. record() builds
// the event from the fields it keeps, so no caller can slip one of those in.
// Testable without Electron.

/** @typedef {import('./policy').Decision} Decision */
/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./destinations').Destination} Destination */
/**
 * One decision.
 * - `path`: the way out it took (`electron-app`, `electron-tabs`, `external-links`, ...).
 * - `source`: who opened it, without its launch id.
 * - `action`: what happened to it. A decision that would have asked the user (`prompt`) is
 *   denied while there is no place to ask, and says so in `prompt: 'unavailable'`.
 * - `handoff`: the connection went to another app: `browser` for a web link, `app` for a link
 *   another app opens by its scheme (mailto:, vscode:, file:). Such a link keeps only its scheme
 *   (`protocol`), with no host or port.
 * @typedef {{
 *   seq: number, time: number, path: string,
 *   source: { kind: Source['kind'], repository?: string, worktree?: string },
 *   protocol: string, host: string | null, port: number | null,
 *   action: 'allow' | 'deny', reason: Decision['reason'], rule: string | null, mode: Decision['mode'], scope: string | null,
 *   matched: Decision['matched'] | null, via: Decision['via'], unresolved: boolean,
 *   prompt: 'unavailable' | null, handoff: Handoff | null, kind: string | null,
 * }} ActivityEvent
 */
/** @typedef {'browser' | 'app'} Handoff */
/**
 * @typedef {{ path: string, source: Source, destination: Destination | { protocol: string, host: null, port: null },
 *   decision: Decision, action?: 'allow' | 'deny', handoff?: Handoff | null, kind?: string | null }} ActivityInput
 */

const LIMIT = 1000;

/**
 * @param {{ limit?: number, now?: () => number }} [options]
 */
function createActivity({ limit = LIMIT, now = Date.now } = {}) {
  /** @type {ActivityEvent[]} */
  let events = [];
  /** @type {Set<(event: ActivityEvent) => void>} */
  const listeners = new Set();
  let seq = 0;

  /**
   * @param {ActivityInput} input
   * @returns {ActivityEvent}
   */
  function record({ path, source, destination, decision, action, handoff = null, kind = null }) {
    const final = action || (decision.action === 'allow' ? 'allow' : 'deny');
    /** @type {ActivityEvent['source']} */
    const who = { kind: source.kind };
    if (source.kind === 'workload') {
      if (source.repository) who.repository = source.repository;
      if (source.worktree) who.worktree = source.worktree;
    }
    /** @type {ActivityEvent} */
    const event = {
      seq: ++seq, time: now(), path, source: who,
      // Only a scheme's name: a link's scheme is whatever its page wrote.
      protocol: /^[a-z][a-z0-9+.-]{0,31}$/.test(destination.protocol) ? destination.protocol : 'invalid',
      host: destination.host, port: destination.port,
      action: final, reason: decision.reason, rule: decision.rule, mode: decision.mode, scope: decision.scope,
      matched: decision.matched ? { ...decision.matched } : null, via: decision.via, unresolved: decision.unresolved,
      prompt: decision.action === 'prompt' ? 'unavailable' : null, handoff,
      // The kind of request (Electron's resource type, such as mainFrame or xhr), when known.
      kind: typeof kind === 'string' && /^[A-Za-z]{1,32}$/.test(kind) ? kind : null,
    };
    events.push(event);
    if (events.length > limit) events = events.slice(-limit);
    for (const listener of listeners) {
      // A listener that fails must not stop the request or the other listeners.
      try {
        listener(event);
      } catch {}
    }
    return event;
  }

  /** The events kept, oldest first. */
  function recent() {
    return events.slice();
  }

  /**
   * @param {(event: ActivityEvent) => void} listener
   * @returns {() => void} unsubscribes
   */
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function clear() {
    events = [];
  }

  return { record, recent, subscribe, clear };
}

module.exports = { createActivity };
