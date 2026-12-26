const { AGENT_CHAT_VIEWS, SECONDARY_VIEW_SCRIPT } = require('./secondary-sidebar');

// The webview overlay follows its CSS anchor when the grid cell moves.
const CHAT_LEFT_SCRIPT = `(() => {
  if (window.worktabsChatLeft) return;
  const workbench = document.querySelector('.monaco-workbench');
  const bar = document.querySelector('.monaco-workbench .part.auxiliarybar');
  const editor = document.querySelector('.monaco-workbench .part.editor:not([class*="modal-editor"])');
  if (!workbench || !bar || !editor) return;

  let moved = [];
  let divider;
  let stopDrag;
  const reset = () => {
    stopDrag?.();
    for (const cell of moved) cell.style.translate = '';
    moved = [];
    divider = null;
  };
  const update = () => {
    const chat = bar.parentElement;
    const row = chat?.parentElement;
    const split = row?.parentElement?.parentElement;
    if (!split?.matches('.monaco-split-view2.horizontal') || row.lastElementChild !== chat ||
        !row.contains(editor) || !editor.checkVisibility() || !${JSON.stringify(AGENT_CHAT_VIEWS)}.includes(${SECONDARY_VIEW_SCRIPT})) return reset();
    const sashes = split.querySelector(':scope > .sash-container')?.children;
    if (!sashes || sashes.length !== row.children.length - 1 || !sashes.length) return reset();
    const width = chat.offsetWidth;
    const left = chat.offsetLeft;
    if (!width || !left) return reset();
    const last = sashes[sashes.length - 1];
    if (divider !== last) reset();
    divider = last;
    // The chat cell includes a gutter on either side. Put the sash against the panel itself.
    const edge = bar.getBoundingClientRect().right - chat.getBoundingClientRect().left;
    const shiftDivider = edge - left;
    moved = [...row.children, ...sashes];
    for (const cell of moved) {
      const shift = cell === chat ? -left : cell === divider ? shiftDivider : width;
      cell.style.translate = shift + 'px';
    }
  };
  // Also tells that this has run; a drag of the app's (secondary-sidebar.js) calls it.
  window.worktabsChatLeft = update;
  const sizes = new ResizeObserver(update);
  sizes.observe(workbench);
  sizes.observe(bar);
  sizes.observe(editor);
  const changes = new MutationObserver(update);
  changes.observe(workbench, { attributes: true, attributeFilter: ['class'] });
  changes.observe(bar, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
  update();

  // VS Code still treats the chat divider as the left edge of a right sidebar.
  window.addEventListener('mousedown', (down) => {
    stopDrag?.();
    if (down.button !== 0 || !divider?.contains(down.target)) return;
    const reverse = (event) => {
      if (!event.buttons) return end();
      event.stopImmediatePropagation();
      window.removeEventListener('mousemove', reverse, true);
      window.dispatchEvent(new MouseEvent('mousemove', {
        view: window, bubbles: true, cancelable: true, buttons: event.buttons,
        clientX: 2 * down.clientX - event.clientX, clientY: event.clientY,
        altKey: event.altKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, metaKey: event.metaKey,
      }));
      window.addEventListener('mousemove', reverse, true);
    };
    const end = () => {
      stopDrag = null;
      window.removeEventListener('mousemove', reverse, true);
      window.removeEventListener('mouseup', end, true);
      window.removeEventListener('blur', end);
    };
    window.addEventListener('mousemove', reverse, true);
    stopDrag = end;
    window.addEventListener('mouseup', end, true);
    window.addEventListener('blur', end);
  }, true);
})()`;

module.exports = { CHAT_LEFT_SCRIPT };
