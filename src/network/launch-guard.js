// @ts-check
'use strict';

// Whether a tab may start when its worktree asks for Strict or Offline (docs/outbound.md#launching-unprotected).
// Where a path its programs use cannot apply that mode, Worktabs asks before it starts them, in
// its own dialog over the window. It never lowers the mode by itself. Monitor and Standard start
// as they are; their gaps show in the Security view's chips.
//
// - The answer covers this worktree and this mode until the app quits. A changed mode, or a path
//   that stops working (interrupted), asks again.
// - Starts of the same worktree that wait at once share one dialog.
// - While no policy applies (the rules file waits for review), the mode is not known and the
//   rules-store dialog asks about the file itself, so nothing is asked here.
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
 *   worktreeOf: (tab: T) => string, nameOf: (tab: T) => string, environmentName: (tab: T) => string,
 *   ready?: (tab: T) => Promise<unknown> | undefined }} options
 * `ready`: what the tab's mode depends on that may still be loading (its repository lookup).
 * `modeOf`: the mode of the tab's scope, or null while no policy applies.
 * `paths`: the ways out the tab's programs use, in its environment.
 * `environmentName`: where its programs run, as the dialog names it (Windows, WSL · Ubuntu).
 */
function createLaunchGuard({ ask, modeOf, paths, worktreeOf, nameOf, environmentName, ready = () => undefined }) {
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
    // A repository's Strict or Offline is known only once its lookup ends: deciding before then
    // would read the app's mode and start the tab unasked. A failed lookup leaves the tab without
    // a repository, as the tab itself then is.
    await Promise.resolve(ready(tab)).catch(() => {});
    const mode = modeOf(tab);
    if (!mode || !ASKS.has(mode)) return true;
    const report = coverageReport(mode, paths(tab));
    const { start, gaps } = launchCheck(report);
    if (start) return true;
    const interrupted = gaps.some((gap) => gap.reason === 'interrupted');
    const key = `${worktreeOf(tab)}\u0000${mode}`;
    if (accepted.has(key) && !interrupted) return true;
    const waiting = asking.get(key);
    if (waiting) return waiting;
    const modeName = mode === 'strict' ? 'Strict' : 'Offline';
    const where = environmentName(tab);
    const missing = report.paths.filter((item) => item.effective === 'unavailable');
    const lines = missing.map((item) => `  • ${item.reason === 'interrupted'
      ? t('{environment}: stopped working', { environment: where })
      : item.reason === 'monitor-only'
        ? t('{environment}: records only ({mode} unavailable)', { environment: where, mode: modeName })
        : t('{environment}: not covered ({mode} unavailable)', { environment: where, mode: modeName })}`);
    const pending = ask({
      type: 'warning',
      message: t('Start {name} without {mode} protection?', { name: nameOf(tab), mode: modeName }),
      detail: [
        interrupted
          ? t('This worktree is set to {mode}, but enforcement for its programs in {environment} stopped working.', { mode: modeName, environment: where })
          : t('This worktree is set to {mode}, but in {environment} Worktabs cannot stop or hold the connections of its programs.', { mode: modeName, environment: where }),
        t('If it starts, the connections of code-server, extensions, agents and terminals are not protected by {mode}. Worktabs’ own pages keep {mode}.', { mode: modeName }),
        '',
        t('Not protected:'),
        ...lines,
        '',
        t('Worktabs never lowers the mode by itself. It remembers this choice for this worktree and {mode} until Worktabs quits.', { mode: modeName }),
      ].join('\n'),
      buttons: [t('Don’t start'), t('Start without protection')],
      defaultId: 0, cancelId: 0,
    }).then(({ response }) => {
      if (response !== 1) return false;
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
  const error = /** @type {Error & { retryable?: boolean }} */ (new Error(t('{name} was not started: its outbound mode cannot be applied to its programs. Select the tab to be asked again.', { name })));
  error.retryable = true;
  return error;
}

module.exports = { createLaunchGuard, notStartedError };
