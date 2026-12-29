// Claude Code's chat panel, as the shared chat modules ask about it (providers.js).
const { CLAUDE_SUGGESTIONS } = require('./suggestions');
const { reactChatStarted } = require('../../conversations/webview-react');
const { t } = require('../../i18n');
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
  approval: {
    key: 'permissionMode', automatic: 'auto',
    question: () => ({
      message: t('How should new Claude Code conversations handle permissions?'),
      detail: t('Manual asks you before edits or commands that need permission. In Auto, Claude Code can allow or block actions without asking you.'),
      buttons: [t('Manual'), t('Auto')],
    }),
  },
  extensionId: AGENTS.claude.extension.toLowerCase(),
  view: 'workbench.view.extension.claude-sidebar-secondary',
  started: reactChatStarted,
  probe: { id: shownClaudeSession },
  // Its input takes the focus a moment after its window does (CHAT_FOCUS_GUARD in chat-frames.js).
  focusGuard: true,
  loaded(frame) {
    frame.executeJavaScript(CLAUDE_SUGGESTIONS).catch(() => {});
  },
};
