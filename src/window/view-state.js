// The state the side bar shows (tabs, conversations, usage, updates), and sending it with the
// window's title, which counts the conversations waiting and working. The window and its views
// are injected, so fakes test it.
const { t } = require('../i18n');
const { linkedFolder, pathKey } = require('../sidebar/model');
const { coalesce } = require('../util');
const { AccountUsage } = require('../agents/usage-accounts');

// The window's title for the conversations { waiting, working }.
function windowTitle(counts) {
  const parts = [];
  if (counts.waiting) parts.push(t('Waiting for input {count}', { count: counts.waiting }));
  if (counts.working) parts.push(t('Working {count}', { count: counts.working }));
  // ', ' separates the counts (a middle dot in Japanese).
  return parts.length ? t('Worktabs ({counts})', { counts: parts.join(t(', ')) }) : 'Worktabs';
}

// `lifecycle`: TabLifecycle (its tabs, order, ports and the tab in front). `sessions`:
// ConversationStore. `tabAgent(tab)`: the tab's agent. `update()`: the update's state, and
// `appUpdate()` that of Worktabs itself.
// `removing`, `cloning`: Sets of worktrees being removed and repositories being cloned.
// `repoUsed()`, `repoPrompted()`: tab-store.js's. `harness()`: { open }: the
// repository the Harness view shows (null while closed). `pair()`: the worktree whose row is marked in
// place of the active tab's, or null (tab-pair.js). `installFailures()`: the configured extensions
// that could not be installed, for the side bar's card (failedInstalls in extension-management.js).
// `agents()`: the agents turned on. `accountUsage`: their usage limits (AccountUsage). `shown(tab)`: the IDs of the tab's conversations a chat in view shows
// (SeenConversations). `pulls(tab, urls)`: what its row shows of a conversation's pull requests
// (conversation-pulls.js). `theme()`: the colors of the tab in front. `views()`: { win, sidebar, harnessView },
// once the window is made. `schedule`: when a burst of pushes goes (coalesce in util.js).
function createViewState({ lifecycle, sessions, tabAgent, deliveryState = null, settingsPage = () => null, update, appUpdate = () => ({ status: 'none' }), removing, cloning, repoUsed, repoPrompted, agents,
  harness = () => ({ open: null }), pair = () => null, installFailures = () => [], accountUsage = new AccountUsage(), shown = (_tab) => [],
  pulls = (_tab, _urls) => [], theme, views, schedule = setImmediate }) {
  // The dialog gets just the update state, including on first load. Changing
  // where the cards appear never asks either updater to start work.
  function updates() {
    return { update: update(), appUpdate: appUpdate() };
  }

  function viewState() {
    return {
      tabs: lifecycle.order.map((id) => {
        const tab = lifecycle.tabs.get(id);
        const inView = shown(tab);
        return {
          id,
          name: tab.name,
          branch: tab.branch,
          // A restored WSL group is only a display hint. Settings and worktree operations
          // still use the result of this session's Git lookup on the tab itself.
          repo: orphaned.has(tab) ? null : tab.sidebarRepo ?? tab.repo,
          folder: tab.folder,
          server: tab.server,
          port: lifecycle.ports.port(id) || null,
          error: tab.error,
          agent: sessions.tabState(id),
          provider: tabAgent(tab),
          unread: sessions.hasUnread(id),
          conversations: sessions.displayRows(id).map(({ pullUrls, ...conversation }) => ({
            ...(deliveryState ? { delivery: deliveryState(tab, conversation.id) } : {}),
            ...conversation, shown: inView.includes(conversation.id),
            ...(pullUrls?.length ? { pulls: pulls(tab, pullUrls) } : {}),
          })),
          active: id === lifecycle.activeId,
        };
      }),
      ...(settingsPage() ? { update: { status: 'none' }, appUpdate: { status: 'none' } } : updates()),
      removing: [...removing],
      cloning: [...cloning],
      repoUsed: repoUsed(),
      repoPrompted: repoPrompted(),
      ...accountUsage.view(lifecycle.tabs.get(lifecycle.activeId), agents()),
      theme: theme(),
      harness: harness(),
      pair: pair(),
      installFailures: installFailures(),
      // Conversations, not tabs: each one waiting needs its own answer.
      counts: { waiting: sessions.inState('waiting', lifecycle.order).length, working: sessions.inState('working', lifecycle.order).length },
    };
  }

  let lastCounts;
  let lastSettings;
  let lastUpdates;
  function pushNow() {
    const { win, sidebar, harnessView } = views();
    if (!win || win.isDestroyed()) return;
    const state = viewState();
    if (!sidebar.webContents.isDestroyed()) sidebar.webContents.send('tabs:update', state);
    const page = settingsPage();
    if (page && !page.isDestroyed()) {
      const next = updates();
      if (page !== lastSettings || next.update !== lastUpdates?.update || next.appUpdate !== lastUpdates?.appUpdate) {
        page.send('settings:updates', next);
        lastUpdates = next;
      }
    }
    lastSettings = page;
    const { waiting, working } = state.counts;
    if (waiting !== lastCounts?.waiting || working !== lastCounts?.working) {
      lastCounts = state.counts;
      if (harnessView && !harnessView.webContents.isDestroyed()) harnessView.webContents.send('header:counts', state.counts);
    }
    win.setTitle(windowTitle(state.counts));
  }

  // Changes come in bursts (a turn's protocol items, a repository read), and each push sends every
  // tab and conversation: they go once on the next turn of the event loop.
  const push = coalesce(pushNow, schedule);

  // A fresh Git list can retire a worktree while its editor has unsaved changes.
  // Keep that tab in Other folders. A new tab at the same path gets its own lookup.
  const orphaned = new WeakSet();
  function refreshed(repo, items) {
    const key = pathKey(repo);
    for (const tab of lifecycle.tabs.values()) {
      if (!tab.linkedWorktree || !tab.repo || pathKey(tab.repo) !== key) continue;
      const missing = !linkedFolder(items, tab.root);
      if (missing === orphaned.has(tab)) continue;
      if (missing) orphaned.add(tab);
      else orphaned.delete(tab);
      push();
    }
  }

  return { viewState, updates, push, refreshed };
}

module.exports = { createViewState, windowTitle };
