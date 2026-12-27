// Codex's chat panel, as the shared chat modules ask about it (providers.js).
const { codexApprovalScript } = require('../../codex/codex-approval');
const { codexNavigationScript, confirmCodexThread, shownSubagent, visibleCodexThread } = require('../../conversations/conversation-navigation');
const { reactChatStarted } = require('../../conversations/webview-react');
const { t } = require('../../i18n');
const { codexOnboardingScript } = require('../agent-onboarding');
const { AGENTS } = require('../agents');
const { REJECTED, codexTaskScript } = require('./first-task');

// Run in the chat's page: the thread in view, once its permission picker takes input.
function shownCodexThread(document, propsOf, mountedOf) {
  return visibleCodexThread(document, propsOf, mountedOf, true) || null;
}

// What each chat frame gets as it loads: the explanatory slides and the banner are watched, so
// that those seen once stay closed (`guidance`), and an empty composer takes the approval mode of
// the settings.
function frameLoaded(frame, { current, guidance, approvalMode }) {
  for (const kind of ['intro', 'banner']) {
    const script = codexOnboardingScript(kind, guidance.seen(kind));
    frame.executeJavaScript(script).then((completed) => {
      if (completed === true && current()) guidance.remember(kind);
    }).catch(() => {}); // The panel may have closed before the user chose anything.
  }
  frame.executeJavaScript(codexApprovalScript(approvalMode())).catch(() => {});
}

const messages = {
  temporary: () => ({ message: t('The Codex conversation could not be restored.'),
    detail: t('This is a temporary Codex thread without saved history. Return to the panel that created it.') }),
  openFailed: (reason) => ({ message: t('The Codex conversation could not be opened.'),
    detail: reason === 'missing-extension'
      ? t('The Codex extension is not installed in this tab. Import it in Settings, then try again.')
      : t('Worktabs tried to open the Codex chat sidebar. Select the conversation from its history, or update the Codex extension and try again.') }),
  restoreFailed: () => ({ message: t('The Codex conversation could not be restored.'),
    detail: t('The saved thread may have been archived, deleted, or moved to another Codex home. Select an available conversation from the Codex chat history.') }),
};

module.exports = {
  approval: {
    key: 'codexApprovalMode', automatic: 'auto-review',
    question: () => ({
      message: t('How should new Codex conversations handle approvals?'),
      detail: [
        t('Ask for approval lets you decide when Codex needs permission. With Approve for me, a reviewer can allow or deny eligible requests without asking you. The sandbox stays on. This does not grant Full Access.'),
        t('If automatic review is unavailable, Codex keeps its current mode, usually Ask for approval.'),
      ].join('\n\n'),
      buttons: [t('Ask for approval'), t('Approve for me')],
    }),
  },
  extensionId: AGENTS.codex.extension.toLowerCase(),
  view: 'workbench.view.extension.codexSecondaryViewContainer',
  started: reactChatStarted,
  // The hidden instance that tries new versions out lets the chat open itself.
  opensOnStart: { 'chatgpt.openOnStartup': true },
  probe: { id: shownCodexThread, uses: [shownSubagent, visibleCodexThread] },
  loaded: frameLoaded,
  // The helper answers /new-conversation with { opened }, or { opened: false, reason }.
  opened: (answer) => Boolean(answer?.opened),
  firstTask: { script: codexTaskScript, rejected: REJECTED },
  // The helper answers a reveal before the chat switches: `script` waits in the chat's page for
  // the thread, and `wait` until a chat in view shows it.
  confirm: { script: codexNavigationScript, wait: confirmCodexThread },
  messages,
};
