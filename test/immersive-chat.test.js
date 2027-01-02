const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { COVER_LIMIT_MS, PAGE_STATE_SCRIPT, blockedScript, createImmersiveChat, immersiveCss, watchScript } = require('../src/conversations/immersive-chat');
const { PANEL_WIDTHS_SCRIPT } = require('../src/conversations/panel-widths');
const { SECONDARY_VIEW_SCRIPT } = require('../src/conversations/secondary-sidebar');
const { setChatLayout } = require('../helper-extension/chat-layout');

const { WEBVIEW_FRAME } = require('../src/conversations/chat-frames');
const { CHAT_FILE_LINKS, EDITOR_FILE_SCRIPT } = require('../src/conversations/chat-file-links');
const { runCheckOf } = require('./support');

const CLAUDE = 'workbench.view.extension.claude-sidebar-secondary';
const CODEX = 'workbench.view.extension.codexSecondaryViewContainer';
const chatOnly = (changes = {}) => ({ banner: false, maximized: true, insets: { left: 52, top: 35, right: 4, bottom: 32 }, ratio: 1, ...changes });
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A tab whose page answers with `page` and `view`; `watches` holds the watcher's open promises.
// `others`: more tabs like it, sharing the choice.
function setup({ chatRequest, supportsChat, active = undefined, customEditor = () => false, switchWidth, view = CLAUDE, page = chatOnly(), zoom = 1, failing = [], gate = null, leftover = null,
  others = [], chat: chosen = false, blocked = new Promise(() => {}), coverLimit } = {}) {
  const calls = [];
  const choice = { view: chosen ? 'chat' : 'code' };
  const watches = [];
  const state = { view, page };
  const contents = {
    isDestroyed: () => false,
    getZoomFactor: () => zoom,
    executeJavaScript(js) {
      if (js === blockedScript(coverLimit ?? COVER_LIMIT_MS)) return blocked;
      if (js === SECONDARY_VIEW_SCRIPT) return Promise.resolve(state.view);
      if (js === PAGE_STATE_SCRIPT) return Promise.resolve(state.page);
      if (js === PANEL_WIDTHS_SCRIPT) return Promise.resolve({ sidebar: 300, chat: 330 });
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
    tabs, runCheck: runCheckOf(tabs, runs), helpers, chatRequest, supportsChat, switchWidth, tabAgent: () => 'codex',
    async callHelper(id, route, body, options) {
      if (route === '/active-custom-editor' && options?.result) return customEditor();
      // Review's side of these presses is in review.test.js.
      if (route === '/review-layout') return true;
      const what = route === '/chat-layout' ? (body.maximized ? 'maximize' : body.leftover ? 'leftover' : 'restore') : `show ${body.agent}`;
      calls.push(what === 'maximize' ? [what, body.sidebar] : [what]);
      if (gate && what === 'maximize') await (typeof gate === 'function' ? gate(id) : gate);
      return what === 'leftover' ? { sidebar: leftover } : !failing.includes(what);
    },
    seedWidths: async () => calls.push(['seed']), suggestWidths: (widths) => calls.push(['suggest', widths]),
    layout: () => calls.push(['layout', tab.immersive?.insets.top ?? null]),
    changed: () => calls.push(['changed']),
    messageBox: (options) => calls.push(['box', options.type]),
    chosen: () => choice.view, keep: (value) => { choice.view = value; },
    inFront: (of) => of === (active?.() ?? tab), inView: (of) => of === (active?.() ?? tab), coverLimit, count: { read: () => async () => {}, refresh() {}, unreviewed: () => 0 },
  });
  // The immersive chat as the person's presses do it, for this tab alone.
  // What the press publishes at once, before any tab has followed, is left out of `calls`.
  const pressed = (value) => () => {
    const at = calls.length;
    const done = chat.choose(value ? 'chat' : 'code');
    calls.splice(at);
    return done;
  };
  const press = { enter: pressed(true), leave: pressed(false) };
  return { chat: { ...chat, ...press }, tab, tabs, runs, helpers, calls, watches, state, choice };
}

