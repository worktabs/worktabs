const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { titleBarOptions, overlayColors, DEFAULT_WINDOW_SIZE, DISPLAY_SETTLE_DELAYS, createWindowLayout, restoredWindowState } = require('../src/window/window-layout');

const display = (x, y, width, height) => ({ workArea: { x, y, width, height } });
const screenOf = (displays) => ({
  getPrimaryDisplay: () => displays[0],
  // The display a rectangle overlaps most; enough for these tests: the one its corner is on.
  getDisplayMatching: (rect) => displays.find((d) => rect.x >= d.workArea.x && rect.x < d.workArea.x + d.workArea.width) || displays[0],
});

test('a saved window comes back where it was, on a display that still shows it', () => {
  const screen = screenOf([display(0, 0, 1920, 1040), display(1920, 0, 1280, 1000)]);
  const saved = { x: 2000, y: 10, width: 1000, height: 800, maximized: true, sidebarWidth: 300 };
  assert.deepEqual(restoredWindowState(saved, screen), { bounds: { x: 2000, y: 10, width: 1000, height: 800 }, maximized: true, sidebarWidth: 300 });
  // The second display is gone: centered on the primary, within its size.
  const one = screenOf([display(0, 0, 1280, 700)]);
  assert.deepEqual(restoredWindowState({ ...saved, x: 5000 }, one), { bounds: { width: 1000, height: 700 }, maximized: true, sidebarWidth: 300 });
  // The first start, or a file that makes no sense.
  assert.deepEqual(restoredWindowState(null, screen), { bounds: DEFAULT_WINDOW_SIZE, maximized: false, sidebarWidth: null });
  assert.deepEqual(restoredWindowState({ x: 'a', maximized: true }, screen).maximized, false);
});

function setup(t, { width = 1200, header } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'window.json');
  const bounds = {};
  const widths = [];
  const view = (name, visible = true) => ({
    webContents: { send: (...args) => widths.push(args) },
    setBounds: (b) => { bounds[name] = b; }, getVisible: () => visible, setVisible: (on) => { visible = on; },
  });
  const win = {
    isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false,
    getContentBounds: () => ({ width, height: 800 }), getNormalBounds: () => ({ x: 1, y: 2, width, height: 800 }),
  };
  const views = { win, sidebar: view('sidebar'), dialogView: view('dialog'), harnessView: view('harness'), githubView: view('github') };
  const tabs = new Map([['shown', { view: view('shown') }], ['hidden', { view: view('hidden', false) }]]);
  const layout = createWindowLayout({ file, screen: screenOf([display(0, 0, 1920, 1040)]), views: () => views, tabs, header });
  return { layout, bounds, file, widths, tabs };
}

test('the title bar keeps native controls on each platform and follows the tab theme', () => {
  const win = titleBarOptions('win32', null, false);
  assert.equal(win.titleBarStyle, 'hidden');
  assert.equal(win.titleBarOverlay.height, 36);
  assert.equal(win.titleBarOverlay.symbolColor, overlayColors({ scheme: 'light' }, true).symbolColor);
  assert.notEqual(win.titleBarOverlay.symbolColor, overlayColors({ scheme: 'dark' }, false).symbolColor);
  assert.deepEqual(titleBarOptions('darwin', null, true), { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 11 } });
});

test('the header uses the area beside the sidebar when the last tab closes', (t) => {
  let empty = { title: 'Worktabs' };
  const { layout, bounds } = setup(t, { header: () => ({ open: false, empty }) });
  layout.layout();
  assert.equal(bounds.harness.height, 800);
  assert.deepEqual(layout.contentBounds(), bounds.shown);
  empty = null;
  layout.layout();
  assert.equal(bounds.harness.height, 36);
});

test('the side bar takes the default width, and the tabs the rest', (t) => {
  const { layout, bounds } = setup(t);
  layout.layout();
  assert.deepEqual(bounds.sidebar, { x: 0, y: 36, width: 260, height: 764 });
  assert.deepEqual(bounds.shown, { x: 260, y: 36, width: 940, height: 764 });
  assert.deepEqual(bounds.github, { x: 260, y: 72, width: 940, height: 728 });
  assert.equal(bounds.harness.height, 36, 'the menu remains available without a repository');
  assert.deepEqual(bounds.dialog, { x: 0, y: 0, width: 1200, height: 800 });
});

test('only the header occupies space above Code, also during a resize', (t) => {
  const state = { visible: true, open: false };
  const { layout, bounds, widths } = setup(t, { header: () => state });
  layout.layout();
  assert.deepEqual(bounds.harness, { x: 0, y: 0, width: 1200, height: 36 });
  assert.deepEqual(bounds.shown, { x: 260, y: 36, width: 940, height: 764 });
  state.open = true;
  layout.startResize();
  layout.resize(375);
  assert.deepEqual(bounds.github, { x: 375, y: 72, width: 825, height: 728 });
  assert.deepEqual(bounds.harness, { x: 0, y: 0, width: 1200, height: 800 });
  assert.equal(bounds.shown.y, 36);
  assert.deepEqual(widths, [['header:width', 260], ['header:width', 375]]);
  layout.layout(true);
  assert.equal(widths.length, 3, 'the page gets the current width on reload');
  layout.endResize(375);
  assert.deepEqual(bounds.hidden, bounds.shown);
});

