// Connections held while the user decides in the Security view (docs/outbound.md#approvals).
// Only a path that can hold a connection asks (coverage `enforce`); elsewhere a decision that
// would ask is recorded as a rule violation instead.
//
// - Repeated attempts at the same destination from the same scope and launch wait on one prompt.
// - A prompt ends with the user's answer, when it expires, when the user dismisses it, or when
//   its launch ends. Only an answer can allow: every other end denies.
// - An answer names a prompt by its id, which only Worktabs' own UI is given. Nothing a
//   workload sends reaches respond().
// Testable without Electron.
const crypto = require('node:crypto');
const { Approvals } = require('./policy');

/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./destinations').Destination} Destination */
/** @typedef {'allow-once' | 'allow-rule' | 'deny'} Answer */
/**
 * How a prompt ended. `allow-rule` means a rule was saved for it; the caller decides again.
 * @typedef {{ answer: Answer, by: 'user' | 'expired' | 'dismissed' | 'ended' }} Result
 */
/**
 * What the view shows of a prompt: never the launch it is bound to.
 * @typedef {{ id: string, path: string, protocol: string, host: string, port: number,
 *   source: { kind: Source['kind'], repository: string | null, worktree: string | null },
 *   reason: string, attempts: number, since: number, expiresAt: number }} PromptView
 */

const TIMEOUT = 2 * 60 * 1000;
// Prompts open at once. More are denied at once, so a flood of new destinations cannot hold
// an unbounded number of requests.
const MAX_OPEN = 50;
// Requests held on one prompt, at most: a page that repeats a blocked request must not hold an
// unbounded number of them. Further attempts are denied at once while the prompt stays open.
const MAX_WAITERS = 20;

/**
 * @param {{ timeout?: number, now?: () => number, schedule?: (fn: () => void, ms: number) => any,
 *   cancel?: (timer: any) => void, id?: () => string }} [options]
 */
function createPrompts({ timeout = TIMEOUT, now = Date.now, schedule = setTimeout, cancel = clearTimeout, id = () => crypto.randomUUID() } = {}) {
  /**
   * @type {Map<string, { view: PromptView, key: string, launch: string | undefined, timer: any,
   *   waiters: ((result: Result) => void)[] }>}
   */
  const open = new Map();
  /** @type {Set<(list: PromptView[]) => void>} */
  const listeners = new Set();

  const changed = () => {
    const current = list();
    for (const listener of listeners) {
      try {
        listener(current);
      } catch {}
    }
  };

  /**
   * @param {string} promptId
   * @param {Result} result
   */
  function end(promptId, result) {
    const entry = open.get(promptId);
    if (!entry) return false;
    open.delete(promptId);
    cancel(entry.timer);
    for (const resolve of entry.waiters) resolve(result);
    changed();
    return true;
  }

  /**
   * Holds a connection until the user decides. Resolves with how the prompt ended.
   * @param {{ path: string, source: Source, destination: Destination, reason: string }} request
   * @returns {Promise<Result>}
   */
  function ask({ path, source, destination, reason }) {
    const key = JSON.stringify([path, Approvals.key(source, destination)]);
    for (const entry of open.values()) {
      if (entry.key !== key) continue;
      if (entry.waiters.length >= MAX_WAITERS) return Promise.resolve({ answer: 'deny', by: 'dismissed' });
      entry.view.attempts++;
      changed();
      return new Promise(resolve => entry.waiters.push(resolve));
    }
    if (open.size >= MAX_OPEN) return Promise.resolve({ answer: 'deny', by: 'dismissed' });
    const promptId = id();
    const since = now();
    /** @type {PromptView} */
    const view = {
      id: promptId, path, protocol: destination.protocol, host: destination.host, port: destination.port,
      source: { kind: source.kind, repository: source.repository || null, worktree: source.worktree || null },
      reason, attempts: 1, since, expiresAt: since + timeout,
    };
    return new Promise(resolve => {
      open.set(promptId, { view, key, launch: source.launch, waiters: [resolve], timer: schedule(() => end(promptId, { answer: 'deny', by: 'expired' }), timeout) });
      changed();
    });
  }

  /**
   * The user's answer from the Security view. An unknown or ended prompt is not answered: an
   * expired prompt grants nothing, even if the answer arrives a moment later.
   * @param {unknown} promptId
   * @param {unknown} answer
   */
  function respond(promptId, answer) {
    if (typeof promptId !== 'string' || !['allow-once', 'allow-rule', 'deny'].includes(/** @type {string} */ (answer))) return false;
    const entry = open.get(promptId);
    if (!entry || entry.view.expiresAt <= now()) return false;
    if (answer === 'allow-once' && entry.waiters.length > 1) {
      // Allow once is for one request: the oldest goes ahead, and the ones that came while the
      // prompt was open keep waiting for an answer of their own, with a fresh timer. Only a
      // saved rule (or a denial) settles them all at once.
      const first = /** @type {(result: Result) => void} */ (entry.waiters.shift());
      cancel(entry.timer);
      const since = now();
      entry.view = { ...entry.view, attempts: entry.waiters.length, since, expiresAt: since + timeout };
      entry.timer = schedule(() => end(promptId, { answer: 'deny', by: 'expired' }), timeout);
      first({ answer: 'allow-once', by: 'user' });
      changed();
      return true;
    }
    return end(promptId, { answer: /** @type {Answer} */ (answer), by: 'user' });
  }

  /** @param {unknown} promptId */
  function dismiss(promptId) {
    return typeof promptId === 'string' && end(promptId, { answer: 'deny', by: 'dismissed' });
  }

  /**
   * A launch ended (its tab closed or restarted): its prompts deny, so an answer cannot reach
   * whatever starts next.
   * @param {string} launch
   */
  function endLaunch(launch) {
    for (const [promptId, entry] of [...open]) if (entry.launch === launch) end(promptId, { answer: 'deny', by: 'ended' });
  }

  /** The prompts open now, oldest first. */
  function list() {
    return [...open.values()].map(entry => ({ ...entry.view, source: { ...entry.view.source } }));
  }

  /** @param {(list: PromptView[]) => void} listener */
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { ask, respond, dismiss, endLaunch, list, subscribe };
}

module.exports = { MAX_OPEN, MAX_WAITERS, TIMEOUT, createPrompts };
