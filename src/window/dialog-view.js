// The app's dialogs on the page laid over the whole window (src/dialog/), one at a time, and the
// focus given back when they go. The window, its views and the focused contents are injected, so
// fakes test it.
const path = require('path');
const { DialogQueue, canceled, dialogOptions } = require('./message-box');

// `views()`: { win, sidebar }, once the window is made (win is null once it has
// gone). `focused()`: the web contents with the keyboard focus. `activeTab()`: the tab in front.
// `theme()`: the colors the dialogs take. `refreshSeen()`: a dialog covers the conversations in
// view (seen-conversations.js). `covering()`: the contents of the page shown over the tab in front
// (the Harness view), or null: it takes the focus back in the tab's place.
function createDialogView({ views, createView, layout, focused, activeTab, theme, refreshSeen, covering = () => null }) {
  // Where the focus was when the dialogs came up, to go back to.
  let focusBefore = null;
  /** @type {import('electron').WebContentsView | null} */
  let view = null;
  // Settles once a new page has asked for its first dialog (dialog:ready) or has gone.
  let loading = null;
  const dialogs = new DialogQueue({ show, hide });

  // Asks as dialog.showMessageBox(win, options) does, and resolves the same: { response,
  // checkboxChecked }. Once the window has gone, there is no one to ask: canceled.
  function messageBox(options) {
    const dialog = dialogOptions(options);
    return views().win ? dialogs.open(dialog) : Promise.resolve(canceled(dialog));
  }

  function show(dialog) {
    const { win } = views();
    if (!win || win.isDestroyed()) return dialogs.cancelAll();
    if (view) {
      view.webContents.send('dialog:show', dialog, theme());
    } else {
      focusBefore = focused();
      loading = settled();
      const current = createView();
      view = current;
      const page = current.webContents;
      // Only the current page can cancel the queue. A previous load can reject
      // after the user closes the window and a quit confirmation takes its place.
      const failed = () => { if (current === view) dialogs.cancelAll(); };
      page.once('preload-error', failed);
      page.once('render-process-gone', failed);
      page.once('destroyed', failed);
      win.contentView.addChildView(view);
      layout();
      // The first dialog and current theme arrive in the dialog:ready reply.
      page.loadFile(path.join(__dirname, '../dialog/index.html')).catch(failed);
    }
    view.webContents.focus();
    refreshSeen();
    if (!win.isFocused()) win.flashFrame(true);
  }

  // The focus goes back to the side bar if it had it, else to the tab in front: the one that had
  // it, or another that came to the front meanwhile (a hidden one must not take the focus). A page
  // over the tab takes it in the tab's place.
  function hide() {
    pageReady();
    const { win, sidebar } = views();
    const old = view;
    view = null;
    if (!old) return;
    if (win && !win.isDestroyed()) win.contentView.removeChildView(old);
    const page = old.webContents;
    if (page && !page.isDestroyed()) page.close();
    if (!win || win.isDestroyed()) return;
    const tab = activeTab();
    const over = covering();
    const back = focusBefore === sidebar.webContents || (!tab && !over) ? sidebar.webContents : over || tab.view.webContents;
    focusBefore = null;
    back.focus();
    refreshSeen();
  }

  function settled() {
    /** @type {() => void} */
    let resolve = () => {};
    const promise = new Promise((done) => { resolve = () => done(undefined); });
    return { promise, resolve };
  }

  function pageReady() {
    loading?.resolve();
    loading = null;
  }

  // The reply to dialog:ready: a new page shows the dialog in front and the current theme.
  function ready() {
    pageReady();
    return { dialog: dialogs.current, theme: theme() };
  }

  // Opens a dialog unless one of the same kind is in front or waiting. A second click on the
  // Settings gear before the first dialog appears would otherwise queue a copy behind it.
  // Resolves once the page shows the dialog in front (not when it is answered), so the button
  // that asked can stay pressed until then.
  function openOnce(dialog) {
    if (!dialogs.has((each) => each.kind === dialog.kind)) dialogs.open(dialog);
    return loading ? loading.promise : Promise.resolve();
  }

  // A dialog that opened a tab hands the focus to it as it closes, not back to where it was.
  function forgetFocus() {
    focusBefore = null;
  }

  // The text of the dialog in front, as Ctrl+C copies it; null without one.
  function currentText() {
    const current = dialogs.current;
    return current ? [current.message, current.detail].filter(Boolean).join('\n\n') : null;
  }

  function fromDialog(sender) {
    return Boolean(sender) && sender === view?.webContents;
  }

  // Whether `sender` is the dialog page while it shows the settings dialog.
  function fromSettingsDialog(sender) {
    return fromDialog(sender) && dialogs.current?.kind === 'settings';
  }

  return { view: () => view, fromDialog, dialogs, messageBox, openOnce, ready, forgetFocus, currentText, fromSettingsDialog };
}

module.exports = { createDialogView };
