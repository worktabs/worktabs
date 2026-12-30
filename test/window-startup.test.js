const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { createWindow, loadPages, followWindow } = require('../src/window/window-startup');
const { createCloseGuard } = require('../src/window/window-close');
const { createWindowLayout } = require('../src/window/window-layout');
const { tempDir } = require('./support');

function setup(hidden = false) {
  const events = [];
  class BaseWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.contentView = { addChildView: (view) => events.push('add ' + view.name) };
    }
    isDestroyed() { return this.closed; }
    setIcon() {}
    setTitleBarOverlay() {}
    maximize() { events.push('maximize'); }
    show() { events.push('show'); }
  }
  class WebContentsView {
    constructor({ webPreferences }) {
      this.options = webPreferences;
      this.name = path.basename(path.dirname(webPreferences.preload));
      this.webContents = Object.assign(new EventEmitter(), {
        loadFile: (file) => events.push('load ' + path.basename(path.dirname(file))),
        send: (name) => events.push(name),
        setWindowOpenHandler() {},
      });
    }
    setBackgroundColor(color) { this.background = color; }
  }
  const nativeTheme = new EventEmitter();
  const windowLayout = {
    restore: () => ({ bounds: { width: 900 }, maximized: true }),
    endResize: () => events.push('end resize'),
    follow: () => () => events.push('unfollow'),
    save: () => events.push('save'),
  };
  const visualizer = { attach: () => events.push('attach'), sync: () => events.push('reset'), stop: () => events.push('stop') };
  const theme = { current: () => null, background: () => '#181818', refreshBackground: () => events.push('background') };
  const views = createWindow({ BaseWindow, WebContentsView, app: {}, nativeTheme, theme,
    windowLayout, visualizer, platform: 'win32', hidden });
  return { ...views, events, nativeTheme, windowLayout, visualizer, theme };
}

test('the window restores its size before showing and mounts the header below the sidebar', () => {
  const { win, events, sidebar, harnessView } = setup();
  assert.equal(win.options.width, 900);
  assert.equal(win.options.show, false);
  assert.equal(win.options.backgroundColor, '#181818');
  assert.equal(harnessView.background, '#181818');
  assert.equal(sidebar.background, '#00000000');
  assert.deepEqual(events, ['maximize', 'show', 'attach', 'add harness-view', 'add sidebar']);
  assert.equal(harnessView.options.partition, 'worktabs-header');
  assert.equal(sidebar.options.sandbox, true);
  assert.deepEqual(setup(true).events, events.slice(2));
});

test('system appearance refreshes blank backgrounds only before a workbench theme is available', () => {
  const { nativeTheme, events, theme } = setup();
  events.length = 0;
  nativeTheme.emit('updated');
  theme.current = () => ({ scheme: 'dark' });
  nativeTheme.emit('updated');
  assert.deepEqual(events, ['background']);
});

test('page recovery refreshes the header without restoring the session twice', () => {
  const state = setup();
  const { events, win, sidebar, harnessView } = state;
  events.length = 0;
  loadPages({ ...state, handleHostKeys() {}, viewState: () => ({ counts: {} }),
    harness: { sync: () => events.push('sync'), showEmpty: () => events.push('empty') },
    tabStore: { restore: () => events.push('restore') } });
  sidebar.webContents.emit('render-process-gone');
  const page = harnessView.webContents;
  page.emit('render-process-gone');
  page.emit('did-start-navigation', { isMainFrame: true });
  page.emit('did-finish-load');
  win.closed = true;
  page.emit('render-process-gone');
  assert.deepEqual(events, ['load sidebar', 'load harness-view', 'empty', 'restore', 'end resize',
    'load harness-view', 'reset', 'sync', 'header:counts']);
});

test('closing asks the guard, saves the layout, and detaches display and theme listeners on closed', () => {
  const { win, nativeTheme, windowLayout, events } = setup();
  events.length = 0;
  followWindow(win, windowLayout, { onClose: () => events.push('guard') });
  win.emit('move');
  win.emit('close');
  assert.deepEqual(events, ['guard', 'save']);
  win.emit('closed');
  assert.equal(events.at(-1), 'unfollow');
  assert.equal(nativeTheme.listenerCount('updated'), 0);
});

// A window with unsaved work whose layout file is a folder, so every write fails. `answer`: 0
// quits, 1 cancels.
function unwritable(t, answer) {
  const { win } = setup();
  const frame = { x: 1, y: 2, width: 900, height: 700 };
  Object.assign(win, { isMinimized: () => false, isMaximized: () => false, isFullScreen: () => false, getNormalBounds: () => frame });
  const logged = [];
  const layout = createWindowLayout({ file: tempDir(t), screen: {}, views: () => ({ win }), tabs: new Map(), log: (line) => logged.push(line) });
  const asked = [];
  let left = 0;
  const close = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    win.emit('close', event);
    if (!event.prevented) left += 1;
    return event;
  };
  followWindow(win, { ...layout, follow: () => () => {} }, createCloseGuard({
    cancelDialogs() {}, risks: async () => ['1 file is not saved.'], beforeClose: async () => {}, close,
    messageBox: async (options) => { asked.push(options.detail); return { response: answer }; },
  }));
  return { win, close, asked, logged, left: () => left };
}

test('a layout that cannot be saved does not keep the question about unsaved work from coming (#766)', async (t) => {
  const kept = unwritable(t, 1);
  assert.equal(kept.close().prevented, true);
  await new Promise(setImmediate);
  assert.deepEqual(kept.asked, ['1 file is not saved.']);
  assert.equal(kept.left(), 0);
  assert.equal(kept.logged.length, 1);
  assert.match(kept.logged[0], /window\.json|EISDIR|EPERM|EACCES/);
  const quit = unwritable(t, 0);
  quit.close();
  await new Promise(setImmediate);
  assert.equal(quit.left(), 1);
});

test('a layout that cannot be saved after moving or resizing is logged, not thrown from the timer (#766)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, logged } = unwritable(t, 1);
  win.emit('resize');
  win.emit('move');
  t.mock.timers.tick(500);
  assert.equal(logged.length, 1);
});