const names = (calls) => calls.map(([name]) => name);
// Fires the short delays between reads at once. Longer timers are time limits and must not fire.
const skipPolling = (t) => t.mock.method(globalThis, 'setTimeout', (done, ms) => { if (ms <= 100) queueMicrotask(done); });

test('entering keeps the chat shown, maximizes it and covers the rest; leaving restores', async () => {
  const { chat, tab, calls, watches } = setup({ view: CODEX });
  await chat.enter(tab);
  assert.deepEqual(names(calls), ['maximize', 'css', 'layout', 'changed']);
  assert.deepEqual(tab.immersive, { insets: { left: 52, top: 35, right: 4, bottom: 32 } });
  assert.deepEqual(calls[0], ['maximize', 300], 'the helper keeps the side bar width');
  assert.equal(watches.length, 1);
  await chat.enter(tab);
  assert.equal(calls.length, 4, 'entering again does nothing');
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
    assert.deepEqual(names(calls).slice(0, 2), ['show codex', 'maximize']);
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
  assert.deepEqual(names(calls), ['maximize', 'restore']);
});

test('an answer after the tab closed, restarted or was forgotten changes nothing', async () => {
  for (const gone of ['close', 'reopen', 'restart', 'forget']) {
    let release;
    const { chat, tab, tabs, runs, calls } = setup({ gate: new Promise((resolve) => { release = resolve; }) });
    const entering = chat.enter(tab);
    await settle();
    if (gone === 'close') tabs.clear();
    else if (gone === 'reopen') tabs.set('t1', { ...tab });
    else if (gone === 'restart') runs.set('t1', {});
    else chat.forget(tab);
    release();
    await entering;
    assert.equal(tab.immersive, undefined, gone);
    assert.deepEqual(names(calls), ['maximize'], gone);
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
  assert.deepEqual(names(calls), ['leftover', 'suggest', 'start', 'seed']);

  const clean = setup();
  await clean.chat.follow(clean.tab, () => {});
  assert.deepEqual(clean.calls, [['leftover'], ['seed']]);
});

test('a tab that registers in Chat is restored, then sized, then entered', async () => {
  let sized;
  const { chat, tab, calls } = setup({ chat: true, leftover: 280 });
  const following = chat.follow(tab, (done) => new Promise(() => { sized = done; calls.push(['start']); }));
  await settle();
  assert.deepEqual(names(calls), ['leftover', 'suggest', 'start'], 'the editor stays while the chat is sized');
  sized();
  await following;
  assert.deepEqual(names(calls).slice(3, 5), ['seed', 'maximize']);
  assert.ok(tab.immersive);
  calls.length = 0;
  await chat.follow(tab, () => {});
  assert.deepEqual(names(calls), ['seed'], 'an extension host that restarts leaves the immersive chat alone');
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
      calls.push(['capture', choice.view]);
      return () => calls.push(['resize', next]);
    },
  });
  const entering = chat.choose('chat');
  await settle();
  assert.deepEqual(calls[0], ['capture', 'code']);
  assert.equal(names(calls).filter((name) => name === 'maximize').length, 2);
  assert.ok(!names(calls).includes('resize'));
  release();
  await entering;
  assert.deepEqual(calls.at(-1), ['resize', 'chat']);
  calls.length = 0;
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.ok(!names(calls).includes('resize'), 'opening a file keeps the window width');
  calls.length = 0;
  await chat.choose('code');
  assert.deepEqual(calls.slice(0, 2), [['capture', 'chat'], ['resize', 'code']]);
  assert.ok(names(calls).includes('restore'));
});

