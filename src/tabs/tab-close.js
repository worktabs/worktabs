// Which tabs a close of several takes, and which tab comes to the front after it, apart from
// Electron so they can be tested (TabLifecycle.closeNow). The × of a tab closes one; the button
// on a repository's row in the side bar closes all of its tabs at once.

const { t } = require('../i18n');

// The tabs among `ids` that are open, once each, in `order` (the open tabs, in the order they
// opened). Ids of tabs closed meanwhile drop out.
function openAmong(order, ids) {
  const wanted = new Set(ids);
  return order.filter((id) => wanted.has(id));
}

// The tab to bring to the front once the tabs `closing` have closed, chosen before any of them
// closes: the one in front (`activeId`, null for none) if it stays; else the first after it in
// `order` that stays, else the last before it, as the × of the tab in front picks; null when
// none stays. Bringing one of `closing` to the front on the way would start its code-server, only
// to stop it again.
function nextActive(order, activeId, closing) {
  const closed = new Set(closing);
  if (!closed.has(activeId)) return activeId;
  const index = order.indexOf(activeId);
  const stays = (id) => !closed.has(id);
  const after = order.slice(index + 1).find(stays);
  if (after !== undefined) return after;
  const before = order.slice(0, Math.max(index, 0)).reverse().find(stays);
  return before === undefined ? null : before;
}

/**
 * What the user is told when closing several tabs ended early: which editor may still run, and what
 * happened to the other tabs.
 * @param {{ failed: { name: string }, error: Error | null, closed: { name: string }[],
 *   restarted: { name: string }[], untouched: { name: string }[] }} report
 */
function groupStopMessage({ failed, error, closed, restarted, untouched }) {
  const names = (tabs) => tabs.map((tab) => tab.name).join(', ');
  return {
    message: t('Could not confirm that the SSH editor of {name} stopped.', { name: failed.name }),
    detail: [
      error ? error.message : t('Its tab restarted or was opened again during the stop.'),
      '',
      closed.length ? t('Closed: {names}', { names: names(closed) }) : t('No tab was closed.'),
      restarted.length && t('Restarted after the stop and still open: {names}', { names: names(restarted) }),
      untouched.length && t('Not attempted and still open: {names}', { names: names(untouched) }),
      '',
      t('To try again, close the remaining tabs.'),
    ].filter((line) => typeof line === 'string').join('\n'),
  };
}

module.exports = { groupStopMessage, nextActive, openAmong };
