'use strict';

/**
 * @template {unknown[]} Args what `emit` passes on
 * @typedef {{ subscribe: (listener: (...args: Args) => void) => () => void, emit: (...args: Args) => void }} Listeners
 */

/**
 * The listeners of one source. They run in the order they were added, before `emit` returns.
 * One added twice runs once.
 * @template {unknown[]} Args
 * @returns {Listeners<Args>}
 */
function createListeners() {
  /** @type {Set<(...args: Args) => void>} */
  const listeners = new Set();

  /**
   * @param {(...args: Args) => void} listener
   * @returns {() => void} unsubscribes
   */
  function subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  /** @param {Args} args */
  function emit(...args) {
    for (const listener of listeners) {
      // A listener that fails must not stop its source or the other listeners.
      try {
        listener(...args);
      } catch {}
    }
  }

  return { subscribe, emit };
}

module.exports = { createListeners };