test('Code supersedes an unfinished Chat press without a late width change', async () => {
  let release;
  const sizes = [];
  const { chat } = setup({ gate: new Promise((resolve) => { release = resolve; }),
    switchWidth: (next) => () => sizes.push(next) });
  const first = chat.choose('chat');
  await settle();
  const second = chat.choose('code');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(sizes, ['code']);
});

test('a tab that does not answer holds the Chat width only for a moment, and still follows once it answers (#755)', async (t) => {
  for (const stuck of ['hidden', 't1']) await t.test(stuck === 't1' ? 'the tab in front' : 'a hidden tab', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let answer;
    const sizes = [];
    const { chat, tabs } = setup({ others: ['hidden'], switchWidth: (next) => () => sizes.push(next),
      gate: (id) => id === stuck && new Promise((resolve) => { answer = resolve; }) });
    let pressed = false;
    const entering = chat.choose('chat').then(() => { pressed = true; });
    await settle();
    assert.deepEqual([sizes, pressed], [[], false], 'a tab that answers soon is waited for');
    // Longer in front, where the person sees the workbench until the chat covers it.
    const wait = stuck === 't1' ? 3000 : 500;
    t.mock.timers.tick(wait - 1);
    await settle();
    assert.deepEqual(sizes, []);
    t.mock.timers.tick(1);
    await settle();
    if (stuck === 't1') t.mock.timers.tick(500);
    await entering;
    assert.deepEqual(sizes, ['chat']);
    assert.equal(tabs.get(stuck).immersive, undefined);
    answer();
    await settle();
    assert.ok(tabs.get(stuck).immersive);
    assert.deepEqual(sizes, ['chat']);
  });
});

test('Code pressed while Chat waits for another tab keeps its width', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sizes = [];
  const { chat } = setup({ others: ['hidden'], switchWidth: (next) => () => sizes.push(next),
    gate: (id) => id === 'hidden' && new Promise(() => {}) });
  void chat.choose('chat');
  await settle();
  void chat.choose('code');
  t.mock.timers.tick(10000);
  await settle();
  assert.deepEqual(sizes, ['code']);
});

test('one press applies to every running tab, and only the tab in front says that it failed', async () => {
  const { chat, tab, tabs, choice } = setup({ others: ['t2', 't3'] });
  await chat.choose('chat');
  assert.equal(choice.view, 'chat');
  assert.deepEqual([...tabs.values()].map((each) => Boolean(each.immersive)), [true, true, true]);
  await chat.choose('code');
  assert.equal(choice.view, 'code');
  assert.deepEqual([...tabs.values()].map((each) => Boolean(each.immersive)), [false, false, false]);
  assert.ok(tab);

  const failing = setup({ others: ['t2'], failing: ['maximize'] });
  await failing.chat.choose('chat');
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
  await chat.choose('chat');
  assert.ok(tab.immersive);
});

function frameLink(tab, { target = 'file:///repo/src/index.js#L20', text = 'link', editor = 'vscode-remote://localhost/repo/src/index.js',
  agent = 'openai.chatgpt', trusted = true, focused = true, activated = Date.now(), gate, initial } = {}) {
  const contents = tab.view.webContents;
  let click;
  const window = { document: { hasFocus: () => focused }, addEventListener(name, listener) { if (name === 'click') click = listener; } };
  const context = vm.createContext({ window, Date: { now: () => activated } });
  vm.runInContext(CHAT_FILE_LINKS, context);
  const attrs = agent === 'openai.chatgpt' ? { 'data-file-reference': '', 'data-markdown-copy-text': target } : { href: target };
  const element = { textContent: text, hasAttribute: (name) => Object.hasOwn(attrs, name), getAttribute: (name) => attrs[name] };
  click({ isTrusted: trusted, target: { closest: () => element }, button: 0 });
  const base = 'http://localhost' + WEBVIEW_FRAME;
  const frame = { url: base + 'fake.html', parent: { url: base + 'index.html?extensionId=' + agent },
    async executeJavaScript(js) { await gate; return vm.runInContext(js, context); } };
  contents.mainFrame = { framesInSubtree: [frame] };
  const run = contents.executeJavaScript;
  contents.getURL = () => 'http://localhost/?folder=/repo';
  contents.executeJavaScript = (js) => {
    if (js !== EDITOR_FILE_SCRIPT) return run(js);
    const path = initial === undefined ? editor : initial;
    initial = undefined;
    const document = { querySelectorAll: () => [
      { checkVisibility: () => false, getAttribute: () => 'file:///repo/hidden.js' },
      { checkVisibility: () => true, getAttribute: () => path },
    ] };
    return Promise.resolve(vm.runInNewContext(js, { document }));
  };
}

