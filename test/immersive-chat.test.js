const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { PAGE_STATE_SCRIPT, SIDEBAR_WIDTH_SCRIPT, createImmersiveChat, immersiveCss, watchScript } = require('../src/conversations/immersive-chat');
const { SECONDARY_VIEW_SCRIPT, resizeScript } = require('../src/conversations/secondary-sidebar');
const { setChatLayout } = require('../helper-extension/chat-layout');

const CLAUDE = 'workbench.view.extension.claude-sidebar-secondary';
const CODEX = 'workbench.view.extension.codexSecondaryViewContainer';
const chatOnly = (changes = {}) => ({ banner: false, maximized: true, insets: { left: 52, top: 35, right: 4, bottom: 32 }, ratio: 1, ...changes });
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A tab whose page answers with `page` and `view`; `watches` holds the watcher's open promises.
function setup({ view = CLAUDE, page = chatOnly(), zoom = 1, failing = [], gate = null, leftover = null } = {}) {
  const calls = [];
  const watches = [];
  const state = { view, page };
  const contents = {
    isDestroyed: () => false,
    getZoomFactor: () => zoom,
    executeJavaScript(js) {
      if (js === SECONDARY_VIEW_SCRIPT) return Promise.resolve(state.view);
      if (js === PAGE_STATE_SCRIPT) return Promise.resolve(state.page);
      if (js === SIDEBAR_WIDTH_SCRIPT) return Promise.resolve(300);
      if (js === resizeScript(leftover, 'sidebar')) { calls.push(['drag', leftover]); return Promise.resolve({}); }
      return new Promise((resolve, reject) => watches.push({ resolve, reject }));
    },
    async insertCSS(css) { calls.push(['css', css.match(/margin-top: (\d+)px/)[1]]); return `key${calls.length}`; },
    async removeInsertedCSS() { calls.push(['uncss']); },
  };
  const tab = { id: 't1', server: 'running', view: { webContents: contents } };
  const tabs = new Map([['t1', tab]]);
  const runs = new Map([['t1', {}]]);
  const helpers = new Map([['t1', {}]]);
  const chat = createImmersiveChat({
    tabs, runs: (id) => runs.get(id), helpers, tabAgent: () => 'codex',
    async callHelper(_id, route, body) {
      const what = route === '/chat-layout' ? (body.maximized ? 'maximize' : body.leftover ? 'leftover' : 'restore') : `show ${body.agent}`;
      calls.push(what === 'maximize' ? [what, body.sidebar] : [what]);
      if (gate && what === 'maximize') await gate;
      return what === 'leftover' ? { sidebar: leftover } : !failing.includes(what);
    },
    rememberChatWidth: async () => calls.push(['width']),
    layout: () => calls.push(['layout', tab.immersive?.insets.top ?? null]),
    changed: () => calls.push(['changed']),
    messageBox: (options) => calls.push(['box', options.type]),
  });
  return { chat, tab, tabs, runs, helpers, calls, watches, state };
}

const names = (calls) => calls.map(([name]) => name);

test('entering keeps the chat shown, maximizes it and covers the rest; leaving restores', async () => {
  const { chat, tab, calls, watches } = setup({ view: CODEX });
  await chat.enter(tab);
  assert.deepEqual(names(calls), ['width', 'maximize', 'css', 'layout', 'changed']);
  assert.deepEqual(tab.immersive, { insets: { left: 52, top: 35, right: 4, bottom: 32 } });
  assert.deepEqual(calls[1], ['maximize', 300], 'the helper keeps the side bar width');
  assert.equal(watches.length, 1);
  await chat.enter(tab);
  assert.equal(calls.length, 5, 'entering again does nothing');
  calls.length = 0;
  await chat.leave(tab);
  assert.equal(tab.immersive, null);
  assert.deepEqual(names(calls), ['uncss', 'layout', 'changed', 'restore']);
  calls.length = 0;
  await chat.leave(tab);
  assert.deepEqual(calls, []);
});

test('a hidden side bar or another view gets the agent of the tab first', async () => {
  for (const view of ['hidden', 'workbench.panel.chat']) {
    const { chat, tab, calls } = setup({ view });
    await chat.enter(tab);
    assert.deepEqual(names(calls).slice(0, 3), ['width', 'show codex', 'maximize']);
  }
});

test('a tab without a running VS Code or a helper does not enter', async () => {
  const { chat, tab, helpers, calls } = setup();
  tab.server = 'starting';
  assert.equal(chat.canEnter(tab), false);
  await chat.enter(tab);
  tab.server = 'running';
  helpers.clear();
  await chat.enter(tab);
  assert.equal(chat.canEnter(tab), false);
  assert.deepEqual(calls, []);
});

test('the last request wins over one still under way', async () => {
  let release;
  const { chat, tab, calls } = setup({ gate: new Promise((resolve) => { release = resolve; }) });
  const entering = chat.enter(tab);
  await settle();
  const leaving = chat.leave(tab);
  release();
  await Promise.all([entering, leaving]);
  assert.equal(tab.immersive, undefined);
  assert.deepEqual(names(calls), ['width', 'maximize', 'restore']);
});

