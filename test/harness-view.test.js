const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarnessView } = require('../src/window/harness-view');

function contents(name, log) {
  return {
    send: (...args) => log.push([`${name}:send`, ...args]),
    focus: () => log.push([`${name}:focus`]),
    isDestroyed: () => false,
  };
}

function setup({ tab = true, fallbackRepo, callHelper, canChat, view: chosenView, unreviewed, security, securityPending, layout, pair, visualizer = { sync() {}, command() {} }, load = async (repo) => ({ repo, record: {} }) } = {}) {
  const log = [];
  const view = (name) => ({ webContents: contents(name, log), setVisible: (on) => log.push([`${name}:visible`, on]) });
  const views = { win: {}, sidebar: view('sidebar'), harnessView: view('harness') };
  const active = tab ? { id: 't1', view: view('tab') } : null;
  const harness = createHarnessView({
    views: () => views, activeTab: () => active, showTabs: () => active?.view.setVisible(!harness.isOpen()),
    fallbackRepo, callHelper, canChat, view: chosenView, unreviewed, security, securityPending, layout, pair, visualizer, load, theme: () => ({ scheme: 'dark' }), changed: () => log.push(['changed']),
  });
  return { harness, log, views, active };
}

test('the header drops the account label when returning to a default tab', () => {
  const { active, harness, log } = setup();
  active.accountLabel = 'Codex · Work';
  harness.sync();
  assert.equal(harness.header().accountLabel, active.accountLabel);
  log.length = 0;
  delete active.accountLabel;
  harness.sync();
  const update = log.find(row => row[1] === 'harness:header');
  assert.ok(update);
  assert.equal(update[2].accountLabel, undefined);
});

test('opening shows the view over the tab in front, and another repository only changes what it shows', () => {
  const { harness, log } = setup();
  harness.open('C:\\repo');
  assert.deepEqual(log, [['tab:visible', false], ['harness:send', 'harness:header', harness.header()], ['harness:send', 'harness:show', 'C:\\repo'], ['harness:focus'], ['changed']]);
  assert.equal(harness.current(), 'C:\\repo');
  assert.equal(harness.isOpen(), true);
  log.length = 0;
  harness.open('C:\\other');
  assert.deepEqual(log, [['harness:send', 'harness:header', harness.header()], ['harness:send', 'harness:show', 'C:\\other'], ['harness:focus'], ['changed']]);
  // Nothing to open.
  log.length = 0;
  harness.open('');
  harness.open(null);
  assert.deepEqual(log, []);
});

test('closing brings the tab in front back with the focus, or the side bar without one', () => {
  const { harness, log } = setup();
  harness.close();
  assert.deepEqual(log, [['tab:focus']], 'Code returns focus to the workbench');
  harness.open('C:\\repo');
  log.length = 0;
  harness.close();
  assert.deepEqual(log, [['harness:send', 'harness:header', harness.header()], ['changed'], ['tab:visible', true], ['tab:focus']]);
  assert.equal(harness.current(), null);

  const empty = setup({ tab: false });
  empty.harness.open('C:\\repo');
  empty.log.length = 0;
  empty.harness.close();
  assert.deepEqual(empty.log, [['harness:send', 'harness:header', empty.harness.header()], ['changed'], ['sidebar:focus']]);
});

test('a tab chosen while the view is open takes its place', () => {
  const { harness, log } = setup();
  harness.tabActivated();
  assert.deepEqual(log, []);
  harness.open('C:\\repo');
  log.length = 0;
  harness.tabActivated();
  assert.deepEqual(log, [['harness:send', 'harness:header', harness.header()], ['changed']]);
  assert.equal(harness.isOpen(), false);
});

