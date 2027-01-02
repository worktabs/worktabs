const assert = require('node:assert/strict');
const test = require('node:test');
const { createViewState, windowTitle } = require('../src/window/view-state');
const { AccountUsage } = require('../src/agents/usage-accounts');

test('windowTitle counts the conversations waiting and working', () => {
  assert.equal(windowTitle({ waiting: 0, working: 0 }), 'Worktabs');
  assert.equal(windowTitle({ waiting: 2, working: 0 }), 'Worktabs (Waiting for input 2)');
  assert.equal(windowTitle({ waiting: 1, working: 3 }), 'Worktabs (Waiting for input 1, Working 3)');
});

function setup({ agents = ['claude'], win = true, updates = {} } = {}) {
  const tab = { id: 't1', name: 'app', branch: 'main', repo: '/src/app', folder: '/src/app', server: 'running', error: null, provider: 'codex' };
  const lifecycle = { order: ['t1'], tabs: new Map([['t1', tab]]), activeId: 't1', ports: { port: () => 5001 } };
  const sessions = {
    tabState: () => 'working',
    hasUnread: () => true,
    displayRows: () => [{ id: 's1', agent: 'claude' }, { id: 's2', agent: 'codex' }],
    inState: (state) => (state === 'working' ? [{ id: 's1' }] : []),
  };
  const sent = [];
  const header = [];
  const views = {
    harnessView: { webContents: { isDestroyed: () => false, send: (...args) => header.push(args) } },
    win: win ? { isDestroyed: () => false, setTitle: (title) => sent.push(['title', title]) } : null,
    sidebar: { webContents: { isDestroyed: () => false, send: (channel) => sent.push([channel]) } },
  };
  let scheduled = null;
  const state = createViewState({
    lifecycle, sessions, tabAgent: (t) => t.provider, update: () => ({ status: 'none' }),
    removing: new Set(['/src/old']), cloning: new Set(), repoUsed: () => ({ '/src/app': 1 }), repoPrompted: () => ({ '/src/app': 2 }), agents: () => agents,
    accountUsage: new AccountUsage({ trackers: { claude: { providerView: () => ({ provider: 'claude' }) },
      codex: { providerView: () => ({ provider: 'codex' }) } } }),
    shown: (t) => (t === tab ? ['s2'] : []),
    ...updates, theme: () => null, views: () => views, schedule: (fn) => { scheduled = fn; },
  });
  return { state, tab, sent, header, sessions, run: () => { const fn = scheduled; scheduled = null; fn(); }, pending: () => Boolean(scheduled) };
}

test('the sidebar can group a restored tab while Git is pending or unavailable', () => {
  const { state, tab } = setup();
  tab.sidebarRepo = tab.folder;
  for (const repo of [undefined, null]) {
    tab.repo = repo;
    assert.equal(state.viewState().tabs[0].repo, tab.sidebarRepo);
    assert.equal(tab.repo, repo);
  }
  delete tab.sidebarRepo;
  assert.equal(state.viewState().tabs[0].repo, null);
});

test('Settings takes both cards and closing it restores live progress without touching either updater', () => {
  const messages = [];
  const page = { isDestroyed: () => false, send: (...args) => messages.push(args) };
  let settings = null;
  let appUpdate = { status: 'available', version: '1.2.0' };
  let update = { status: 'preparing', progress: 0.2 };
  const { state, run } = setup({ updates: {
    settingsPage: () => settings, update: () => update, appUpdate: () => appUpdate,
  } });
  const send = () => { state.push(); run(); };
  assert.equal(state.viewState().appUpdate, appUpdate);
  settings = page;
  send();
  send();
  assert.deepEqual(messages, [['settings:updates', { update, appUpdate }]]);
  assert.equal(state.viewState().update.status, 'none');
  assert.equal(state.viewState().appUpdate.status, 'none');
  appUpdate = { status: 'downloading', progress: 0.5 };
  update = { status: 'waiting', busy: ['dirty'] };
  send();
  assert.deepEqual(messages[1], ['settings:updates', { update, appUpdate }]);
  settings = null;
  send();
  assert.equal(messages.length, 2);
  assert.equal(state.viewState().update, update);
  assert.equal(state.viewState().appUpdate, appUpdate);
  settings = page;
  send();
  assert.deepEqual(messages[2], ['settings:updates', state.updates()]);
});