test('Codex Settings in the active editor chooses Code and restores its width', async () => {
  for (const background of [false, true]) {
    const widths = [];
    const { chat, tab, choice, watches } = setup({ others: ['other'], switchWidth: next => () => widths.push(next) });
    await chat.choose('chat');
    watches[background ? 1 : 0].resolve(chatOnly({ maximized: false, codexSettings: true }));
    await settle();
    assert.equal(choice.view, background ? 'chat' : 'code');
    assert.deepEqual(widths, background ? ['chat'] : ['chat', 'code']);
    assert.equal(Boolean(tab.immersive), background);
  }
});

test('following a chat file link chooses Code for all tabs and restores its width', async () => {
  for (const options of [
    { agent: 'anthropic.claude-code', target: 'src/index.js:20' },
    { target: 'index.js:3:5-7:6', editor: 'file:///repo/index.js' },
    { target: 'src/index.js:3-7' },
    { target: 'src/C#/Program.cs:20', editor: 'file:///repo/src/C%23/Program.cs' },
    { target: 'src/100%coverage.js:20', editor: 'vscode-remote://localhost/repo/src/100%25coverage.js' },
    { target: 'src/a?b%20.js:4:5', editor: 'file:///repo/src/a%3Fb%2520.js' },
    { agent: 'anthropic.claude-code', target: 'src/C%23/hello%20world.js#L20', editor: 'file:///repo/src/C%23/hello%20world.js' },
    { agent: 'openai.chatgpt', target: 'C:\\repo\\lib\\hello world.js:3:1', editor: 'vscode-remote://host/c%3A/repo/lib/hello%20world.js' },
    {},
  ]) {
    const widths = [];
    const { chat, tab, tabs, choice, watches } = setup({ others: ['other'], switchWidth: (next) => () => widths.push(next) });
    await chat.choose('chat');
    frameLink(tab, options);
    watches[0].resolve(chatOnly({ maximized: false }));
    await settle();
    assert.equal(choice.view, 'code');
    assert.deepEqual(widths, ['chat', 'code']);
    assert.ok(!tab.immersive && !tabs.get('other').immersive);
    await chat.choose('chat');
    assert.deepEqual(widths, ['chat', 'code', 'chat']);
  }
});

test('a link in the redirected Antigravity chat restores Code only for its verified hub', async () => {
  const { hubs } = require('../src/tabs/antigravity-hub');
  for (const verified of [true, false]) {
    const { chat, tab, choice, watches } = setup();
    await chat.choose('chat');
    frameLink(tab, { agent: 'google.google-antigravity' });
    const [frame] = tab.view.webContents.mainFrame.framesInSubtree;
    frame.url = 'http://localhost:5200/';
    hubs.set(frame.parent, verified ? 'http://localhost:5200' : 'http://localhost:5201');
    watches[0].resolve(chatOnly({ maximized: false }));
    await settle();
    assert.equal(choice.view, verified ? 'code' : 'chat');
  }
});

