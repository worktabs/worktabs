const { AGENTS } = require('../agents');
const { isAntigravityHub } = require('../../tabs/antigravity-hub');
const { waitInPage, TASK_WAIT } = require('../../conversations/page-wait');

// The bridge in the wrapper reveals the nested frame once the hub is ready.
function started(document) {
  return document.getElementById('jetski-frame')?.style.opacity === '1';
}

function shownConversation(document) {
  return document.__worktabsAntigravity?.id ?? null;
}

// Google's addContext can acknowledge the request while onboarding still covers an
// empty composer. Confirm the draft without inserting it twice or submitting it.
function hasDraft(document, prompt) {
  const editors = Array.from(document.querySelectorAll('[data-lexical-editor][contenteditable="true"][role="combobox"]'))
    .filter(editor => editor.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }));
  return editors.length === 1 && editors[0].innerText.replace(/\r\n/g, '\n').trimEnd() === prompt.replace(/\r\n/g, '\n').trimEnd();
}

const firstTask = {
  readOnly: true,
  frame(wrapper) {
    const children = wrapper.frames.filter(isAntigravityHub);
    if (children.length === 1) return children[0];
  },
  rejected: ['input-unconfirmed'],
  script(prompt, wait = TASK_WAIT) {
    return `(${waitInPage})(() => ({ filled: (${hasDraft})(document, ${JSON.stringify(prompt)}), reason: 'input-unconfirmed' }),
      result => result?.filled, ${wait}, window)`;
  },
};

const chat = {
  firstTask,
  extensionId: AGENTS.antigravity.extension.toLowerCase(),
  view: 'workbench.view.extension.antigravity-sidebar',
  started,
  probe: { id: shownConversation },
  openOptions: { timeout: 60000 },
};

module.exports = { chat };
