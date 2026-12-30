const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createPanelWidths } = require('../src/conversations/panel-widths');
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

test('on Linux a window that covers most of the work area opens maximized by the app', () => {
  const small = screenOf([display(0, 0, 1600, 1000)]);
  assert.equal(restoredWindowState(null, small, 'linux').maximized, true);
  assert.equal(restoredWindowState({ x: 0, y: 0, width: 1500, height: 950, maximized: false }, small, 'linux').maximized, true);
  assert.equal(restoredWindowState({ x: 0, y: 0, width: 1000, height: 800, maximized: false }, small, 'linux').maximized, false);
  assert.equal(restoredWindowState(null, small, 'win32').maximized, false);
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
    isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false, isFullScreen: () => false,
    getContentBounds: () => ({ width, height: 800 }), getNormalBounds: () => ({ x: 1, y: 2, width, height: 800 }),
  };
  const views = { win, sidebar: view('sidebar'), dialogView: view('dialog'), harnessView: view('harness'), githubView: view('github') };
  const tabs = new Map([['shown', { view: view('shown') }], ['hidden', { view: view('hidden', false) }]]);
  const layout = createWindowLayout({ file, screen: screenOf([display(0, 0, 1920, 1040)]), views: () => views, tabs, header });
  return { layout, bounds, file, widths, tabs, sidebar: views.sidebar };
}

function changingWindow(t, initial = {}, chosen = 'code') {
  const { file, tabs, bounds } = setup(t);
  const saved = { x: 40, y: 30, width: 1200, height: 740, ...initial };
  fs.writeFileSync(file, JSON.stringify(saved));
  const screens = [display(0, 0, 1920, 1080), display(-1600, 0, 1600, 900)];
  const changes = [];
  let frame;
  const win = {
    isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false,
    isSnapped: () => false, isFullScreen: () => false,
    getNormalBounds: () => ({ ...frame }), getContentBounds: () => ({ ...frame }),
    setBounds: (next) => { changes.push(next); Object.assign(frame, next); },
  };
  const { EventEmitter } = require('node:events');
  const screen = Object.assign(new EventEmitter(), screenOf(screens));
  Object.assign(win, { on() {}, contentView: new EventEmitter() });
  const views = () => ({ win, sidebar: { setBounds() {}, setVisible() {} } });
  const restart = () => {
    const layout = createWindowLayout({ file, screen, views, tabs, view: () => chosen });
    frame = layout.restore().bounds;
    return layout;
  };
  const layout = restart();
  function press(value) {
    const resize = layout.switchWidth(value);
    chosen = value;
    return resize;
  }
  return { layout, press, restart, win, changes, screens, screen, bounds, frame, saved: () => JSON.parse(fs.readFileSync(file)) };
}

test('the first switch inherits the live width, then each choice keeps its own across saves and restarts', (t) => {
  const { layout, frame, press, changes, bounds, restart, win, saved } = changingWindow(t);
  frame.width = 1300;
  press('chat')();
  assert.deepEqual(changes, []);
  Object.assign(frame, { x: 100, width: 770, height: 700 });
  press('code')();
  layout.save();
  assert.deepEqual(frame, { x: 100, y: 30, width: 1300, height: 700 });
  assert.deepEqual(bounds.hidden, bounds.shown);
  assert.equal(bounds.hidden.width, 1300 - 260);
  frame.width = 1260;
  press('chat');
  layout.save();
  assert.equal(saved().codeWidth, 1260);
  assert.equal(saved().chatWidth, 770);
  const resumed = restart();
  assert.equal(win.getNormalBounds().width, 770, 'the saved choice sets startup width even during a switch');
  resumed.switchWidth('code')();
  assert.equal(win.getNormalBounds().width, 1260);
});

test('a save that fails once is logged, and the next one writes the layout (#766)', (t) => {
  const { layout, saved } = changingWindow(t);
  const log = t.mock.method(console, 'error', () => {});
  const write = t.mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); });
  layout.save();
  assert.equal(layout.resetWidth() > 0, true);
  assert.equal(log.mock.callCount(), 2);
  write.mock.restore();
  assert.equal(saved().maximized, undefined);
  layout.save();
  assert.equal(saved().maximized, false);
});

test('fractional display scaling never accumulates a size change across switches', (t) => {
  const { win, layout, frame, press, saved } = changingWindow(t, { chatWidth: 780, codeWidth: 1340 });
  win.setBounds = ({ x, y, width, height }) => Object.assign(frame, { x, y, width: width + 1, height: height + 1 });
  for (let i = 0; i < 6; i++) {
    press('chat')();
    layout.save();
    assert.deepEqual(frame, { x: 40, y: 30, width: 780, height: 740 });
    press('code')();
    layout.save();
    assert.deepEqual(frame, { x: 40, y: 30, width: 1340, height: 740 });
  }
  assert.equal(saved().chatWidth, 780);
  assert.equal(saved().codeWidth, 1340);
});

