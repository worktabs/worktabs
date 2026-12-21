// @ts-check
'use strict';

// The approvals the Security view shows (docs/outbound.md#approvals): the core's questions about
// connections it holds, as cards. The core asks only where it can hold a connection (a scope that
// enforces), so a card stands for a connection that sends nothing until it is answered.
//
// - Questions from one launch of a tab to one destination share a card. The badge on the Security
//   button counts cards: the answers needed, not the connections held.
// - An answer applies to every question on the card that still waits. A question that expired,
//   was withdrawn by the core (its launch ended, or the core timed it out) or is past its time
//   when the answer comes gets no answer: it is denied. Only an answer can allow.
// - A card is named by a random id that only Worktabs' own page is given. Nothing a workload sends
//   reaches answer(): the core reads answers only from Worktabs (core-service.js).
// Testable without Electron.

const crypto = require('node:crypto');

/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./destinations').Destination} Destination */
/** @typedef {import('./core-service').Question} Question */
/** @typedef {'allowOnce' | 'deny'} Answer */
/**
 * What the page shows of a card: never the launch it is bound to. `mode` and `scope` say which
 * mode asked and where it is set (`worktree`, `repository` or `app`). `expiresAt` is when the
 * first of its questions runs out.
 * @typedef {{ id: string, protocol: string, host: string, port: number,
 *   source: { kind: Source['kind'], repository: string | null, worktree: string | null, environment: string },
 *   mode: string | null, scope: string | null, attempts: number, since: number, expiresAt: number }} PromptView
 */
/**
 * What the caller knows about a question beyond the core's: where its programs run, and the mode
 * that asked.
 * @typedef {{ environment: string, mode?: string | null, scope?: string | null }} PromptContext
 */
/**
 * @typedef {{ resolve: (answer: Answer) => void, expiresAt: number, timer: any }} Waiter
 */

// The core holds at most 64 connections for an answer at once, 8 per scope: one card each at most.
const MAX_CARDS = 64;

/**
 * @param {{ now?: () => number, schedule?: (fn: () => void, ms: number) => any,
 *   cancel?: (timer: any) => void, id?: () => string, added?: (view: PromptView) => void }} [options]
 * `added`: a new card, for the OS notification.
 */
function createPrompts({ now = Date.now, schedule = setTimeout, cancel = clearTimeout, id = () => crypto.randomUUID(), added = () => {} } = {}) {
  /** @type {Map<string, { view: PromptView, key: string, waiters: Set<Waiter> }>} */
  const cards = new Map();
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

  /** @param {string} cardId */
  function refresh(cardId) {
    const card = cards.get(cardId);
    if (!card) return;
    if (!card.waiters.size) {
      cards.delete(cardId);
    } else {
      card.view = { ...card.view, attempts: card.waiters.size, expiresAt: Math.min(...[...card.waiters].map((waiter) => waiter.expiresAt)) };
    }
  }

  /**
   * @param {string} cardId
   * @param {Waiter} waiter
   * @param {Answer} answer
   */
  function settle(cardId, waiter, answer) {
    const card = cards.get(cardId);
    if (!card || !card.waiters.delete(waiter)) return;
    cancel(waiter.timer);
    waiter.resolve(answer);
    refresh(cardId);
    changed();
  }

  /**
   * Holds the core's question until the user answers, it runs out or the core withdraws it.
   * Resolves the answer for the core: `allowOnce` only when the user gave it in time.
   * @param {Question} question
   * @param {PromptContext} context
   * @returns {Promise<Answer>}
   */
  function ask({ tabId, source, destination, timeoutMs, signal }, context) {
    if (signal.aborted || !(timeoutMs > 0)) return Promise.resolve('deny');
    const key = JSON.stringify([tabId, source.launch || '', destination.protocol, destination.host, destination.port]);
    let entry = [...cards.values()].find((card) => card.key === key);
    const fresh = !entry;
    if (!entry) {
      if (cards.size >= MAX_CARDS) return Promise.resolve('deny');
      const since = now();
      /** @type {PromptView} */
      const view = {
        id: id(), protocol: destination.protocol, host: destination.host, port: destination.port,
        source: { kind: source.kind, repository: source.repository || null, worktree: source.worktree || null, environment: context.environment },
        mode: context.mode || null, scope: context.scope || null, attempts: 0, since, expiresAt: since + timeoutMs,
      };
      entry = { view, key, waiters: new Set() };
      cards.set(view.id, entry);
    }
    const cardId = entry.view.id;
    const card = entry;
    return new Promise((resolve) => {
      /** @type {Waiter} */
      const waiter = { resolve, expiresAt: now() + timeoutMs, timer: null };
      // An unanswered question is denied when its time is up, even if the core's own end of it
      // has not arrived yet: an answer after that grants nothing.
      waiter.timer = schedule(() => settle(cardId, waiter, 'deny'), timeoutMs);
      card.waiters.add(waiter);
      signal.addEventListener('abort', () => settle(cardId, waiter, 'deny'), { once: true });
      refresh(cardId);
      changed();
      if (fresh) added(/** @type {PromptView} */ (get(cardId)));
    });
  }

  /**
   * The user's answer from the Security view, for every question on the card that still waits.
   * Returns how many it answered: 0 when the card is gone or all of it ran out.
   * @param {unknown} cardId
   * @param {unknown} answer
   */
  function answer(cardId, answer) {
    if (typeof cardId !== 'string' || (answer !== 'allowOnce' && answer !== 'deny')) return 0;
    const card = cards.get(cardId);
    if (!card) return 0;
    const at = now();
    let answered = 0;
    for (const waiter of [...card.waiters]) {
      card.waiters.delete(waiter);
      cancel(waiter.timer);
      if (waiter.expiresAt > at) {
        waiter.resolve(answer);
        answered++;
      } else {
        waiter.resolve('deny');
      }
    }
    cards.delete(cardId);
    changed();
    return answered;
  }

  /**
   * A card as the page shows it, or null when it is gone.
   * @param {unknown} cardId
   */
  function get(cardId) {
    const card = typeof cardId === 'string' ? cards.get(cardId) : undefined;
    return card ? { ...card.view, source: { ...card.view.source } } : null;
  }

  /** The cards open now, oldest first. */
  function list() {
    return [...cards.values()].map((card) => ({ ...card.view, source: { ...card.view.source } }));
  }

  /** @param {(list: PromptView[]) => void} listener */
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { ask, answer, get, list, subscribe };
}

module.exports = { MAX_CARDS, createPrompts };
