const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createThemeState } = require('../src/window/theme-state');
const { sidebarTheme } = require('../src/window/theme');

const dirs = [];
test.after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

const READ = { kind: 'vs-dark', colors: { 'sideBar.background': '#181818', foreground: '#cccccc' } };

function setup({ saved, systemDark, remoteTheme } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-theme-'));
  dirs.push(dir);
  const file = path.join(dir, 'theme.json');
  if (saved !== undefined) fs.writeFileSync(file, saved);
  const calls = [];
  const win = { setBackgroundColor: (color) => calls.push(['background', color]) };
  const dialogView = { webContents: { isDestroyed: () => false, send: (...args) => calls.push(args) } };
  const tabs = new Map();
  const state = { active: 't1' };
  const views = { win, dialogView };
  const theme = createThemeState({
    file, views: () => views, tabs, systemDark, remoteTheme, activeId: () => state.active, changed: () => calls.push(['changed']),
    sent: (colors) => calls.push(['sent', colors.scheme]),
  });
  const tab = (id, read = READ) => {
    const made = { id, server: 'running', view: {
      setBackgroundColor(color) { this.background = color; },
      webContents: { executeJavaScript: async () => read },
    } };
    tabs.set(id, made);
    return made;
  };
  return { theme, calls, file, tab, tabs, state, views };
}

test('the theme starts as the last run saved it, or null', () => {
  assert.equal(setup().theme.current(), null);
  assert.equal(setup({ saved: '{ not json' }).theme.current(), null);
  const saved = sidebarTheme(READ);
  assert.deepEqual(setup({ saved: JSON.stringify(saved) }).theme.current(), saved);
  assert.equal(setup({ saved: JSON.stringify(saved) }).theme.background(), '#181818');
});

test('a restored window picks up new selection colors even within the same scheme', async () => {
  const saved = sidebarTheme(READ);
  const { theme, tab, file } = setup({ saved: JSON.stringify(saved) });
  await theme.read(tab('t1', { kind: 'vs-dark', colors: {} }));
  assert.deepEqual(theme.current(), saved);
  const colors = { ...READ.colors, 'sideBar.background': '#191d26', 'list.inactiveSelectionBackground': '#29334b' };
  await theme.read(tab('t1', { kind: 'vs-dark', colors }));
  const restored = setup({ saved: fs.readFileSync(file, 'utf8') }).theme.current();
  assert.equal(restored.vars['--row-active'], '#29334b');
  assert.equal(restored.vars['--bg'], '#191d26');
  assert.equal(restored.scheme, saved.scheme);
});

test('blank frames follow system changes until a theme supplies the colors for every opaque view', () => {
  let dark = true;
  const { theme, tab, views } = setup({ systemDark: () => dark });
  const view = () => ({ setBackgroundColor(color) { this.background = color; } });
  views.harnessView = view();
  views.githubView = view();
  const pages = [tab('t1').view, tab('t2').view, views.harnessView, views.githubView];
  function check(color) {
    assert.equal(theme.background(), color);
    for (const page of pages) assert.equal(page.background, color);
  }
  theme.refreshBackground();
  check('#1e1e1e');
  dark = false;
  theme.refreshBackground();
  check('#ffffff');
  theme.set(sidebarTheme(READ));
  check('#181818');
  theme.set(sidebarTheme({ kind: 'vs-dark', colors: { ...READ.colors, 'sideBar.background': '#181818cc' } }));
  check('#1e1e1e');
  dark = true;
  theme.set(sidebarTheme({ kind: 'vs', colors: { ...READ.colors, 'sideBar.background': '#f3f3f3' } }));
  check('#f3f3f3');
});

test('reading the tab in front sets the theme, saves it and tells the window and the dialog', async () => {
  const { theme, calls, file, tab } = setup();
  const front = tab('t1');
  await theme.read(front);
  const colors = sidebarTheme(READ);
  assert.deepEqual(front.theme, colors);
  assert.deepEqual(theme.current(), colors);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), colors);
  assert.deepEqual(calls.map(([kind]) => kind), ['background', 'dialog:theme', 'sent', 'changed']);
  // The same colors again change nothing.
  calls.length = 0;
  theme.set(colors);
  assert.deepEqual(calls, []);
});

test('a tab behind keeps its colors for later, and a stopped or closed tab is not read', async () => {
  const { theme, calls, tab, tabs } = setup();
  const behind = tab('t2');
  await theme.read(behind);
  assert.ok(behind.theme);
  assert.equal(theme.current(), null);
  const stopped = { ...tab('t3'), server: 'stopped' };
  await theme.read(stopped);
  assert.equal(stopped.theme, undefined);
  const closed = tab('t1');
  tabs.delete('t1');
  await theme.read(closed);
  assert.equal(closed.theme, undefined);
  const unreadable = tab('t1', null);
  await theme.read(unreadable);
  assert.equal(unreadable.theme, undefined);
  assert.deepEqual(calls, []);
});

test('the sidebar reads hosted colors from the running editor instead of its viewer', async () => {
  const { theme, tab } = setup({ remoteTheme: () => Promise.resolve(READ) });
  const hosted = tab('t1', null);
  await theme.read(hosted);
  assert.deepEqual(theme.current(), sidebarTheme(READ));
});
