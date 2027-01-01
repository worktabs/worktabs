// A tab's view, the page its VS Code runs in: what it does with new windows and with leaving, and
// the scripts each agent chat frame gets as it loads. The view and the frames are injected, so
// fakes test it.
const { t } = require('../i18n');
const { unproxiedUrl } = require('../code-server/code-server-launch');
const { sleep: wait } = require('../util');
const { providerOf } = require('../agents/providers');
const { CHAT_FOCUS_GUARD, chatAgent, pageFocusScript } = require('../conversations/chat-frames');
const { CHAT_FILE_LINKS, followPageLinks } = require('../conversations/chat-file-links');
const { isAntigravityHub } = require('./antigravity-hub');
const { CHAT_IME_RESYNC } = require('../conversations/chat-ime');
const { CHAT_LEFT_SCRIPT } = require('../conversations/chat-left');

// The keys that may switch the conversation in view: Enter (sending a prompt, picking from a
// list), Escape, and shortcuts. Typing a prompt does not.
function switchingKey(input) {
  return input.type === 'keyDown' && (['Enter', 'Escape'].includes(input.key) || input.control || input.alt || input.meta);
}

// `makeView(tab)`: a new WebContentsView. `frameOf(processId, routingId)`: webFrameMain.fromId.
// `folderFromUrl(url, tab)`: the folder a code-server address opens, or null. `hostKeys(event, input,
// contents)`: the keys the app keeps (host-keys.js). `current(tab)`: whether the tab is still
// open (TabLifecycle). `approvalMode()`: the Codex approval mode in the settings. `chatLoaded(tab,
// agent)`: an agent chat's frame has loaded (chat-startup.js watches it start). `pageGone(tab)`:
// its page was replaced (`{ replaced: true }`) or its process ended. `vsCodeLoaded(tab)`: the page
// of its running VS Code has loaded. `input(tab)`: a click or a key that may switch the
// conversation in view (SeenConversations reads it again). `openFile(file, tab)`: opens an HTML
// page clicked in a chat in its default app, and resolves whether it did.
function createTabViews({ makeView, frameOf, folderFromUrl, openTab, openExternal, hostKeys, current, approvalMode, changed, chatLoaded, guidance,
  openFile, report = (_tab, _agent, _input) => {}, applyButtons = (_tab) => {}, vsCodeLoaded = (_tab) => {}, input = (_tab) => {}, pageGone = (_tab, _how = {}) => {} }) {
  return function createTabView(tab) {
    const view = makeView(tab);
    const contents = view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      // "Open in new window" requests from VS Code (the Claude extension's Create Worktree
      // opens the new worktree this way, and so does `code <folder>` in its terminal) become
      // tabs; other links open in the browser, a link to localhost as it read rather than through
      // code-server's proxy (unproxiedUrl).
      const folder = folderFromUrl(url, tab);
      if (folder) openTab(folder);
      else if (/^https?:/i.test(url)) openExternal(unproxiedUrl(url, contents.getURL()) || url, tab);
      return { action: 'deny' };
    });
    // VS Code asks for close confirmation through beforeunload; the tab bar decides instead.
    contents.on('will-prevent-unload', (event) => event.preventDefault());
    contents.on('did-finish-load', () => {
      if (!current(tab)) return;
      applyButtons(tab);
      // Not a placeholder.
      if (tab.server === 'running' && contents.getURL().startsWith('http://127.0.0.1:')) vsCodeLoaded(tab);
    });
    // The page keeps no history to go back to. Before VS Code, the tab showed its placeholders,
    // and a mouse's back button takes the page back (Electron 45 does it in the page, without an
    // app-command): the tab would show "Starting code-server…" while it runs, and selecting it
    // would not start it again.
    contents.on('did-navigate', () => {
      contents.navigationHistory.clear();
      pageGone(tab, { replaced: true });
    });
    contents.on('before-input-event', (event, key) => {
      hostKeys(event, key, contents);
      if (switchingKey(key)) input(tab);
    });
    // Clicks in the chats come here too: they run in frames of their own, which 'input-event' does
    // not see, but Electron reports each mouse event of the page's frames on its web contents.
    contents.on('before-mouse-event', (_event, mouse) => {
      if (mouse.type === 'mouseUp') input(tab);
    });
    // The chats with the focus guard, on sites of their own, are told whether the page has the
    // focus.
    const tellGuardedChats = () => {
      try {
        const script = pageFocusScript(contents.isFocused());
        for (const frame of contents.mainFrame.framesInSubtree) {
          if (providerOf(chatAgent(frame))?.chat.focusGuard) frame.executeJavaScript(script).catch(() => {});
        }
      } catch { /* The page has gone. */ }
    };
    contents.on('focus', tellGuardedChats);
    contents.on('blur', tellGuardedChats);
    function installChatScripts(frame) {
      // Remove with chat-ime.js once Electron has both Chromium fixes (#90, #485).
      frame.executeJavaScript(CHAT_IME_RESYNC).catch(() => {});
      frame.executeJavaScript(CHAT_FILE_LINKS)
        .then(() => followPageLinks(frame, { contents, tabFolder: tab.folder, openFile: (file) => openFile(file, tab) })).catch(() => {});
    }
    // Each chat gets its scripts when its frame loads (VS Code replaces the frame when the chat's
    // page changes): those its agent's module asks for, then those every chat gets.
    contents.on('did-frame-finish-load', (_event, isMainFrame, processId, routingId) => {
      if (isMainFrame) return;
      const frame = frameOf(processId, routingId);
      if (frame && isAntigravityHub(frame)) return installChatScripts(frame);
      const agent = frame && chatAgent(frame);
      if (!agent) return;
      const { chat } = providerOf(agent);
      if (chat.focusGuard) {
        frame.executeJavaScript(pageFocusScript(contents.isFocused())).catch(() => {});
        frame.executeJavaScript(CHAT_FOCUS_GUARD).catch(() => {});
      }
      // `current`: whether the tab is open and the frame still that agent's chat.
      const active = () => current(tab) && chatAgent(frame) === agent;
      chat.loaded?.(frame, {
        current: active, folder: tab.folder, guidance, approvalMode,
        report: input => { if (active()) report(tab, agent, input); },
      });
      contents.executeJavaScript(CHAT_LEFT_SCRIPT).catch(() => {});
      installChatScripts(frame);
      chatLoaded(tab, agent);
      input(tab);
    });
    contents.on('render-process-gone', (_event, details) => {
      if (!current(tab)) return;
      pageGone(tab);
      tab.error = t('The page process ended ({reason}). Reload it from the right-click menu.', { reason: details.reason });
      changed();
    });
    return view;
  };
}

// Closes a tab's page a moment after it has left the window. VS Code web saves its state (the side
// bar and panel layout, the open editors) to IndexedDB every 5 seconds and when its page loses
// the focus, not as the page goes away: with code-server 4.143.1, what it starts saving on
// beforeunload is never written. A page that leaves the window, or whose window closes, loses the
// focus, and stays for `settle` so that the save that starts can finish. Resolves once closed.
async function closeTabPage(contents, { settle = 500, sleep = wait } = {}) {
  if (contents.isDestroyed()) return;
  await sleep(settle);
  if (!contents.isDestroyed()) contents.close();
}

module.exports = { closeTabPage, createTabViews, switchingKey };