// Claude Code's tool rows (Read, Edit, Write) link to "#!" and open the file by script.
test('a file named in a Claude Code tool row restores Code width, as text and as an image', async () => {
  for (const { customEditor, ...options } of [
    { text: 'index.js' },
    { text: 'src/index.js' },
    { text: 'src\\Index.js', editor: 'file:///c%3A/repo/src/Index.js' },
    { text: '100%20.js', editor: 'file:///repo/100%2520.js' },
    { text: 'all-1400.png', editor: null, customEditor: () => 'file:///c%3A/temp/bar/all-1400.png' },
  ]) {
    const widths = [];
    const { chat, tab, choice, watches } = setup({ customEditor, switchWidth: (next) => () => widths.push(next) });
    await chat.choose('chat');
    frameLink(tab, { agent: 'anthropic.claude-code', target: '#!', ...options });
    watches[0].resolve(chatOnly({ maximized: false }));
    await settle();
    assert.equal(choice.view, 'code', options.text);
    assert.deepEqual(widths, ['chat', 'code'], options.text);
  }
});

test('a Claude Code action link or another file leaves the choice alone', async (t) => {
  skipPolling(t);
  for (const text of ['Retry', 'x.js', 'lib/index.js', '']) {
    const { chat, tab, choice, watches } = setup();
    await chat.choose('chat');
    frameLink(tab, { agent: 'anthropic.claude-code', target: '#!', text });
    watches[0].resolve(chatOnly({ maximized: false }));
    await settle();
    assert.equal(choice.view, 'chat', text);
  }
});

test('an image preview without a Monaco editor restores Code width once the linked file opens', async (t) => {
  skipPolling(t);
  const widths = [];
  const previews = [null, 'file:///c%3A/temp/idle.png'];
  const { chat, tab, watches } = setup({ customEditor: () => previews.shift(), switchWidth: (next) => () => widths.push(next) });
  await chat.choose('chat');
  frameLink(tab, { agent: 'anthropic.claude-code', target: 'file:///C:/Temp/idle.png', editor: null });
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.deepEqual(widths, ['chat', 'code']);
});

test('an unrelated, unavailable or late preview cannot switch the window to Code', async (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  skipPolling(t);
  for (const preview of ['file:///other/idle.png', false, 'file:///repo/idle.png']) {
    const customEditor = t.mock.fn(() => {
      if (preview === 'file:///repo/idle.png') now += 5000;
      return preview;
    });
    const { chat, tab, watches, choice } = setup({ customEditor });
    await chat.choose('chat');
    frameLink(tab, { target: 'idle.png', editor: null });
    watches[0].resolve(chatOnly({ maximized: false }));
    await settle();
    assert.equal(choice.view, 'chat');
    if (preview === false) assert.equal(customEditor.mock.callCount(), 1);
  }
});

test('a text editor appearing after a preview lookup times out cannot confirm a stale click', async (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  skipPolling(t);
  const { chat, tab, watches, choice } = setup({ customEditor: () => { now += 5000; return false; } });
  await chat.choose('chat');
  frameLink(tab, { initial: null });
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.equal(choice.view, 'chat');
});

test('a newer click in the other agent takes precedence over a failed link', async (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const { chat, tab, choice, watches } = setup();
  await chat.choose('chat');
  frameLink(tab, { target: '/repo/missing.js' });
  const [older] = tab.view.webContents.mainFrame.framesInSubtree;
  now++;
  frameLink(tab, { agent: 'anthropic.claude-code' });
  tab.view.webContents.mainFrame.framesInSubtree.unshift(older);
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.equal(choice.view, 'code');
});

test('wait for the linked model if the editor first shows its previous file', async (t) => {
  let retry;
  t.mock.method(globalThis, 'setTimeout', (done) => { retry = done; });
  const { chat, tab, choice, watches } = setup();
  await chat.choose('chat');
  frameLink(tab, { initial: 'file:///repo/old.js' });
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  assert.equal(choice.view, 'chat');
  retry();
  await settle();
  assert.equal(choice.view, 'code');
});

