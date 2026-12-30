// The view of the divider between two tabs, over their border and in front of both. It is made the
// first time two tabs share the window. window-layout.js places it. The views are injected.
const path = require('node:path');
const { keepPage } = require('../util');

// `makeView(preload)`: a new view, above the tabs in the window. `active()`: the active tab.
// `inFront(tab)`: whether it is open and in the window. `ended()`: the drag is over, however it
// ended.
function createPairDivider({ makeView, active, inFront, ended }) {
  let view = null;
  // The tab that last had the keyboard focus.
  let focused = null;

  function show() {
    if (view) return;
    view = makeView(path.join(__dirname, 'divider-preload.js'));
    const contents = view.webContents;
    const load = () => contents.loadFile(path.join(__dirname, 'divider.html'));
    keepPage(contents);
    // A press gives the page the focus, and typing would go nowhere.
    contents.on('focus', () => {
      const tab = focused && inFront(focused) ? focused : active();
      tab?.view.webContents.focus();
    });
    // A page gone or reloaded while it was dragged would stay over the tabs.
    contents.on('did-start-loading', ended);
    contents.on('render-process-gone', () => {
      ended();
      if (!contents.isDestroyed()) load();
    });
    load();
  }

  return { show, view: () => view, focusedOn: (tab) => { focused = tab; } };
}

module.exports = { createPairDivider };
