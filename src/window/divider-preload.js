// The page of the divider between two tabs (divider.html), which has no script of its own. It runs
// in a sandbox, so it requires nothing but electron.

// Drags the line. The page moves in the window as it starts to cover both tabs, so the mouse is
// followed by its place on the screen. `host`: start() resolves { width, min, max }, or null when
// there is nothing to drag; resize(width) and end(width), null when it was only clicked.
function attachDivider({ window, line, host }) {
  const root = window.document.documentElement;
  // While the line is dragged: { from, width, moved, limits }.
  let drag = null;

  function show(width) {
    line.style.left = `${width}px`;
  }

  function end() {
    if (!drag) return;
    const { moved, width } = drag;
    drag = null;
    root.classList.remove('dragging');
    line.style.left = '';
    host.end(moved ? width : null);
  }

  async function start(event) {
    if (event.button !== 0 || drag) return;
    root.setPointerCapture(event.pointerId);
    const current = drag = { from: event.screenX, width: null, moved: false, limits: null };
    const limits = await host.start().catch(() => null);
    if (drag !== current) return;
    if (!limits) return end();
    Object.assign(current, { limits, width: limits.width });
    show(limits.width);
    root.classList.add('dragging');
  }

  function move(event) {
    if (!drag?.limits) return;
    // Let go where the page could not tell (outside the window, say).
    if (!(event.buttons & 1)) return end();
    const { width: before, min, max } = drag.limits;
    const width = Math.min(Math.max(before + Math.round(event.screenX - drag.from), min), max);
    if (width === drag.width) return;
    Object.assign(drag, { width, moved: true });
    show(width);
    host.resize(width);
  }

  window.addEventListener('pointerdown', start);
  window.addEventListener('pointermove', move);
  // Not `blur`: the app takes the keyboard focus away at once (pair-divider.js).
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) window.addEventListener(name, end);
}

const page = /** @type {any} */ (globalThis);
if (page.document) {
  const { ipcRenderer } = require('electron');
  page.addEventListener('DOMContentLoaded', () => attachDivider({ window: page, line: page.document.getElementById('line'), host: {
    start: () => ipcRenderer.invoke('divider:start'),
    resize: (width) => ipcRenderer.send('divider:resize', width),
    end: (width) => ipcRenderer.send('divider:end', width),
  } }));
}

if (typeof module !== 'undefined') module.exports = { attachDivider };