test('the title bar receives the conversation counts only when they change', () => {
  const { state, sessions, header, run } = setup();
  state.push();
  run();
  state.push();
  run();
  sessions.inState = () => [];
  state.push();
  run();
  assert.deepEqual(header, [
    ['header:counts', { waiting: 0, working: 1 }],
    ['header:counts', { waiting: 0, working: 0 }],
  ]);
});

test('viewState describes each tab and the usage of the agents turned on', () => {
  const view = setup().state.viewState();
  assert.deepEqual(view.tabs[0], {
    id: 't1', name: 'app', branch: 'main', repo: '/src/app', folder: '/src/app', server: 'running', port: 5001, error: null,
    agent: 'working', provider: 'codex', unread: true,
    conversations: [{ id: 's1', agent: 'claude', shown: false }, { id: 's2', agent: 'codex', shown: true }], active: true,
  });
  assert.deepEqual(view.removing, ['/src/old']);
  assert.deepEqual([view.repoUsed, view.repoPrompted], [{ '/src/app': 1 }, { '/src/app': 2 }]);
  assert.deepEqual(view.usage, [{ provider: 'claude', agent: 'claude', name: 'Claude' }]);
  assert.deepEqual(view.counts, { waiting: 0, working: 1 });
  const codexOnly = setup({ agents: ['codex'] }).state.viewState();
  assert.deepEqual(codexOnly.usage, [{ provider: 'codex', agent: 'codex', name: 'Codex' }]);
  // The extensions that could not be installed go to the side bar's card.
  assert.deepEqual(view.installFailures, []);
  const failures = [{ id: 'golang.go', target: 'win32-x64', local: true }];
  assert.deepEqual(setup({ updates: { installFailures: () => failures } }).state.viewState().installFailures, failures);
});

test('pushes in a burst go once, with the title, and none without a window', () => {
  const { state, sent, run, pending } = setup();
  state.push();
  state.push();
  run();
  assert.equal(pending(), false);
  assert.deepEqual(sent, [['tabs:update'], ['title', 'Worktabs (Working 1)']]);
  const closed = setup({ win: false });
  closed.state.push();
  closed.run();
  assert.deepEqual(closed.sent, []);
});

test('only a conversation with pull requests carries them, as they are known', () => {
  const asked = [];
  const { state, tab, sessions } = setup({ updates: { pulls: (...args) => { asked.push(args); return [{ number: 1 }]; } } });
  sessions.displayRows = () => [{ id: 's1', agent: 'claude', pullUrls: ['https://github.com/octo/app/pull/1'] }, { id: 's2', agent: 'codex' }];
  const [first, second] = state.viewState().tabs[0].conversations;
  assert.deepEqual([first.pulls, first.pullUrls, 'pulls' in second], [[{ number: 1 }], undefined, false]);
  assert.deepEqual(asked, [[tab, ['https://github.com/octo/app/pull/1']]]);
});

test('an orphaned linked tab stays reachable outside its project after a successful Git read', () => {
  const { state, tab } = setup();
  const repo = '/src/app';
  Object.assign(tab, { folder: '/src/work/sub', repo, root: '/src/work', linkedWorktree: true });
  const group = () => state.viewState().tabs[0].repo;
  assert.equal(group(), repo);
  const listed = [{ path: repo, main: true }, { path: tab.root }];
  state.refreshed(repo, listed);
  assert.equal(group(), repo);
  listed[1].missing = true;
  state.refreshed(repo, listed);
  assert.equal(group(), null);
  listed.pop();
  state.refreshed(repo, listed);
  assert.equal(group(), null);
  state.refreshed(repo, [...listed, { path: tab.root }]);
  assert.equal(group(), repo);
  assert.equal(tab.repo, repo);
  Object.assign(tab, { folder: '/src/app/sub', root: repo, linkedWorktree: false });
  state.refreshed(repo, listed);
  assert.equal(group(), repo);
});