test('the page gets the data of the repository shown, unless it changed while that was read', async () => {
  let release;
  const { harness } = setup({ load: (repo) => new Promise((resolve) => { release = () => resolve({ repo }); }) });
  assert.equal(await harness.get(), null, 'nothing while closed');
  harness.open('C:\\repo');
  const first = harness.get();
  release();
  const data = await first;
  assert.equal(data.repo, 'C:\\repo');
  assert.deepEqual(data.theme, { scheme: 'dark' });
  assert.equal(typeof data.now, 'number');
  const stale = harness.get();
  harness.open('C:\\other');
  release();
  assert.equal(await stale, null);
});

test('the theme goes to the page', () => {
  const { harness, log } = setup();
  harness.sendTheme({ scheme: 'light' });
  assert.deepEqual(log, [['harness:send', 'harness:theme', { scheme: 'light' }]]);
});

test('the switch prefers the active tab and still works without open tabs', () => {
  const { harness, active } = setup({ fallbackRepo: () => '/first' });
  active.repo = '/active';
  harness.openCurrent();
  assert.equal(harness.current(), '/active');
  const empty = setup({ tab: false, fallbackRepo: () => '/first' });
  assert.equal(empty.harness.header().visible, true);
  assert.equal(empty.harness.header().repo, null);
  empty.harness.openCurrent();
  assert.equal(empty.harness.current(), '/first');
});

test('the empty window keeps the latest startup message across reports and reloads', () => {
  const { harness, log } = setup({ tab: false, fallbackRepo: () => '/repo' });
  harness.showEmpty('Worktabs', 'Downloading', 0.4);
  assert.deepEqual(log.at(-1)[2].empty, { title: 'Worktabs', detail: 'Downloading', progress: 0.4 });
  harness.openCurrent();
  harness.showEmpty('Worktabs', 'Choose a worktree');
  assert.equal(harness.header().empty, null);
  harness.close();
  assert.equal(harness.header().empty.detail, 'Choose a worktree');
  log.length = 0;
  harness.sync(true);
  assert.equal(log[0][2].empty.detail, 'Choose a worktree');
  const { harness: active } = setup();
  active.showEmpty('Worktabs', 'Downloading');
  assert.equal(active.header().empty, null);
});

test('the header follows a late repository and host', () => {
  const { harness, active, log } = setup();
  assert.equal(harness.header().visible, false);
  active.repo = '/repo';
  active.branch = 'topic';
  harness.sync();
  assert.deepEqual(log[0][2], { visible: true, empty: null, startup: null, reveal: null, repo: '/repo', distro: '', mode: 'code', canGraph: true, chat: true, canChat: false, view: 'code', unreviewed: 0, canBrowse: false, canSecurity: false, securityPending: 0 });
  harness.sync();
  assert.equal(log.length, 1);
  active.branch = 'main';
  harness.sync();
  assert.equal(log.length, 1);
  for (const distro of ['Ubuntu', 'Debian']) {
    active.folder = '//wsl.localhost/' + distro + '/home/test/repo';
    harness.sync();
    assert.equal(log.at(-1)[2].distro, distro);
  }
  harness.open('/other');
  harness.sync(true);
  assert.deepEqual(log.at(-1), ['harness:send', 'harness:show', '/other']);
});

test('open only a file of the current design in the worktree it came from', async () => {
  const file = '.claude/skills/check/SKILL.md';
  const nodes = [
    { scope: 'repo', file }, { scope: 'local', key: 'CLAUDE.local.md' },
    { scope: 'user', file: '.claude/settings.json' },
    ...['../outside', '~/other', '/absolute', 'C:/other', 'a\\b'].map((key) => ({ scope: 'repo', key })),
  ];
  const calls = [];
  let ok = false;
  const { harness, active } = setup({
    load: async (repo, base) => ({ repo, base, design: { nodes } }),
    callHelper: async (...args) => { calls.push(args); return ok; },
  });
  Object.assign(active, { repo: '/repo', root: '/topic', folder: '/topic' });
  harness.open('/repo');
  const first = await harness.get();
  assert.deepEqual(first.files, [file, 'CLAUDE.local.md']);
  assert.equal(first.base, '/topic');
  assert.equal(await harness.openFile(first.revision, 'other.md'), false);
  harness.open('/other');
  assert.deepEqual((await harness.get()).files, []);
  harness.open('/repo');
  const next = await harness.get();
  assert.equal(await harness.openFile(first.revision, file), false);
  assert.deepEqual(calls, []);
  assert.equal(await harness.openFile(next.revision, file), false);
  assert.equal(harness.isOpen(), true);
  assert.deepEqual(calls[0], ['t1', '/harness-file', { root: '/topic', file }]);
  ok = true;
  assert.equal(await harness.openFile(next.revision, file), true);
  assert.equal(harness.isOpen(), false);
});

