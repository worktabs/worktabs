// The first task of a new worktree, put in Codex's composer by a script in the chat's page.
const { waitInPage, TASK_WAIT } = require('../../conversations/page-wait');
const { webviewReactScript } = require('../../conversations/webview-react');

// The script's answers after which the task is not tried again.
const REJECTED = ['input-rejected', 'input-unconfirmed'];

// Use the editor's native input path only in an empty, local, new-thread composer.
// A retained history panel or a draft the user has started must never be overwritten.
function prefillCodexTask(document, prompt, propsOf) {
  const result = (reason) => ({ filled: false, reason });
  try {
    if (typeof prompt !== 'string' || !prompt) return result('empty-prompt');
    const visible = (selector) => [...document.querySelectorAll(selector)].filter((node) =>
      node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }));
    const pickers = visible('[data-composer-navigation-target="permissions"]');
    const editors = visible('[contenteditable="true"][role="textbox"]');
    if (pickers.length !== 1 || editors.length !== 1) return result('unknown-composer');
    const context = propsOf(pickers[0]).find((props) => props && Object.hasOwn(props, 'conversationId') && Object.hasOwn(props, 'hostId'));
    if (context?.hostId !== 'local' || context.conversationId !== null || pickers[0].disabled) return result('existing-conversation');
    const editor = editors[0];
    if (editor.innerText.trim()) return result('existing-draft');
    editor.focus();
    const selection = document.getSelection();
    if (document.activeElement !== editor || !selection) return result('unfocused-editor');
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    if (!editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode)) return result('unfocused-editor');
    if (!document.execCommand('insertText', false, prompt)) return result('input-rejected');
    return editor.innerText.replace(/\r\n/g, '\n').trimEnd() === prompt.replace(/\r\n/g, '\n').trimEnd()
      ? { filled: true } : result('input-unconfirmed');
  } catch { return result('unavailable'); }
}

// Waits in the chat's page, for up to `wait` milliseconds, until its composer is ready for the
// task and puts the task in (prefillCodexTask), or the input rejects it. Resolves the last result.
function codexTaskScript(prompt, wait = TASK_WAIT) {
  return webviewReactScript(`const propsOf = (node) => { const found = reactAncestors(node); return found.available ? found.props : []; };
    return (${waitInPage})(() => (${prefillCodexTask})(document, ${JSON.stringify(prompt)}, propsOf),
      (result) => Boolean(result?.filled || ${JSON.stringify(REJECTED)}.includes(result?.reason)), ${wait}, window);`);
}

module.exports = { REJECTED, prefillCodexTask, codexTaskScript };