test('a drag covers the window, lays out only the tab in view, and is kept once it ends', (t) => {
  const { layout, bounds, file } = setup(t);
  assert.deepEqual(layout.startResize(), { width: 260, min: 180, max: 600 });
  delete bounds.hidden;
  layout.resize(400);
  assert.equal(bounds.sidebar.width, 1200);
  assert.equal(bounds.shown.x, 400);
  assert.equal(bounds.hidden, undefined);
  assert.equal(layout.endResize(400), 400);
  assert.equal(bounds.hidden.x, 400);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { x: 1, y: 2, width: 1200, height: 800, maximized: false, sidebarWidth: 400 });
  assert.deepEqual(layout.snapshot(), { sidebarWidth: 400, defaultWidth: 260, dragging: false });
  // A resize without a drag does nothing; a double click goes back to the default width.
  layout.resize(500);
  assert.equal(bounds.shown.x, 400);
  assert.equal(layout.resetWidth(), 260);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sidebarWidth, undefined);
});

test('a drag back to the default width keeps no width of its own, and a click keeps the width', (t) => {
  const { layout } = setup(t);
  layout.startResize();
  layout.endResize(260);
  assert.equal(layout.snapshot().sidebarWidth, null);
  layout.startResize();
  assert.equal(layout.endResize(null), 260);
});

test('the views follow the window when it resizes, its content is laid out, or a display changes', () => {
  const { EventEmitter } = require('node:events');
  let width = 1200;
  let destroyed = false;
  const bounds = {};
  const view = (name) => ({ setBounds: (b) => { bounds[name] = b; }, getVisible: () => true });
  const win = Object.assign(new EventEmitter(), {
    contentView: new EventEmitter(),
    isDestroyed: () => destroyed,
    getContentBounds: () => ({ width, height: 800 }),
  });
  const screen = new EventEmitter();
  const views = { win, sidebar: view('sidebar'), dialogView: view('dialog') };
  const layout = createWindowLayout({ file: path.join(os.tmpdir(), 'unused.json'), screen, views: () => views, tabs: new Map() });
  // Fake timers: the passes after a display change run when the test says.
  let timers = [];
  const unfollow = layout.follow({
    setTimeout: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { timers = timers.filter((other) => other !== timer); },
  });
  const shownWidth = () => layout.contentBounds().width;

  width = 1000;
  win.emit('resize');
  assert.equal(shownWidth(), 740);
  // No resize event, as Electron sometimes skips it: the content view's layout still follows.
  width = 1100;
  win.contentView.emit('bounds-changed');
  assert.equal(shownWidth(), 840);

  // A display goes: laid out at once, and again as the window settles on its new display.
  width = 900;
  screen.emit('display-removed');
  assert.equal(shownWidth(), 640);
  assert.deepEqual(timers.map((timer) => timer.delay), DISPLAY_SETTLE_DELAYS);
  // Another change before they ran replaces them rather than adding more.
  screen.emit('display-metrics-changed');
  assert.equal(timers.length, DISPLAY_SETTLE_DELAYS.length);
  width = 1400;
  timers.forEach((timer) => timer.fn());
  assert.equal(shownWidth(), 1140);

  // Once the window is gone, nothing is laid out, and the displays are no longer followed.
  destroyed = true;
  width = 500;
  win.emit('resize');
  assert.equal(shownWidth(), 1140);
  unfollow();
  assert.equal(timers.length, 0);
  assert.equal(screen.listenerCount('display-added'), 0);
});

test('the width and maximized state saved come back at the next start', (t) => {
  const { layout, file } = setup(t);
  fs.writeFileSync(file, JSON.stringify({ x: 10, y: 10, width: 900, height: 700, maximized: true, sidebarWidth: 320 }));
  const restored = layout.restore();
  assert.equal(restored.maximized, true);
  assert.equal(layout.snapshot().sidebarWidth, 320);
});

test('startup fills the work area and the helper strip leaves the editor and sidebar available', (t) => {
  const state = { startup: {}, reveal: {} };
  const { layout, bounds } = setup(t, { header: () => state });
  layout.layout();
  const sidebar = { ...bounds.sidebar };
  assert.equal(bounds.harness.height, 800);
  state.startup = null;
  layout.layout();
  assert.equal(bounds.harness.height, 80);
  assert.equal(bounds.shown.y, 80);
  assert.equal(bounds.shown.height, 720);
  const narrow = setup(t, { width: 580, header: () => state });
  narrow.layout.layout();
  assert.equal(narrow.bounds.shown.y, 104);
  assert.equal(narrow.bounds.sidebar.y, 36);
  assert.deepEqual(bounds.sidebar, sidebar);
  state.reveal = null;
  layout.layout();
  assert.equal(bounds.shown.y, 36);
  assert.deepEqual(bounds.sidebar, sidebar);
});

test('an immersive chat grows only its own view past its place, by its insets', (t) => {
  const { layout, bounds, tabs } = setup(t);
  tabs.get('shown').immersive = { insets: { left: 52, top: 35, right: 4, bottom: 32 } };
  layout.layout();
  assert.deepEqual(bounds.shown, { x: 208, y: 1, width: 996, height: 831 });
  assert.deepEqual(bounds.hidden, { x: 260, y: 36, width: 940, height: 764 });
  assert.deepEqual(layout.contentBounds(), bounds.hidden);
  assert.deepEqual(bounds.sidebar, { x: 0, y: 36, width: 260, height: 764 });
  assert.equal(bounds.harness.height, 36);
  assert.equal(bounds.github.x, 260);
  delete tabs.get('shown').immersive;
  layout.layout();
  assert.deepEqual(bounds.shown, bounds.hidden);
});
