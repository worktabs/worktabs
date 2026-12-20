// Whether a tab may start when its worktree asks for Strict or Offline (docs/outbound.md#coverage).
// Where a path its programs use cannot apply that mode, Worktabs asks before it starts them
// unprotected, in a dialog of its own: it never lowers the mode without saying so. Standard and
// Monitor start as they are; their gaps are shown in the Security view's coverage strip.
//
// - The answer covers this worktree and this mode until the app quits. A changed mode, or a
//   path that stops working (interrupted), asks again.
// - Starts of the same worktree that wait at once share one dialog.
// Testable without Electron: the dialog is passed in.
const { t } = require('../i18n');
const { coverageReport, launchCheck } = require('./coverage');

/** @typedef {import('./coverage').Capability} Capability */
/** @typedef {import('./policy').Mode} Mode */
/**
 * @typedef {(options: { type?: string, message: string, detail?: string, buttons: string[], defaultId?: number, cancelId?: number })
 *   => Promise<{ response: number }>} Ask
 */

const ASKS = new Set(['strict', 'offline']);

/**
 * @template T
 * @param {{ ask: Ask, modeOf: (tab: T) => Mode | null, paths: (tab: T) => Capability[],
 *   worktreeOf: (tab: T) => string, nameOf: (tab: T) => string, ready?: (tab: T) => Promise<unknown> | undefined }} options
 * `ready`: what the tab's mode depends on that may still be loading (its repository lookup).
 * `modeOf`: the mode of the tab's scope, or null while no policy applies: the rules file waits
 * for review or cannot be used. Worktabs' pages then allow only local services, but the mode the
 * tab's programs should have is not known, so that asks too, as the strictest mode would.
 * `paths`: the ways out the tab's programs use, in its environment.
 */
function createLaunchGuard({ ask, modeOf, paths, worktreeOf, nameOf, ready = () => undefined }) {
  /** @type {Set<string>} worktree and mode the user started unprotected */
  const accepted = new Set();
  /** @type {Map<string, Promise<boolean>>} */
  const asking = new Map();

  /**
   * Resolves whether the tab may start.
   * @param {T} tab
   * @returns {Promise<boolean>}
   */
  async function check(tab) {
    // A repository's Strict or Offline override is known only once its lookup ends: deciding
    // before then would read the app's mode and start the tab unasked. A failed lookup leaves
    // the tab without a repository, as the tab itself then is.
    await Promise.resolve(ready(tab)).catch(() => {});
    const applied = modeOf(tab);
    if (applied && !ASKS.has(applied)) return true;
    // No policy applies yet: decided as Strict, the strictest mode that can start programs.
    const mode = applied || 'strict';
    const report = coverageReport(mode, paths(tab));
    const { start, gaps } = launchCheck(report);
    if (start) return true;
    const interrupted = gaps.some(gap => gap.reason === 'interrupted');
    const key = `${worktreeOf(tab)}\u0000${applied || 'review'}`;
    if (accepted.has(key) && !interrupted) return true;
    const waiting = asking.get(key);
    if (waiting) return waiting;
    const name = nameOf(tab);
    const modeName = mode === 'strict' ? t('Strict') : t('Offline');
    const pending = ask(applied ? {
      type: 'warning',
      message: t('Start {name} without {mode} protection?', { name, mode: modeName }),
      detail: `${interrupted
        ? t('Enforcement for the programs of this worktree stopped working.')
        : t('Worktabs cannot apply {mode} to the programs this worktree runs yet: code-server, extensions, agents and terminals.', { mode: modeName })} ${
        t('If it starts, their connections are neither blocked nor recorded. Worktabs’ own pages keep {mode}.', { mode: modeName })}`,
      buttons: [t('Start without protection'), t('Don’t start')],
      defaultId: 1, cancelId: 1,
    } : {
      type: 'warning',
      message: t('Start {name} before the outbound rules are reviewed?', { name }),
      detail: t('The outbound rules file waits for your review or cannot be used, so the mode for this worktree is not known. If it starts, the connections of its programs are neither blocked nor recorded. Worktabs’ own pages allow only local services until the rules apply.'),
      buttons: [t('Start without protection'), t('Don’t start')],
      defaultId: 1, cancelId: 1,
    }).then(({ response }) => {
      if (response !== 0) return false;
      accepted.add(key);
      return true;
    }, () => false).finally(() => asking.delete(key));
    asking.set(key, pending);
    return pending;
  }

  return { check };
}

/**
 * The error a tab that was not started shows. `retryable` leaves it stopped, so selecting it asks
 * again (tab-lifecycle.js).
 * @param {string} name
 */
function notStartedError(name) {
  const error = /** @type {Error & { retryable?: boolean }} */ (new Error(t('{name} was not started: its mode cannot be applied to its programs yet.', { name })));
  error.retryable = true;
  return error;
}

module.exports = { createLaunchGuard, notStartedError };
