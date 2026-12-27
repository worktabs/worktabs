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
 *   `core-bypass` is a tab's program that connected around the core, which only saw its socket.
 * - `source`: who opened it, without its launch id, with the program's name where it is known.
 * - `action`: what happened to it. A decision that would have asked the user (`prompt`) is
 *   denied while there is no place to ask, and says so in `prompt: 'unavailable'`.
 * - `handoff`: the connection went to another app: `browser` for a web link, `app` for a link
 *   another app opens by its scheme (mailto:, vscode:, file:). Such a link keeps only its scheme
 *   (`protocol`), with no host or port.
 * - `outcome`: how a connection the core relayed ended, when the path reports it (`core-local`):
 *   the result and its reason code, bytes each way, how long it lasted, and whether it carried
 *   its scope's token. Counts and codes only.
 * - `first`: the first connection a tab made to its host on this computer (new-hosts.js).
 * @typedef {{
 *   seq: number, time: number, path: string,
 *   source: { kind: Source['kind'], repository?: string, worktree?: string, process?: string },
 *   protocol: string, host: string | null, port: number | null,
 *   action: 'allow' | 'deny', reason: Decision['reason'], rule: string | null, mode: Decision['mode'], scope: string | null,
 *   matched: Decision['matched'] | null, via: Decision['via'], unresolved: boolean,
 *   prompt: 'unavailable' | null, handoff: Handoff | null, kind: string | null, outcome: Outcome | null, first: boolean,
 * }} ActivityEvent
 */
/**
 * @typedef {{ result: 'ok' | 'closed' | 'rejected' | 'error', reason: string | null, up: number | null, down: number | null, ms: number,
 *   token: 'valid' | 'missing' | 'wrong', challenged: boolean }} Outcome
 */
/** @typedef {'browser' | 'app'} Handoff */
/**
 * @typedef {{ path: string, source: Source & { process?: string }, destination: Destination | { protocol: string, host: null, port: null },
 *   decision: Decision, action?: 'allow' | 'deny', handoff?: Handoff | null, kind?: string | null, connection?: string | null,
 *   outcome?: Partial<Record<keyof Outcome, unknown>> | null }} ActivityInput
 */

const LIMIT = 1000;
const RESULTS = ['ok', 'closed', 'rejected', 'error'];
const TOKENS = ['valid', 'missing', 'wrong'];

/** @param {unknown} value */
const count = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : 0;

/**
 * The outcome from the fields it keeps, each checked, so a reason code cannot carry anything
 * else along.
 * @param {ActivityInput['outcome']} outcome
 * @returns {Outcome | null}
 */
function cleanOutcome(outcome) {
  if (!outcome || !RESULTS.includes(/** @type {string} */ (outcome.result))) return null;
  return {
    result: /** @type {Outcome['result']} */ (outcome.result),
    reason: typeof outcome.reason === 'string' && /^[a-z_]{1,40}$/.test(outcome.reason) ? outcome.reason : null,
    up: outcome.up === null ? null : count(outcome.up), down: outcome.down === null ? null : count(outcome.down), ms: count(outcome.ms),
    token: TOKENS.includes(/** @type {string} */ (outcome.token)) ? /** @type {Outcome['token']} */ (outcome.token) : 'missing',
    challenged: outcome.challenged === true,
  };
}

/**
 * @param {{ limit?: number, now?: () => number, first?: (event: ActivityEvent, connection: string | null) => boolean }} [options]
 * `first`: whether an event is the first connection to its host. It also gets the connection's key
 * (connections.js), which the event does not keep.
 */
function createActivity({ limit = LIMIT, now = Date.now, first = () => false } = {}) {
  /** @type {ActivityEvent[]} */
  let events = [];
  /** @type {Set<(event: ActivityEvent) => void>} */
  const listeners = new Set();
  let seq = 0;

  /**
   * @param {ActivityInput} input
   * @returns {ActivityEvent}
   */
  function record({ path, source, destination, decision, action, handoff = null, kind = null, connection = null, outcome = null }) {
    const final = action || (decision.action === 'allow' ? 'allow' : 'deny');
    /** @type {ActivityEvent['source']} */
    const who = { kind: source.kind };
    if (source.kind === 'workload') {
      if (source.repository) who.repository = source.repository;
      if (source.worktree) who.worktree = source.worktree;
      if (source.process) who.process = source.process;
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
      outcome: cleanOutcome(outcome), first: false,
    };
    // As with a listener, a failure must not stop the request.
    try {
      // Without its scope's token it may come from any program on this machine, not from the tab.
      if (!event.outcome || event.outcome.token === 'valid') event.first = first(event, connection);
    } catch {}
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
