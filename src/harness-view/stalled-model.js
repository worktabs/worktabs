// What the Dashboard's stalled card shows of the items the main process sends (selectStalled in
// src/repos/stalled.js): the items in a scope, their age, and the chips of what each one still
// holds. Shared by the page and the unit tests: no DOM here.
const stalledModel = (() => {
  const DAY = 24 * 60 * 60 * 1000;

  /**
   * @typedef {{ uncommitted: number, unpushed: number | null, pull: { number: number, state: string } | null }} Holds
   * @typedef {{ kind: 'uncommitted' | 'unpushed' | 'pull' | 'clean', count?: number, number?: number, state?: string }} Chip
   */

  // The items a scope shows. The active tab's worktree is never listed, so "Current worktree"
  // shows none.
  /** @param {any[]} items @param {string} scope */
  function visible(items, scope) {
    if (scope === 'worktree') return [];
    return scope === 'repo' ? items.filter((item) => item.sameRepo) : items;
  }

  /** @param {number} at @param {number} now */
  function ageDays(at, now) {
    return Math.max(0, Math.floor((now - at) / DAY));
  }

  // The chips, in this order: changes not committed, commits not pushed, the branch's pull
  // request. "Nothing left" only when all of them are known to be empty: a repository without a
  // remote, or a worktree that could not be read, says nothing rather than something wrong.
  /** @param {Holds | null} holds @returns {Chip[]} */
  function chips(holds) {
    if (!holds) return [];
    /** @type {Chip[]} */
    const list = [];
    if (holds.uncommitted > 0) list.push({ kind: 'uncommitted', count: holds.uncommitted });
    if (holds.unpushed) list.push({ kind: 'unpushed', count: holds.unpushed });
    if (holds.pull) list.push({ kind: 'pull', number: holds.pull.number, state: holds.pull.state });
    if (!list.length && holds.unpushed === 0) list.push({ kind: 'clean' });
    return list;
  }

  /** @param {Chip} chip @param {(text: string, values?: Record<string, any>) => string} t */
  function chipText(chip, t) {
    if (chip.kind === 'uncommitted') {
      return chip.count === 1 ? t('1 uncommitted file') : t('{count} uncommitted files', { count: chip.count });
    }
    if (chip.kind === 'unpushed') {
      return chip.count === 1 ? t('1 unpushed commit') : t('{count} unpushed commits', { count: chip.count });
    }
    if (chip.kind === 'pull') {
      const number = chip.number;
      if (chip.state === 'draft') return t('PR #{number} draft', { number });
      if (chip.state === 'merged') return t('PR #{number} merged', { number });
      if (chip.state === 'closed') return t('PR #{number} closed', { number });
      return t('PR #{number} open', { number });
    }
    return t('Nothing left behind');
  }

  return { DAY, visible, ageDays, chips, chipText };
})();
if (typeof module === 'object') module.exports = stalledModel;