test('the initial frame and a smaller display fit the current view without losing its saved width', (t) => {
  const { win, frame, screens, screen, layout, saved } = changingWindow(t, { codeWidth: 1300, chatWidth: 790 });
  const timers = [];
  Object.assign(frame, { width: 1303, height: 744 });
  const stop = layout.follow({ setTimeout: (callback) => timers.push(callback), clearTimeout() {} });
  assert.deepEqual(win.getNormalBounds(), { x: 40, y: 30, width: 1300, height: 740 });
  screens[0] = display(0, 0, 1024, 768);
  screen.emit('display-metrics-changed');
  timers.forEach((callback) => callback());
  assert.deepEqual(win.getNormalBounds(), { x: 0, y: 30, width: 1024, height: 740 });
  layout.save();
  assert.equal(saved().codeWidth, 1300);
  stop();
});

test('a display that already shrank the window does not replace the preferred width', (t) => {
  const { frame, screens, layout, saved, press } = changingWindow(t, { codeWidth: 1300, chatWidth: 760 });
  screens[0] = display(0, 0, 1024, 768);
  Object.assign(frame, { width: 1024, x: 0 });
  layout.save();
  assert.equal(saved().codeWidth, 1300);
  press('chat')();
  screens[0] = display(0, 0, 1920, 1080);
  press('code')();
  assert.equal(frame.width, 1300);
});

test('a wider view stays on the current display and remembers its width across a temporary limit', (t) => {
  const { layout, press, frame, screens, saved } = changingWindow(t,
    { x: -900, codeWidth: 1450, chatWidth: 760 }, 'chat');
  press('code')();
  assert.deepEqual(frame, { x: -1450, y: 30, width: 1450, height: 740 });
  press('chat')();
  assert.equal(frame.x, -1450);
  screens[1] = display(-1200, 0, 1200, 900);
  frame.x = -1100;
  press('code')();
  assert.deepEqual(frame, { x: -1200, y: 30, width: 1200, height: 740 });
  layout.save();
  assert.equal(saved().codeWidth, 1450);
  press('chat')();
  screens[1] = display(-1600, 0, 1600, 900);
  press('code')();
  assert.equal(frame.width, 1450);
});

test('Review takes the width of Code until the person sets one there', (t) => {
  const { frame, press, layout, restart, win, saved } = changingWindow(t, { codeWidth: 1300, chatWidth: 800 });
  press('chat')();
  press('review')();
  assert.equal(frame.width, 1300);
  layout.save();
  assert.equal(saved().reviewWidth, undefined);
  frame.width = 1500;
  press('code')();
  assert.equal(frame.width, 1300);
  press('review')();
  assert.equal(frame.width, 1500);
  layout.save();
  assert.equal(saved().reviewWidth, 1500);
  assert.equal(saved().codeWidth, 1300);
  restart();
  assert.equal(win.getNormalBounds().width, 1500);
});

test('manual resizing during entry wins and malformed view widths are ignored', (t) => {
  const { frame, press, layout, saved } = changingWindow(t, { chatWidth: '500', codeWidth: -5 });
  assert.equal(frame.width, 1200);
  const apply = press('chat');
  frame.width = 830;
  apply();
  assert.equal(frame.width, 830);
  press('code')();
  assert.equal(frame.width, 1200);
  layout.save();
  assert.equal(saved().chatWidth, 830);
});

test('a window managed by the OS is never resized or mistaken for the normal view width', (t) => {
  for (const state of ['isMaximized', 'isFullScreen', 'isSnapped', 'isMinimized']) {
    const { layout, win, press, changes, frame, saved } = changingWindow(t, { codeWidth: 1200, chatWidth: 800 });
    const enter = press('chat');
    win[state] = () => true;
    frame.width = 960;
    enter();
    press('code')();
    layout.save();
    assert.deepEqual(changes, [], state);
    assert.equal(saved().codeWidth, 1200, state);
    assert.equal(saved().chatWidth, 800, state);
  }
});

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
  const view = (name) => ({ setBounds: (b) => { bounds[name] = b; }, getVisible: () => true, setVisible() {} });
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

