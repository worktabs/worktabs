// What the page of Codex's chat shows: the thread in view, and the wait for one asked for.
const { webviewReactScript } = require('./webview-react');
const { waitInPage } = require('./page-wait');

// The subagent that Codex's subagents panel shows beside its parent's thread, whose composer stays
// in view. Null unless one visible panel has one selected.
function shownSubagent(element, mountedOf) {
  const panels = mountedOf(element, (props) => Object.hasOwn(props, 'parentConversationId') && Object.hasOwn(props, 'requestedConversationId'))
    .filter((panel) => panel.visible && typeof panel.props.requestedConversationId === 'string' && panel.props.requestedConversationId);
  return panels.length === 1 ? panels[0].props.requestedConversationId : null;
}

// A pending question hides the permission picker or replaces it altogether. The visible
// transcript still has the mounted local thread context. Navigation can also confirm a busy
// thread whose picker is disabled, while automatic unread checks wait for it to be enabled.
function visibleCodexThread(document, propsOf, mountedOf = () => [], requireEnabledPicker = false) {
  try {
    const visible = (node) => node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
    const all = [...document.querySelectorAll('[data-composer-navigation-target="permissions"]')];
    const pickers = all.filter(visible);
    const nodes = pickers.length ? pickers : [...document.querySelectorAll('[data-thread-find-target="conversation"]')].filter(visible);
    const anchor = nodes[0] || all[0];
    const subagent = anchor && shownSubagent(anchor, mountedOf);
    if (subagent) return subagent;
    if (nodes.length !== 1) return null;
    const props = propsOf(nodes[0]);
    if (pickers.length && requireEnabledPicker) {
      const picker = props.find((value) => value?.triggerButton);
      if (!picker || picker.disabled === true || nodes[0].disabled === true) return null;
    }
    const context = props.find((value) => value && Object.hasOwn(value, 'conversationId') && Object.hasOwn(value, 'hostId'));
    return context?.hostId === 'local' && typeof context.conversationId === 'string' ? context.conversationId : null;
  } catch { return null; }
}

// How long a check waits in the chat's page for the thread, before the app asks again.
const PAGE_WAIT = 5000;

// Waits in the chat's page, for up to `wait` milliseconds, until it shows `threadId`. Resolves
// the thread it shows then (visibleCodexThread).
function codexNavigationScript(threadId, wait = PAGE_WAIT) {
  return webviewReactScript(`const propsOf = (node) => { const found = reactAncestors(node); return found.available ? found.props : []; };
    const shownSubagent = ${shownSubagent};
    return (${waitInPage})(() => (${visibleCodexThread})(document, propsOf, reactMountedProps), (shown) => shown === ${JSON.stringify(threadId)}, ${wait}, window);`);
}

// Fresh official webviews can take several seconds to load after the helper's URI ack. `read()`:
// for each page of the Codex extension in view, the thread it shows or a promise of it, waiting in
// the page for `threadId` a while. One page that shows it is enough, without waiting for the
// others: Codex Diff, Codex Plan and Codex Settings are pages of the extension too, on editor
// tabs, and never show a thread. A read is given up after `readTimeout` and made again: one sent as
// VS Code writes the chat's page into its frame may never be answered, though the page goes on.
async function confirmCodexThread({ threadId, current, read, pause, timeout = 15000, readTimeout = PAGE_WAIT + 2000,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let stopped = false, timer;
  // Rejects when no page shows the thread.
  const inView = async () => Promise.any((await read()).map(async (page) => {
    if (await page !== threadId) throw Error('The page does not show the thread.');
    return true;
  }));
  const readOnce = () => {
    let readTimer;
    return Promise.race([inView(), new Promise((resolve) => { readTimer = setTimeout(resolve, readTimeout, false); })])
      .finally(() => clearTimeout(readTimer));
  };
  const wait = async () => {
    while (!stopped && current()) {
      let shown;
      try { shown = await readOnce(); } catch { shown = false; }
      if (stopped || !current()) return false;
      if (shown) return true;
      await pause();
    }
    return false;
  };
  try {
    return await Promise.race([wait(), new Promise((resolve) => { timer = setTimer(resolve, timeout, false); })]);
  } finally { stopped = true; clearTimer(timer); }
}

module.exports = { shownSubagent, visibleCodexThread, codexNavigationScript, confirmCodexThread };
