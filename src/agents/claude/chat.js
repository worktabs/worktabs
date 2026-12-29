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

// Run in the chat's page. Where the extension has nothing stored yet, as in the hidden instance
// that tries it out and on a tab's new port, it shows a page with one "Open Claude Code" button
// until that is clicked. Clicks it, and returns whether it did.
function leaveClaudeStandIn(document) {
  const buttons = document.querySelectorAll('button');
  if (document.getElementById('root') || buttons.length !== 1 || buttons[0].parentElement !== document.body) return false;
  buttons[0].click();
  return true;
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
  leaveStandIn: leaveClaudeStandIn,
  probe: { id: shownClaudeSession },
  // Its input takes the focus a moment after its window does (CHAT_FOCUS_GUARD in chat-frames.js).
  focusGuard: true,
  loaded(frame) {
    frame.executeJavaScript(CLAUDE_SUGGESTIONS).catch(() => {});
  },
};