test('Home hides the sidebar and keeps its width across full-height views', (t) => {
  const state = { mode: 'github', open: true };
  const { layout, bounds, sidebar, widths, file } = setup(t, { header: () => state });
  layout.startResize();
  layout.resize(365);
  layout.endResize(365);
  assert.equal(sidebar.getVisible(), true);
  assert.deepEqual(bounds.github, { x: 365, y: 72, width: 835, height: 728 });
  assert.deepEqual(widths.at(-1), ['header:width', 365]);

  layout.startResize();
  layout.resize(410);
  for (const mode of ['viewer', 'harness']) {
    state.mode = mode;
    layout.layout();
    assert.equal(sidebar.getVisible(), false);
    assert.deepEqual(bounds.harness, { x: 0, y: 0, width: 1200, height: 800 });
    assert.deepEqual(widths.at(-1), ['header:width', 365]);
  }

  state.mode = 'github';
  layout.layout();
  assert.equal(sidebar.getVisible(), true);
  assert.equal(bounds.sidebar.width, 365);
  assert.equal(bounds.harness.height, 800);

  Object.assign(state, { mode: 'code', open: false, empty: {} });
  layout.layout();
  assert.equal(sidebar.getVisible(), true);
  assert.equal(bounds.harness.height, 800);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sidebarWidth, 365);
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

// Two tabs that share the window beside a third, hidden one. `zoom`: of the chat's page.
function sharing(t, { width = 1660, chat = 400, zoom = 1 } = {}) {
  const { bounds, tabs, sidebar } = setup(t);
  const state = { both: null, open: false, view: 'code', width, dividerShown: null };
  const contents = { getZoomFactor: () => zoom };
  for (const tab of tabs.values()) tab.view.webContents = contents;
  const code = { view: { ...sidebar, webContents: contents, getVisible: () => true, setBounds: (b) => { bounds.code = b; } } };
  tabs.set('code', code);
  const divider = { setVisible: (on) => { state.dividerShown = on; }, setBounds: (b) => { bounds.divider = b; } };
  const panelWidths = createPanelWidths({ tabs: new Map(), inFront: () => false, save() {}, view: () => state.view });
  if (chat) panelWidths.remember({ chat });
  const win = { isDestroyed: () => false, getContentBounds: () => ({ width: state.width, height: 800 }) };
  const layout = createWindowLayout({ file: '', screen: {}, tabs, panelWidths, pair: () => state.both, header: () => ({ open: state.open }),
    views: () => ({ win, sidebar, divider }) });
  const show = () => {
    state.both = { chat: tabs.get('shown'), code };
    layout.layout();
  };
  return { layout, bounds, state, tabs, panelWidths, show };
}

test('two tabs share the window at the shared chat width, and a hidden tab keeps the whole place', (t) => {
  const { bounds, show, state, layout } = sharing(t);
  show();
  assert.deepEqual(bounds.shown, { x: 260, y: 36, width: 400, height: 764 });
  assert.deepEqual(bounds.code, { x: 660, y: 36, width: 1000, height: 764 });
  assert.deepEqual(bounds.hidden, { x: 260, y: 36, width: 1400, height: 764 });
  assert.deepEqual([bounds.divider, state.dividerShown], [{ x: 658, y: 36, width: 6, height: 764 }, true]);
  state.open = true;
  layout.layout();
  assert.equal(state.dividerShown, false, 'a page of the app covers both');
  state.both = null;
  layout.layout();
  assert.deepEqual(bounds.shown, bounds.hidden);
});

test('a chat alone reaches out of its place beside the code too', (t) => {
  const { bounds, show, tabs } = sharing(t);
  tabs.get('shown').immersive = { insets: { left: 52, top: 35, right: 4, bottom: 32 } };
  show();
  assert.deepEqual(bounds.shown, { x: 208, y: 1, width: 456, height: 831 });
});

test('the chat takes a third while no width is known, and both keep their room when the window allows', (t) => {
  for (const [options, chat] of [
    [{ chat: null }, 467], [{ chat: 100 }, 300], [{ chat: 1200 }, 1000], [{ chat: 400, zoom: 1.5 }, 600], [{ chat: 400, width: 860 }, 200],
  ]) {
    const { bounds, show } = sharing(t, options);
    show();
    assert.equal(bounds.shown.width, chat, JSON.stringify(options));
  }
});

test('the divider covers both tabs while it is dragged, and leaves the width to all chats', (t) => {
  const { layout, bounds, show, state, panelWidths } = sharing(t, { zoom: 1.25 });
  assert.equal(layout.startSplit(), null, 'nothing to drag');
  show();
  assert.deepEqual(layout.startSplit(), { width: 500, min: 300, max: 1000 });
  assert.deepEqual(bounds.divider, { x: 260, y: 36, width: 1400, height: 764 });
  layout.resizeSplit(700);
  assert.deepEqual([bounds.shown.width, bounds.code.x], [700, 960]);
  assert.equal(panelWidths.get('chat'), 400);
  layout.endSplit(700);
  assert.equal(panelWidths.get('chat'), 560);
  assert.deepEqual([bounds.shown.width, bounds.divider.width], [700, 6]);
  // Review keeps its own.
  state.view = 'review';
  layout.startSplit();
  layout.endSplit(1000);
  assert.deepEqual(panelWidths.toJSON(), { code: { chat: 560, sidebar: null }, review: { chat: 800, sidebar: null } });
  // A click, and a drag whose tabs no longer share the window.
  layout.startSplit();
  layout.endSplit(null);
  layout.startSplit();
  state.both = null;
  layout.layout();
  layout.endSplit(400);
  assert.equal(panelWidths.get('chat'), 800);
});
