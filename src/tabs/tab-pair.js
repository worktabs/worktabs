// The two tabs that share the window (#780): the chat of a conversation, in its own tab, beside the
// code of the worktree it works in, in that worktree's tab. The conversation's tab stays the active
// one. The tabs, the header's choice and what the side bar knows are injected.
const { nestConversations, placedIn, linkedFolder, pathKey } = require('../sidebar/model');
const { parseSshPath } = require('../wsl/ssh');

// The folder of the worktree the side bar lists the conversation `id` of `tab` under, or null for
// the tab's own. `rows`: the tab's conversations (ConversationStore.displayRows). `worktrees`: those
// known of each repository, by its lowercase path.
function placeOf(worktrees, tab, rows, id) {
  const repo = tab.sidebarRepo ?? tab.repo;
  if (!repo) return null;
  const folders = worktrees.get(repo.toLowerCase()) || [];
  let parent;
  for (const { conversation, depth } of nestConversations(rows)) {
    // A subagent is where its parent is.
    if (!depth) parent = conversation;
    if (conversation.id === id) return placedIn(folders, { repo, folder: tab.folder }, parent)?.path ?? null;
  }
  return null;
}

/**
 * @param {{ tabs: Map<string, any>, activeId: () => string | null, view: () => string,
 *   idOf: (folder: string) => string, worktrees: () => Map<string, any[]>, present: (folder: string) => boolean,
 *   rows: (tab: any) => any[], shownIds: (tab: any) => string[], open: (folder: string) => void,
 *   start: (tab: any) => void, changed: (tabs: any[]) => void, now?: () => number }} deps
 * `present(folder)`: whether a worktree still listed is still there. `shownIds(tab)`: the listed
 * conversations its chat shows. `open(folder)`: opens and starts a worktree's tab behind the active
 * one. `changed(tabs)`: these tabs have another role than before.
 */
function createTabPair({ tabs, activeId, view, idOf, worktrees, present, rows, shownIds, open, start, changed, now = Date.now }) {
  // Which tab shows the chat and which worktree's tab the code. In Chat it is kept, and the
  // worktree's tab may not be open yet.
  /** @type {{ chatId: string, codeId: string, folder: string } | null} */
  let pair = null;
  // The pair of the conversation being revealed, until its tab has come to the front.
  /** @type {typeof pair} */
  let coming = null;
  // As the tabs were last told.
  /** @type {{ chat: any, code: any } | null} */
  let told = null;

  const kept = () => (pair && pair.chatId === activeId() && tabs.has(pair.chatId) ? pair : null);

  function shown() {
    const current = view() === 'chat' ? null : kept();
    const code = current && tabs.get(current.codeId);
    return code ? { chat: tabs.get(current.chatId), code } : null;
  }

  /** @returns {'chat' | 'code' | null} */
  function roleOf(tab) {
    const both = shown();
    if (both?.chat === tab) return 'chat';
    return both?.code === tab ? 'code' : null;
  }

  function pairOf(tab, id) {
    // SSH tabs show their own code.
    if (!tab || parseSshPath(tab.folder)) return null;
    const folder = placeOf(worktrees(), tab, rows(tab), id);
    return folder && present(folder) ? { chatId: tab.id, codeId: idOf(folder), folder } : null;
  }

  // Has the tabs follow what changed, once the worktree's tab is there to show.
  function update() {
    const current = view() === 'chat' ? null : kept();
    if (current) {
      const code = tabs.get(current.codeId);
      if (!code) open(current.folder);
      else if (code.server === 'sleeping' || code.server === 'stopped') start(code);
    }
    const next = shown();
    if (next?.chat === told?.chat && next?.code === told?.code) return;
    const before = told;
    told = next;
    // Its time in view counts as use, before suspendIdleTabs looks again.
    for (const code of [before?.code, next?.code]) if (code) code.lastUsed = now();
    changed([...new Set([before?.chat, before?.code, next?.chat, next?.code])].filter(Boolean));
  }

  function end() {
    pair = null;
    update();
  }

  return {
    shown,
    roleOf,
    update,
    // Whether the window has the tab's view on it, when no page of the app covers the tabs.
    inFront: (tab) => tab.id === activeId() || roleOf(tab) === 'code',
    // The tab whose code and changes Code and Review show: undefined while a worktree's is not open.
    code: () => tabs.get(kept()?.codeId ?? activeId()),
    // The worktree whose row the side bar marks in place of the active tab's.
    folder: () => kept()?.folder ?? null,
    // The open tab with the changes of a tab's conversation.
    worksIn: (tab, id) => tabs.get(pairOf(tab, id)?.codeId) ?? tab,
    // The conversation is about to be revealed: its tab comes to the front next.
    expect(tabId, id) { coming = pairOf(tabs.get(tabId), id); },
    // A tab has come to the front. Any other way than for a conversation, it shows whole.
    activated(tab) {
      pair = coming?.chatId === tab.id ? coming : null;
      coming = null;
      update();
    },
    // A view was pressed: finds a worktree the agent has made meanwhile. The tabs follow with update().
    press() {
      const tab = tabs.get(activeId());
      const ids = tab ? shownIds(tab) : [];
      if (ids.length === 1) pair = pairOf(tab, ids[0]);
    },
    // A worktree can disappear outside Worktabs while its editor or a pending reveal is still open.
    refreshed(repo, items) {
      const gone = (target) => {
        const chat = target && tabs.get(target.chatId);
        const home = chat?.sidebarRepo ?? chat?.repo;
        return home && pathKey(home) === pathKey(repo) && !linkedFolder(items, target.folder);
      };
      if (gone(coming)) coming = null;
      if (gone(pair)) end();
    },
    // The tab has closed.
    closed(tab) {
      if (pair && (tab.id === pair.chatId || tab.id === pair.codeId)) end();
    },
    // The tab cannot show its chat alone: it shows whole until the next press or click. Returns
    // whether that ended a pair.
    notAlone(tab) {
      if (pair?.chatId !== tab.id) return false;
      end();
      return true;
    },
  };
}

module.exports = { createTabPair };