test('a reveal without a successful user file link only changes that tab', async (t) => {
  skipPolling(t);
  for (const options of [
    { target: 'https://example.org/repo/src/index.js' }, { trusted: false }, { focused: false },
    { agent: 'other.extension' }, { target: '/other/src/index.js' }, { activated: Date.now() - 30000 },
    { target: 'src/index.js#other' }, { target: 'src/%69ndex.js' },
    { target: 'file:///repo/%xx' }, { target: '/repo/hidden.js' }, { editor: null }, { background: true }, { banner: true },
  ]) {
    const { chat, tab, tabs, choice, watches } = setup({ others: ['other'] });
    await chat.choose('chat');
    frameLink(tab, options);
    watches[options.background ? 1 : 0].resolve(chatOnly({ maximized: false, banner: Boolean(options.banner) }));
    await settle();
    assert.equal(choice.view, 'chat', JSON.stringify(options));
    assert.ok(options.background ? tab.immersive : tabs.get('other').immersive);
  }
});

test('a late chat link confirmation does not override a new choice or follow a tab switch or restart', async () => {
  for (const action of ['press', 'activate', 'reopen', 'restart', 'forget']) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { chat, tab, tabs, watches, choice, runs } = setup();
    await chat.choose('chat');
    frameLink(tab, { gate });
    watches[0].resolve(chatOnly({ maximized: false }));
    await settle();
    if (action === 'press') await chat.choose('chat');
    if (action === 'activate') chat.activated();
    if (action === 'reopen') tabs.set(tab.id, { ...tab });
    if (action === 'restart') runs.set(tab.id, {});
    if (action === 'forget') chat.forget(tab);
    release();
    await settle();
    assert.equal(choice.view, 'chat', action);
    if (action === 'press') assert.ok(tab.immersive);
  }
});