test('an answer after the tab closed, restarted or was forgotten changes nothing', async () => {
  for (const gone of ['close', 'restart', 'forget']) {
    let release;
    const { chat, tab, tabs, runs, calls } = setup({ gate: new Promise((resolve) => { release = resolve; }) });
    const entering = chat.enter(tab);
    await settle();
    if (gone === 'close') tabs.clear();
    else if (gone === 'restart') runs.set('t1', {});
    else chat.forget(tab);
    release();
    await entering;
    assert.equal(tab.immersive, undefined, gone);
    assert.deepEqual(names(calls), ['width', 'maximize'], gone);
  }
});

test('Restricted Mode and failures go back to the full workbench and say so', async () => {
  for (const options of [{ page: chatOnly({ banner: true }) }, { failing: ['maximize'] }, { view: 'hidden', failing: ['show codex'] }]) {
    const { chat, tab, calls } = setup(options);
    await chat.enter(tab);
    assert.ok(!tab.immersive);
    assert.ok(!names(calls).includes('css'), 'nothing was hidden');
    assert.deepEqual(calls.at(-1), ['box', 'warning']);
    assert.equal(names(calls).includes('restore'), names(calls).includes('maximize'));
  }
});

test('the watcher follows the insets, and leaves when VS Code shows more than the chat', async () => {
  for (const change of [{ maximized: false }, { banner: true }]) {
    const { chat, tab, calls, watches } = setup();
    await chat.enter(tab);
    calls.length = 0;
    watches.shift().resolve(chatOnly({ insets: { left: 52, top: 40, right: 4, bottom: 32 } }));
    await settle();
    assert.deepEqual(names(calls), ['css', 'uncss', 'layout']);
    assert.equal(tab.immersive.insets.top, 40);
    calls.length = 0;
    watches.shift().resolve(chatOnly(change));
    await settle();
    assert.equal(tab.immersive, null);
    assert.deepEqual(names(calls), ['uncss', 'layout', 'changed', 'restore']);
    calls.length = 0;
    await chat.leave(tab);
    assert.deepEqual(calls, []);
  }
});

test('a page that goes away is forgotten', async () => {
  const { chat, tab, calls, watches } = setup();
  await chat.enter(tab);
  calls.length = 0;
  watches.shift().reject(new Error('gone'));
  await settle();
  assert.equal(tab.immersive, null);
  assert.deepEqual(names(calls), ['layout', 'changed']);
  assert.equal(chat.forget(tab), false);
});

test('a watcher of an earlier visit is ignored', async () => {
  const { chat, tab, watches } = setup();
  await chat.enter(tab);
  await chat.leave(tab);
  await chat.enter(tab);
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.ok(tab.immersive);
});

test('the insets are the page\'s pixels times its zoom factor', async () => {
  const { chat, tab } = setup({ zoom: 1.5 });
  await chat.enter(tab);
  assert.deepEqual(tab.immersive.insets, { left: 78, top: 53, right: 6, bottom: 48 });
});

test('the page scripts compile, and the CSS moves the command palette down', () => {
  new vm.Script(PAGE_STATE_SCRIPT);
  new vm.Script(watchScript(chatOnly()));
  assert.match(immersiveCss(35), /\.quick-input-widget \{ margin-top: 35px/);
});

test('the layout an immersive chat left when VS Code stopped is undone at the next start', async () => {
  const { chat, tab, calls } = setup({ leftover: 280 });
  const resuming = chat.resume(tab);
  const entering = chat.enter(tab);
  await Promise.all([resuming, entering]);
  assert.deepEqual(names(calls).slice(0, 4), ['leftover', 'drag', 'width', 'maximize'], 'before a Chat pressed at once');
  calls.length = 0;
  await chat.resume(tab);
  assert.deepEqual(calls, [], 'an extension host that restarts leaves the immersive chat alone');

  const clean = setup();
  await clean.chat.resume(clean.tab);
  assert.deepEqual(clean.calls, [['leftover']]);
});

test('the helper maximizes and focuses the chat, restores, and keeps the side bar width until then', async () => {
  const ran = [];
  const vscode = { commands: { executeCommand: async (command) => ran.push(command.replace('workbench.action.', '')) } };
  const values = new Map();
  const state = { get: (key) => values.get(key), update: async (key, value) => values.set(key, value) };
  const leftover = () => setChatLayout(vscode, state, { maximized: false, leftover: true });
  const seen = () => ran.splice(0);
  assert.deepEqual(await leftover(), { sidebar: null });
  assert.deepEqual(seen(), []);
  await setChatLayout(vscode, state, { maximized: true, sidebar: 280 });
  assert.deepEqual(seen(), ['maximizeAuxiliaryBar', 'focusAuxiliaryBar']);
  assert.deepEqual(await leftover(), { sidebar: 280 });
  assert.deepEqual(seen(), ['restoreAuxiliaryBar']);
  await leftover();
  assert.deepEqual(seen(), []);
  await setChatLayout(vscode, state, { maximized: true });
  await setChatLayout(vscode, state, { maximized: false });
  seen();
  await leftover();
  assert.deepEqual(seen(), []);
});