test('an editor reply cannot dismiss a newer report', async () => {
  const { harness, active } = setup({
    load: async () => ({ design: { nodes: [{ scope: 'repo', key: 'AGENTS.md' }] } }),
    callHelper: async () => true,
  });
  Object.assign(active, { repo: '/repo', folder: '/repo' });
  harness.open('/repo');
  const { revision } = await harness.get();
  const opening = harness.openFile(revision, 'AGENTS.md');
  harness.open('/other');
  assert.equal(await opening, false);
  assert.equal(harness.current(), '/other');
});

test('losing the viewer repository returns to Code and rejects late viewer commands', () => {
  const { harness, active, log } = setup({ visualizer: { sync() {}, command: assert.fail } });
  active.repo = '/repo';
  harness.graphCommand({ type: 'show' });
  active.repo = null;
  harness.sync();
  assert.equal(harness.header().mode, 'code');
  assert.deepEqual(log.filter(([what]) => what === 'tab:visible'), [['tab:visible', false], ['tab:visible', true]]);
  harness.graphCommand({ type: 'web', tool: 'office' });
});

test('Visualizer covers Code independently of the repository report and shows the local host', async () => {
  const commands = [];
  const visualizer = { sync: () => {}, command: (msg) => commands.push(msg) };
  const { harness, active, log } = setup({ visualizer, load: assert.fail });
  Object.assign(active, { repo: '/repo', folder: '/worktree', branch: 'topic' });
  harness.graphCommand({ type: 'stop' });
  assert.deepEqual(commands, []);
  harness.graphCommand({ type: 'show' });
  assert.deepEqual(harness.header(), { visible: true, empty: null, startup: null, reveal: null, mode: 'viewer', canGraph: true, chat: true, canChat: false, view: 'code', unreviewed: 0, repo: '/repo', distro: '', canBrowse: false, canSecurity: false, securityPending: 0 });
  assert.equal(harness.current(), null);
  assert.equal(await harness.get(), null);
  harness.graphCommand({ type: 'stop' });
  assert.deepEqual(commands, [{ type: 'stop' }]);
  harness.open('/other');
  assert.equal(harness.header().mode, 'harness');
  assert.equal(harness.current(), '/other');
  harness.graphCommand({ type: 'show' });
  assert.equal(harness.header().repo, '/repo');
  assert.equal(log.filter(([what]) => what === 'tab:visible').length, 1);
  harness.close();
  assert.equal(harness.isOpen(), false);
  assert.deepEqual(log.slice(-2), [['tab:visible', true], ['tab:focus']]);
  const empty = setup({ tab: false, visualizer });
  empty.harness.graphCommand({ type: 'show' });
  assert.equal(empty.harness.isOpen(), false);
});

test('only the active workbench shows startup and dropping its last reveal clears the header', () => {
  const { active, harness, log } = setup();
  active.startup = { since: 1 };
  active.revealStatus = { id: 'pending' };
  harness.sync();
  assert.equal(harness.header().startup.since, 1);
  harness.open('/repo');
  assert.equal(harness.header().startup, null);
  assert.equal(harness.header().reveal, null);
  active.startup = null;
  harness.close();
  assert.equal(harness.header().reveal.id, 'pending');
  log.length = 0;
  active.revealStatus = null;
  harness.sync();
  harness.sync();
  assert.deepEqual(log, [['harness:send', 'harness:header', harness.header()]]);
  assert.equal(harness.header().reveal, null);
});

