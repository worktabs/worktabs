// The chat webviews of the agent extensions in a tab's VS Code, found among the frames of its
// page. Takes Electron's frames and web contents as they are, so fakes test it.
const { PROVIDERS } = require('../agents/providers');
const { VISIBLE_CHAT_FRAMES_SCRIPT, shownConversationScript } = require('./seen-conversations');

const WEBVIEW_FRAME = '/contrib/webview/browser/pre/';

// Claude Code's chat moves the focus to its input a moment after its window gets the focus,
// without checking that it still has it. With a chat in the side bar and one on an editor tab,
// a focus that passes from one to the other at once (the page getting the focus back as a click
// lands on the other chat) leaves both waiting, and they take the focus from each other hundreds
// of times a second until the window loses it. So a chat that does not have the
// focus, while another part of the page does, cannot take it by script. Clicks still move the
// focus, and VS Code still gives a chat the focus (it uses window.focus, which is left alone).
// A chat served from a site of its own (tab-preload.js) cannot read the page, so the app tells
// it whether the page has the focus (pageFocusScript).
const CHAT_FOCUS_GUARD = `(() => {
  if (window.__worktabsFocusGuard) return;
  window.__worktabsFocusGuard = true;
  const pageHasFocus = () => {
    try {
      return window.top.document.hasFocus();
    } catch {
      return window.__worktabsPageFocus === true;
    }
  };
  for (const proto of [HTMLElement.prototype, SVGElement.prototype]) {
    const focus = proto.focus;
    proto.focus = function (...args) {
      if (!document.hasFocus() && pageHasFocus()) return;
      return focus.apply(this, args);
    };
  }
})()`;

// Tells a chat whether its tab's page has the focus, for CHAT_FOCUS_GUARD.
function pageFocusScript(focused) {
  return `window.__worktabsPageFocus = ${Boolean(focused)}`;
}

// The page of an extension's webview: the frame (fake.html) that VS Code's webview host frame
// writes the page into. The host frame's URL names the extension.
function isAgentChatFrame(frame, extensionId) {
  const host = frame.parent;
  if (!frame.url.includes(WEBVIEW_FRAME) || !host?.url.includes(WEBVIEW_FRAME)) return false;
  try {
    const params = new URL(host.url).searchParams;
    // Google also opens Settings in an editor. Codex can host a chat in an editor.
    return params.get('extensionId')?.toLowerCase() === extensionId
      && (extensionId !== PROVIDERS.antigravity.chat.extensionId || params.get('purpose') === 'webviewView');
  } catch {
    return false;
  }
}

// The agent whose chat `frame` is, null for any other frame.
function chatAgent(frame) {
  return Object.keys(PROVIDERS).find((agent) => isAgentChatFrame(frame, PROVIDERS[agent].chat.extensionId)) ?? null;
}

// The chats of `agent` in the page, in view or not; none once the page has gone.
function agentChatFrames(contents, agent) {
  try {
    return contents.mainFrame.framesInSubtree.filter((frame) => chatAgent(frame) === agent);
  } catch {
    return [];
  }
}

// The frames of the page whose webview is in view (VISIBLE_CHAT_FRAMES_SCRIPT names their host
// frames). Rejects when the page cannot be asked.
async function visibleFrames(contents) {
  const visible = await contents.executeJavaScript(VISIBLE_CHAT_FRAMES_SCRIPT);
  return contents.mainFrame.framesInSubtree.filter((frame) => visible.includes(frame.parent?.url));
}

// The chats of `agent` in view. Rejects when the page cannot be asked.
async function visibleAgentFrames(contents, agent) {
  return (await visibleFrames(contents)).filter((frame) => chatAgent(frame) === agent);
}

// The conversations the chats in view show, as each chat's page tells (see
// shownConversationScript). A chat that left the view while it was asked does not count, nor one
// whose agent cannot tell (no probe).
async function shownPanels(contents) {
  const frames = await visibleFrames(contents);
  const shown = await Promise.all(frames.map(async (frame) => {
    const agent = chatAgent(frame);
    if (!PROVIDERS[agent]?.chat.probe) return null;
    const conversation = await frame.executeJavaScript(shownConversationScript(agent)).catch(() => null);
    return { frame, conversation };
  }));
  const stillVisible = await contents.executeJavaScript(VISIBLE_CHAT_FRAMES_SCRIPT);
  return shown.filter((view) => view && stillVisible.includes(view.frame.parent?.url));
}

async function shownConversations(contents) {
  return (await shownPanels(contents)).map(view => view.conversation);
}

module.exports = {
  CHAT_FOCUS_GUARD,
  WEBVIEW_FRAME,
  agentChatFrames,
  chatAgent,
  pageFocusScript,
  shownConversations,
  shownPanels,
  visibleAgentFrames,
};
