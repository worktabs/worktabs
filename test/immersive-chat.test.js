const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { COVER_LIMIT_MS, PAGE_STATE_SCRIPT, SIDEBAR_WIDTH_SCRIPT, blockedScript, createImmersiveChat, immersiveCss, watchScript } = require('../src/conversations/immersive-chat');
const { SECONDARY_VIEW_SCRIPT, resizeScript } = require('../src/conversations/secondary-sidebar');
const { setChatLayout } = require('../helper-extension/chat-layout');

const CLAUDE = 'workbench.view.extension.claude-sidebar-secondary';
const CODEX = 'workbench.view.extension.codexSecondaryViewContainer';
const chatOnly = (changes = {}) => ({ banner: false, maximized: true, insets: { left: 52, top: 35, right: 4, bottom: 32 }, ratio: 1, ...changes });
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A tab whose page answers with `page` and `view`; `watches` holds the watcher's open promises.
// `others`: more tabs like it, sharing the choice.
function setup({ switchWidth, view = CLAUDE, page = chatOnly(), zoom = 1, failing = [], gate = null, leftover = null,
  others = [], chat: chosen = false, blocked = new Promise(() => {}), coverLimit } = {}) {
  const calls = [];
  const choice = { chat: chosen };
  const watches = [];
  const state = { view, page };
  const contents = {
    isDestroyed: () => false,
    getZoomFactor: () => zoom,
    executeJavaScript(js) {
      if (js === blockedScript(coverLimit ?? COVER_LIMIT_MS)) return blocked;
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
  const tabs = new Map([['t1', tab], ...others.map((id) => [id, { id, server: 'running', view: { webContents: contents } }])]);
  const runs = new Map([...tabs.keys()].map((id) => [id, {}]));
  const helpers = new Map([...tabs.keys()].map((id) => [id, {}]));
  const chat = createImmersiveChat({
    tabs, runs: (id) => runs.get(id), helpers, switchWidth, tabAgent: () => 'codex',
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
    chosen: () => choice.chat, keep: (value) => { choice.chat = value; },
    inFront: (of) => of === tab, coverLimit,
  });
  // The immersive chat as the person's presses do it, for this tab alone.
  // What the press publishes at once, before any tab has followed, is left out of `calls`.
  const pressed = (value) => () => {
    const at = calls.length;
    const done = chat.choose(value);
    calls.splice(at);
    return done;
  };
  const press = { enter: pressed(true), leave: pressed(false) };
  return { chat: { ...chat, ...press }, tab, tabs, runs, helpers, calls, watches, state, choice };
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

test('the layout an immersive chat left when VS Code stopped is undone before anything else', async () => {
  const { chat, tab, calls } = setup({ leftover: 280 });
  await chat.follow(tab, async () => calls.push(['start']));
  assert.deepEqual(names(calls), ['leftover', 'drag', 'start']);

  const clean = setup();
  await clean.chat.follow(clean.tab, () => {});
  assert.deepEqual(clean.calls, [['leftover']]);
});

test('a tab that registers in Chat is restored, then sized, then entered', async () => {
  let sized;
  const { chat, tab, calls } = setup({ chat: true, leftover: 280 });
  const following = chat.follow(tab, (done) => new Promise(() => { sized = done; calls.push(['start']); }));
  await settle();
  assert.deepEqual(names(calls), ['leftover', 'drag', 'start'], 'the editor stays while the chat is sized');
  sized();
  await following;
  assert.deepEqual(names(calls).slice(3, 5), ['width', 'maximize']);
  assert.ok(tab.immersive);
  calls.length = 0;
  await chat.follow(tab, () => {});
  assert.deepEqual(calls, [], 'an extension host that restarts leaves the immersive chat alone');
});

test('a press while a tab is still starting waits for its sizing, and Code then stays', async () => {
  for (const chosen of [true, false]) {
    let sized;
    const { chat, tab, calls } = setup({ chat: true });
    const following = chat.follow(tab, () => new Promise((resolve) => { sized = resolve; }));
    await settle();
    const first = chat.enter();
    const last = chosen ? chat.enter() : chat.leave();
    await settle();
    assert.ok(!names(calls).includes('maximize'));
    sized();
    await Promise.all([following, first, last]);
    assert.equal(Boolean(tab.immersive), chosen);
    assert.equal(names(calls).filter((name) => name === 'maximize').length, chosen ? 1 : 0);
  }
});

test('capture every workbench at Code width, and make room for Code before restoring any panels', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { chat, calls, choice, watches } = setup({
    others: ['hidden'], gate,
    switchWidth: (next) => {
      calls.push(['capture', choice.chat]);
      return () => calls.push(['resize', next]);
    },
  });
  const entering = chat.choose(true);
  await settle();
  assert.deepEqual(calls[0], ['capture', false]);
  assert.equal(names(calls).filter((name) => name === 'maximize').length, 2);
  assert.ok(!names(calls).includes('resize'));
  release();
  await entering;
  assert.deepEqual(calls.at(-1), ['resize', true]);
  calls.length = 0;
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.ok(!names(calls).includes('resize'), 'opening a file keeps the window width');
  calls.length = 0;
  await chat.choose(false);
  assert.deepEqual(calls.slice(0, 2), [['capture', true], ['resize', false]]);
  assert.ok(names(calls).includes('restore'));
});

test('Code supersedes an unfinished Chat press without a late width change', async () => {
  let release;
  const sizes = [];
  const { chat } = setup({ gate: new Promise((resolve) => { release = resolve; }),
    switchWidth: (next) => () => sizes.push(next) });
  const first = chat.choose(true);
  await settle();
  const second = chat.choose(false);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(sizes, [false]);
});

test('one press applies to every running tab, and only the tab in front says that it failed', async () => {
  const { chat, tab, tabs, choice } = setup({ others: ['t2', 't3'] });
  await chat.choose(true);
  assert.equal(choice.chat, true);
  assert.deepEqual([...tabs.values()].map((each) => Boolean(each.immersive)), [true, true, true]);
  await chat.choose(false);
  assert.equal(choice.chat, false);
  assert.deepEqual([...tabs.values()].map((each) => Boolean(each.immersive)), [false, false, false]);
  assert.ok(tab);

  const failing = setup({ others: ['t2'], failing: ['maximize'] });
  await failing.chat.choose(true);
  assert.equal(names(failing.calls).filter((name) => name === 'box').length, 1);
});

test('a tab entering by itself that fails says nothing and stays in the workbench until a press', async () => {
  const { chat, tab, calls, state } = setup({ chat: true, page: chatOnly({ maximized: false, banner: false }) });
  await chat.follow(tab, () => {});
  assert.ok(!tab.immersive);
  assert.ok(!names(calls).includes('box'));
  state.page = chatOnly();
  calls.length = 0;
  await chat.follow(tab, () => {});
  assert.ok(!names(calls).includes('maximize'), 'still aside');
  await chat.choose(true);
  assert.ok(tab.immersive);
});

test('opening a file leaves only that tab in the workbench, until a press or a restart', async () => {
  const { chat, tab, tabs, watches, choice } = setup({ others: ['t2'] });
  await chat.choose(true);
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  const other = tabs.get('t2');
  assert.equal(tab.immersive, null);
  assert.ok(other.immersive);
  assert.equal(choice.chat, true);
  await chat.follow(tab, () => {});
  assert.ok(!tab.immersive);
  chat.forget(tab);
  await chat.follow(tab, () => {});
  assert.ok(tab.immersive, 'a new start follows the choice');
});

test('Restricted Mode does not leave a tab aside once the folder is trusted', async () => {
  const { chat, tab, state } = setup({ chat: true, page: chatOnly({ banner: true }) });
  await chat.follow(tab, () => {});
  assert.ok(!tab.immersive);
  state.page = chatOnly();
  await chat.follow(tab, () => {});
  assert.ok(tab.immersive);
});

test('a press never applies to a tab closed meanwhile', async () => {
  let release;
  const { chat, tab, tabs, calls } = setup({ gate: new Promise((resolve) => { release = resolve; }) });
  const done = [chat.choose(true), chat.choose(false), chat.choose(true)];
  await settle();
  tabs.clear();
  release();
  await Promise.all(done);
  assert.ok(!tab.immersive);
  assert.ok(!names(calls).includes('css'));
});

test('the cover of a starting tab waits for Chat only when Chat is chosen', () => {
  const { chat, tab } = setup();
  assert.equal(chat.hold(tab), null);
});

test('the cover comes off once the tab is in Chat, or will not be', async () => {
  const cases = {
    entered: ({ chat, tab }) => chat.follow(tab, () => {}),
    failed: ({ chat, tab }) => chat.follow(tab, () => {}),
    code: ({ chat }) => chat.choose(false),
    gone: ({ chat, tab }) => chat.forget(tab),
    blocked: () => {},
    limit: () => {},
  };
  for (const [name, act] of Object.entries(cases)) {
    const f = setup({ chat: true, failing: name === 'failed' ? ['maximize'] : [],
      blocked: name === 'blocked' ? Promise.resolve(true) : undefined, coverLimit: name === 'limit' ? 5 : 60000 });
    let off = false;
    const held = f.chat.hold(f.tab).then(() => { off = true; });
    if (name !== 'blocked') assert.equal(off, false, name);
    await act(f);
    await held;
    assert.equal(off, true, name);
  }
});

test('no cover for a tab that is already in Chat or aside', async () => {
  const entered = setup({ chat: true });
  await entered.chat.follow(entered.tab, () => {});
  assert.equal(entered.chat.hold(entered.tab), null);
  const aside = setup({ chat: true, failing: ['maximize'] });
  await aside.chat.follow(aside.tab, () => {});
  assert.equal(aside.chat.hold(aside.tab), null);
});

test('the script that watches a covered page finds the Restricted Mode banner', async () => {
  for (const [shown, expected] of [[true, true], [false, false]]) {
    const element = { checkVisibility: () => shown };
    const run = vm.runInNewContext(blockedScript(-1), { document: { querySelector: () => element }, Date, setTimeout });
    assert.equal(await run, expected);
  }
});

test('the helper maximizes and focuses the chat, restores, and keeps the side bar width until VS Code has saved that', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
  t.mock.timers.tick(5000);
  assert.deepEqual(await leftover(), { sidebar: 280 }, 'stopped before the restored layout was saved');
  assert.deepEqual(seen(), ['restoreAuxiliaryBar']);
  await setChatLayout(vscode, state, { maximized: true, sidebar: 300 });
  t.mock.timers.tick(60000);
  seen();
  assert.deepEqual(await leftover(), { sidebar: 300 }, 'maximized again meanwhile');
  t.mock.timers.tick(10000);
  seen();
  assert.deepEqual(await leftover(), { sidebar: null });
  assert.deepEqual(seen(), []);
});