test('opening a file another way leaves only that tab in the workbench, until a press or a restart', async () => {
  const { chat, tab, tabs, watches, choice } = setup({ others: ['t2'] });
  await chat.choose('chat');
  watches[0].resolve(chatOnly({ maximized: false }));
  await settle();
  const other = tabs.get('t2');
  assert.equal(tab.immersive, null);
  assert.ok(other.immersive);
  assert.equal(choice.view, 'chat');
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
  const done = [chat.choose('chat'), chat.choose('code'), chat.choose('chat')];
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
    code: ({ chat }) => chat.choose('code'),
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

test('hosted Chat measures the Linux workbench and returns to Code without inspecting the viewer', async () => {
  for (const view of [CODEX, CLAUDE]) {
    const actions = [];
    const chatRequest = async (tab, action) => {
      assert.equal(tab.id, 't1');
      actions.push(action);
      return { view, widths: { sidebar: 242 }, state: chatOnly(), cover: true }[action];
    };
    const { chat, tab, calls } = setup({ chatRequest });
    tab.view.webContents.executeJavaScript = assert.fail;
    await chat.enter();
    assert.deepEqual(tab.immersive?.insets, chatOnly().insets);
    assert.deepEqual(calls[0], ['maximize', 242]);
    assert.deepEqual(actions, ['view', 'widths', 'state', 'cover']);
    await chat.leave();
    assert.equal(tab.immersive, null);
    assert.equal(actions.at(-1), 'uncover');
    assert.deepEqual(calls.at(-1), ['restore']);
  }
});

test('a reconnect in Code removes the previous viewer’s hosted Chat styles', async () => {
  const actions = [];
  const { chat, tab } = setup({ chatRequest: async (_tab, action) => actions.push(action) });
  await chat.follow(tab, async () => {});
  assert.deepEqual(actions, ['uncover']);
});

test('the supervisor evaluates only the chat actions installed by the manager', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { EventEmitter } = require('node:events');
  const { tempDir } = require('./support');
  const { WslCodeServerManager } = require('../src/code-server/code-server-wsl');
  const dir = tempDir(t);
  const wsl = new EventEmitter();
  wsl.writeDirect = (file, contents) => fs.writeFileSync(path.join(dir, path.basename(file)), contents);
  wsl.startAgent = () => 1234;
  wsl.agent = { hookToken: 'test' };
  wsl.writeFile = () => {};
  const manager = new WslCodeServerManager({ wsl, distro: 'ssh:demo', hosted: true, persistent: true, hooks: {}, dataDir: dir });
  manager.home = '/home/me';
  await manager.startAgent('node');
  const { HostedEditor } = require(path.join(dir, 'ssh-hosted.js'));
  const browser = new HostedEditor({ bindPort: assert.fail, killTree: assert.fail });
  browser.sessionId = 'private';
  browser.call = (method, args) => {
    assert.equal(method, 'Runtime.evaluate');
    assert.deepEqual(args, { expression: PAGE_STATE_SCRIPT, returnByValue: true });
    return { result: { value: chatOnly() } };
  };
  assert.deepEqual(await browser.request({ type: 'chat', action: 'state', expression: 'document.cookie' }), chatOnly());
  for (const action of ['constructor', 'document.cookie', ['state']]) {
    await assert.rejects(browser.request({ type: 'chat', action }), /Invalid chat action/);
  }
});

test('Chat and Code keep working across local and hosted tab switches', async () => {
  let active;
  const actions = [];
  const { chat, tabs, tab, calls } = setup({
    others: ['ssh', 'legacy'], active: () => active,
    supportsChat: of => of.id !== 'legacy',
    chatRequest(of, action) {
      if (of.id !== 'ssh') return null;
      actions.push(action);
      return Promise.resolve({ view: CODEX, widths: { sidebar: 240 }, state: chatOnly(), cover: true }[action]);
    },
  });
  const ssh = tabs.get('ssh');
  const legacy = tabs.get('legacy');
  ssh.view.webContents = legacy.view.webContents = { isDestroyed: () => false, getZoomFactor: () => 1, executeJavaScript: assert.fail };
  assert.equal(chat.canEnter(legacy), false);
  for (const [from, to] of [[tab, ssh], [ssh, tab], [tab, ssh]]) {
    active = from;
    chat.activated(active);
    await chat.choose('chat');
    assert.ok(tab.immersive && ssh.immersive);
    active = to;
    chat.activated(active);
    assert.ok(active.immersive);
    await chat.choose('code');
    assert.equal(tab.immersive, null);
    assert.equal(ssh.immersive, null);
  }
  assert.equal(actions.filter(action => action === 'cover').length, 3);
  assert.equal(actions.filter(action => action === 'uncover').length, 3);
  assert.equal(names(calls).filter(name => name === 'restore').length, 6);
});

test('hosted Chat follows a stretched viewer even when the Linux viewport stays capped', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bar = { checkVisibility: () => true, getBoundingClientRect: () => ({ left: 52, top: 35, right: 2556, bottom: 1568 }) };
  const state = vm.runInNewContext(PAGE_STATE_SCRIPT, {
    document: { querySelector: selector => selector.endsWith('.auxiliarybar') ? bar : null },
    innerWidth: 2560, innerHeight: 1600, devicePixelRatio: 1,
  });
  const { chat, tab } = setup({
    zoom: 1.5,
    chatRequest: async (_, action) => ({ view: CODEX, widths: {}, state, cover: true })[action],
  });
  let bounds = { width: 2560, height: 2000 };
  tab.view.getBounds = () => bounds;
  await chat.enter();
  assert.deepEqual(tab.immersive.insets, { left: 52, top: 44, right: 4, bottom: 40 });
  bounds = { width: 3840, height: 1600 };
  t.mock.timers.tick(500);
  await settle();
  assert.deepEqual(tab.immersive.insets, { left: 78, top: 35, right: 6, bottom: 32 });
  await chat.leave();
});