test('the Security view covers the whole app', async () => {
  const off = setup();
  off.harness.openSecurity();
  assert.equal(off.harness.isOpen(), false);
  const { harness, active, log } = setup({ security: true, load: assert.fail });
  Object.assign(active, { repo: '/repo', folder: '/repo' });
  assert.equal(harness.header().canSecurity, true);
  harness.openSecurity();
  assert.equal(harness.header().mode, 'security');
  assert.equal(harness.current(), null);
  assert.equal(await harness.get(), null);
  assert.deepEqual(log.filter(([what]) => what === 'tab:visible'), [['tab:visible', false]]);
  harness.close();
  assert.equal(harness.header().mode, 'code');
  assert.deepEqual(log.filter(([what]) => what === 'tab:visible'), [['tab:visible', false], ['tab:visible', true]]);
});

test('the Security view takes the whole tab area beside the side bar, from Code and from Home', () => {
  const layouts = [];
  const { harness, active } = setup({ security: true, layout: () => layouts.push(harness.header().mode) });
  Object.assign(active, { repo: '/repo', folder: '/repo' });
  harness.sync();
  layouts.length = 0;
  harness.openSecurity();
  assert.equal(harness.isHome(), false);
  harness.openCurrent();
  assert.equal(harness.isHome(), true);
  harness.openSecurity();
  harness.close();
  assert.equal(harness.header().mode, 'code');
  assert.deepEqual(layouts, ['security', 'harness', 'security', 'code']);
});

test('the Security button counts the approvals waiting, only where the view exists', () => {
  const waiting = { count: 2 };
  const { harness } = setup({ security: true, securityPending: () => waiting.count });
  assert.equal(harness.header().securityPending, 2);
  waiting.count = 0;
  assert.equal(harness.header().securityPending, 0);
  assert.equal(setup({ securityPending: () => 3 }).harness.header().securityPending, 0);
});

test('the header says whether the tab in front can show its chat alone, and does', () => {
  let ready = false;
  const { harness, active, log } = setup({ canChat: () => ready });
  harness.sync();
  ready = true;
  harness.sync();
  active.immersive = { insets: {} };
  harness.sync();
  assert.deepEqual(log.map(([, , { chat, canChat, view }]) => [chat, canChat, view]),
    [[true, false, 'code'], [true, true, 'code'], [true, true, 'chat']]);
  assert.equal(setup({ tab: false }).harness.header().chat, false);
});

test('the header shows the chosen view, also while a tab that starts in it is covered', () => {
  for (const chosen of ['chat', 'review', 'code']) {
    const { harness, active } = setup({ view: () => chosen, unreviewed: () => 3 });
    active.startup = { since: 1, step: 1, stage: { phase: 'chat' }, history: [] };
    assert.equal(harness.header().view, chosen);
    active.startup = null;
    // A tab in the workbench although Chat is chosen shows as Code.
    assert.equal(harness.header().view, chosen === 'chat' ? 'code' : chosen);
    assert.equal(harness.header().unreviewed, 3);
  }
});

test('beside another tab the header shows the chosen view, and the number of the tab with the code', () => {
  const beside = { id: 'code' };
  const state = { shown: {}, code: beside };
  const { harness, active } = setup({ view: () => 'review', unreviewed: (tab) => (tab === beside ? 2 : 9), pair: { shown: () => state.shown, code: () => state.code } });
  active.immersive = { insets: {} };
  assert.deepEqual([harness.header().view, harness.header().unreviewed], ['review', 2]);
  // In Chat the worktree's tab may not be open yet.
  Object.assign(state, { shown: null, code: undefined });
  assert.deepEqual([harness.header().view, harness.header().unreviewed], ['chat', 0]);
});
