// Startup of the persistent window and its two local pages. Electron constructors
// are supplied by main so tests can check ordering and page recovery.
const path = require('node:path');
const { t } = require('../i18n');
const { keepPage } = require('../util');
const { attachAppIcons } = require('./app-icons');
const { titleBarOptions, overlayColors } = require('./window-layout');
const { viewPreferences } = require('./web-preferences');

function createWindow({ BaseWindow, WebContentsView, app, nativeTheme, theme, windowLayout, visualizer,
  platform = process.platform, hidden = Boolean(process.env.WORKTABS_HIDDEN) }) {
  const restored = windowLayout.restore();
  // Made hidden and maximized before it shows, so it does not flash at its normal size first.
  const win = new BaseWindow({
    ...restored.bounds,
    ...titleBarOptions(platform, theme.current(), nativeTheme.shouldUseDarkColors),
    title: 'Worktabs',
    backgroundColor: theme.background(),
    show: false,
    // On macOS, a click on the window behind another also clicks what it lands on, as on Windows
    // (where it cannot be turned off): a row of the side bar switches tabs at once. VS Code's own
    // window does the same by default (window.clickThroughInactive).
    acceptFirstMouse: true,
  });
  attachAppIcons({ app, nativeTheme, window: win, platform });
  // Follow the system until a workbench provides colors.
  const refreshAppearance = () => {
    if (theme.current() || win.isDestroyed()) return;
    theme.refreshBackground();
    if (platform !== 'darwin') win.setTitleBarOverlay(overlayColors(null, nativeTheme.shouldUseDarkColors));
  };
  nativeTheme.on('updated', refreshAppearance);
  win.once('closed', () => nativeTheme.removeListener('updated', refreshAppearance));
  if (!hidden) {
    // On Windows, maximize() also shows the window, hence not on a hidden run.
    if (restored.maximized) win.maximize();
    win.show();
  }
  const sidebar = new WebContentsView({ webPreferences: viewPreferences({ preload: path.join(__dirname, '..', 'sidebar', 'preload.js') }) });
  // Transparent: the tab shows through beyond the side bar while its edge is dragged.
  sidebar.setBackgroundColor('#00000000');
  const harnessView = new WebContentsView({ webPreferences: viewPreferences({
    partition: 'worktabs-header', nodeIntegrationInSubFrames: true, preload: path.join(__dirname, '..', 'harness-view', 'preload.js'),
  }) });
  harnessView.setBackgroundColor(theme.background());
  visualizer.attach(harnessView.webContents);
  harnessView.webContents.on('preload-error', () => {
    visualizer.stop(t('Could not apply the viewer restrictions.'));
  });
  win.contentView.addChildView(harnessView);
  win.contentView.addChildView(sidebar);
  return { win, sidebar, harnessView };
}

// main must publish the views before any page event or restored tab uses them.
function loadPages({ win, sidebar, harnessView, windowLayout, visualizer, handleHostKeys, harness, viewState, tabStore }) {
  sidebar.webContents.loadFile(path.join(__dirname, '..', 'sidebar', 'index.html'));
  keepPage(sidebar.webContents);
  sidebar.webContents.on('before-input-event', (event, input) => handleHostKeys(event, input, sidebar.webContents));
  // A page gone or reloaded while its edge was dragged would never end the drag, and the side bar
  // would stay over the tabs.
  const endResize = () => windowLayout.endResize(null);
  sidebar.webContents.on('did-start-loading', endResize);
  sidebar.webContents.on('render-process-gone', endResize);
  const harnessPage = path.join(__dirname, '..', 'harness-view', 'index.html');
  harnessView.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame) visualizer.sync(null, false);
  });
  harnessView.webContents.on('did-finish-load', () => {
    harness.sync(true);
    harnessView.webContents.send('header:counts', viewState().counts);
  });
  harnessView.webContents.loadFile(harnessPage);
  keepPage(harnessView.webContents);
  harnessView.webContents.on('before-input-event', (event, input) => handleHostKeys(event, input, harnessView.webContents));
  harnessView.webContents.on('render-process-gone', () => {
    if (!win.isDestroyed()) harnessView.webContents.loadFile(harnessPage);
  });
  harness.showEmpty('Worktabs', t('Getting ready…'));
  // Load the saved session before any sidebar action can save a new tab over it.
  tabStore.restore();
}

function followWindow(win, windowLayout, closeGuard) {
  const unfollow = windowLayout.follow();
  // Saved a moment after moving or resizing stops, and again on close.
  let saveTimer = null;
  const saveSoon = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(windowLayout.save, 500);
  };
  win.on('resize', saveSoon);
  win.on('move', saveSoon);
  win.on('maximize', saveSoon);
  win.on('unmaximize', saveSoon);
  win.on('close', (event) => {
    clearTimeout(saveTimer);
    // Ask before saving: an error in the save would skip the question about unsaved work.
    closeGuard.onClose(event);
    windowLayout.save();
  });
  win.on('closed', unfollow);
}

module.exports = { createWindow, loadPages, followWindow };
