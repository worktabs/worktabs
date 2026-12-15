const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { createWindow, loadPages, followWindow } = require('../src/window/window-startup');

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

test('closing saves the layout before the guard and detaches display and theme listeners on closed', () => {
  const { win, nativeTheme, windowLayout, events } = setup();
  events.length = 0;
  followWindow(win, windowLayout, { onClose: () => events.push('guard') });
  win.emit('move');
  win.emit('close');
  assert.deepEqual(events, ['save', 'guard']);
  win.emit('closed');
  assert.equal(events.at(-1), 'unfollow');
  assert.equal(nativeTheme.listenerCount('updated'), 0);
});
