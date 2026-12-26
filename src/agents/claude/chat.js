// Claude Code's chat panel, as the shared chat modules ask about it (providers.js).
const { reactChatStarted } = require('../../conversations/webview-react');
const { AGENTS } = require('../agents');

// Run in the chat's page: the session of the one message input in view, once it has loaded.
function shownClaudeSession(document, propsOf) {
  const inputs = [...document.querySelectorAll('[aria-label="Message input"]')].filter((element) =>
    element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }));
  if (inputs.length !== 1) return null;
  const props = propsOf(inputs[0]);
  const session = props.find((value) => value?.session)?.session;
  return session?.isLoading?.value === false && session?.loadFailed?.value === false && typeof session.sessionId?.value === 'string'
    ? session.sessionId.value : null;
}

module.exports = {
  extensionId: AGENTS.claude.extension.toLowerCase(),
  view: 'workbench.view.extension.claude-sidebar-secondary',
  started: reactChatStarted,
  probe: { id: shownClaudeSession },
  // Its input takes the focus a moment after its window does (CHAT_FOCUS_GUARD in chat-frames.js).
  focusGuard: true,
};
