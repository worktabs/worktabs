const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createGithubView, githubHome } = require('../src/window/github-view');
const { createHarnessView } = require('../src/window/harness-view');

const url = 'https://github.com/worktabs/worktabs';
const issue = url + '/issues/213';

function setup(messageBox = assert.fail) {
  const session = new EventEmitter();
  session.setPermissionRequestHandler = (handle) => { session.request = handle; };
  session.setPermissionCheckHandler = (handle) => { session.check = handle; };
  const calls = [];
  const states = [];
  const github = createGithubView({
    create: (preferences) => {
      calls.push('create');
      const page = new EventEmitter();
      let visible = true;
      Object.assign(page, {
        session, preferences,
        setWindowOpenHandler: (open) => { page.open = open; },
        loadURL: async (value) => { page.url = value; calls.push(value); },
        getURL: () => page.url, isLoadingMainFrame: () => false,
        navigationHistory: {
          canGoBack: () => page.url !== url, canGoForward: () => false,
          goBack: () => calls.push('back'), goForward: assert.fail,
        },
        close: () => calls.push('close'), reload: () => calls.push('reload'), focus: () => calls.push('focus'),
      });
      return { webContents: page, setVisible: (value) => { visible = value; }, getVisible: () => visible };
    },
    send: (state) => states.push(state),
    remove: () => calls.push('remove'),
    openExternal: async (value) => calls.push(['external', value]),
    messageBox,
  });
  return { github, calls, states, session };
}

test('the in-app browser only accepts github.com repository addresses', () => {
  assert.equal(githubHome({ url }), url);
  assert.equal(githubHome({ url: 'https://github.com/my-org/.github' }), 'https://github.com/my-org/.github');
  assert.equal(githubHome(null), null);
  for (const value of ['https://github.example.org/a/b', 'https://github.com@evil.test/a/b', 'http://github.com/a/b', url + '?q=x', issue, 'https://github.com/o/..']) {
    assert.equal(githubHome({ url: value }), null);
  }
});

test('one isolated page survives switching views and resets on repository change', () => {
  const { github, calls, states, session } = setup();
  github.sync(url, false);
  assert.deepEqual(calls, []);
  github.sync(url, true);
  const page = github.view().webContents;
  assert.deepEqual(page.preferences, { partition: 'persist:worktabs-github', disableDialogs: true });
  assert.equal(session.check(), false);
  session.request(page, 'camera', (allowed) => assert.equal(allowed, false));
  page.url = issue;
  page.emit('did-navigate-in-page');
  assert.equal(states.at(-1).back, true);
  github.sync(url, false);
  github.command('home');
  github.sync(url, true);
  assert.equal(states.at(-1).address, issue);
  assert.deepEqual(calls, ['create', url]);
  github.command('external');
  github.command('back');
  github.command('forward');
  github.command('reload');
  github.command('home');
  assert.deepEqual(calls.filter((c) => c !== 'focus'), ['create', url, ['external', issue], 'back', 'reload', url]);
  github.sync(url + '-other', true);
  assert.deepEqual(calls.slice(-4), ['remove', 'close', 'create', url + '-other']);
  assert.equal(session.listenerCount('will-download'), 1);
  github.sync(null, false);
  assert.equal(github.view(), null);
});

test('navigation, redirects, popups and downloads cannot leave GitHub or launch another app', () => {
  const { github, calls, states, session } = setup();
  github.sync(url, true);
  const page = github.view().webContents;
  for (const event of ['will-navigate', 'will-redirect']) {
    page.emit(event, { isMainFrame: true, url: issue, preventDefault: assert.fail });
    for (const target of ['https://github.com.evil.test/', 'file:///tmp/a', 'http://github.com', 'https://x@github.com', 'https://github.com:444/', 'blob:https://github.com/test']) {
      let denied = false;
      page.emit(event, { isMainFrame: true, url: target, preventDefault: () => { denied = true; } });
      assert.equal(denied, true);
      assert.deepEqual(page.open({ url: target }), { action: 'deny' });
    }
  }
  let blocked = false;
  session.emit('will-download', { preventDefault: () => { blocked = true; } });
  assert.equal(blocked, true);
  assert.equal(states.at(-1).blocked, true);
  assert.deepEqual(calls, ['create', url]);
  assert.deepEqual(page.open({ url: issue }), { action: 'deny' });
  assert.equal(calls.at(-1), issue);
  page.emit('did-start-navigation', { isMainFrame: true });
  page.emit('did-fail-load', {}, -3, '', issue, true);
  assert.equal(states.at(-1).failed, false);
  page.emit('did-fail-load', {}, -105, '', issue, true);
  assert.equal(states.at(-1).failed, true);
});

test('social sign-in keeps the login form and opens settings only on request', async () => {
  for (const provider of ['google', 'apple']) {
    let answer;
    const prompts = [];
    const { github, calls, states } = setup((options) => {
      prompts.push(options);
      return new Promise((resolve) => { answer = resolve; });
    });
    github.sync(url, true);
    const page = github.view().webContents;
    page.url = 'https://github.com/login?return_to=%2Fworktabs%2Fworktabs';
    const target = 'https://github.com/sessions/social/' + provider + '/initiate';
    let prevented = false;
    page.emit('will-navigate', { isMainFrame: true, url: target, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(page.open({ url: target }), { action: 'deny' });
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].cancelId, 0);
    assert.deepEqual(calls, ['create', url]);
    answer({ response: 0 });
    await Promise.resolve();
    assert.deepEqual(calls, ['create', url, 'reload']);

    const providerURL = provider === 'google' ? 'https://accounts.google.com/' : 'https://appleid.apple.com/';
    assert.deepEqual(page.open({ url: providerURL }), { action: 'deny' });
    assert.equal(prompts.length, 2);
    answer({ response: 1 });
    await Promise.resolve();
    assert.deepEqual(calls.slice(3), ['reload', ['external', 'https://github.com/settings/security']]);
    assert.equal(states.at(-1).blocked, false);
    for (const path of ['/session', '/sessions/two-factor', '/login?passkey=true']) {
      page.emit('will-navigate', { isMainFrame: true, url: 'https://github.com' + path, preventDefault: assert.fail });
    }
  }
});

test('opening a sign-in page externally goes to the repository and discards login state', () => {
  const { github, calls } = setup();
  github.sync(url, true);
  const page = github.view().webContents;
  for (const path of ['/login?return_to=https://evil.test', '/session', '/sessions/social/google/initiate', '/sessions/two-factor']) {
    page.url = 'https://github.com' + path;
    github.command('external');
    assert.deepEqual(calls.at(-2), ['external', url]);
  }
});

test('switching repositories while sign-in help is open drops the answer', async () => {
  const { github, calls } = setup(async () => ({ response: 1 }));
  github.sync(url, true);
  github.view().webContents.open({ url: 'https://github.com/sessions/social/google/initiate' });
  github.sync(url + '-other', true);
  await Promise.resolve();
  assert.deepEqual(calls, ['create', url, 'remove', 'close', 'create', url + '-other']);
});

function setupHarness(options = {}) {
  const { github, calls, states } = setup();
  let remote;
  const tab = { repo: '/active', folder: '/active', view: { setVisible: (on) => calls.push(on), webContents: { focus: () => calls.push('code') } } };
  const harnessView = { webContents: { isDestroyed: () => false, send: () => {}, focus: () => {} } };
  const harness = createHarnessView({
    views: () => ({ win: {}, harnessView }), activeTab: () => tab, showTabs: () => tab.view.setVisible(!harness.isOpen()), github,
    visualizer: { sync() {}, command() {} },
    remote: (repo) => repo === tab.repo && remote, changed: () => {}, theme: () => null, load: assert.fail, ...options,
  });
  return { harness, github, calls, states, tab, setRemote: (value) => { remote = value; } };
}

test('GitHub follows the active tab even if a different report is open', () => {
  const { harness, github, calls, setRemote } = setupHarness();
  harness.githubCommand('show');
  assert.equal(harness.isOpen(), false);
  setRemote({ url });
  harness.sync();
  assert.equal(harness.header().canBrowse, true);
  harness.open('/elsewhere');
  harness.githubCommand('show');
  assert.equal(harness.current(), null);
  assert.equal(harness.header().mode, 'github');
  assert.equal(harness.isOpen(), true);
  assert.deepEqual(calls, [false, 'create', url, 'focus']);
  harness.close();
  assert.deepEqual(calls.slice(-2), [true, 'code']);
  assert.equal(github.view().getVisible(), false);
  harness.githubCommand('show');
  harness.tabActivated();
  assert.equal(harness.header().mode, 'code');
  harness.githubCommand('show');
  setRemote(null);
  harness.sync();
  assert.equal(harness.isOpen(), false);
  assert.equal(github.view(), null);
  assert.ok(calls.includes(true));
});

test('Back from either Home tool restores the same GitHub page and its history', () => {
  const layouts = [];
  const { harness, github, calls, states, setRemote } = setupHarness({ layout: () => layouts.push(harness.header().mode) });
  setRemote({ url });
  harness.githubCommand('show');
  const view = github.view();
  view.webContents.url = issue;
  for (const report of [false, true]) {
    harness.graphCommand({ type: 'show' });
    if (report) harness.open('/elsewhere');
    assert.equal(harness.isHome(), true);
    assert.equal(view.getVisible(), false);
    harness.close();
    assert.equal(harness.header().mode, 'github');
    assert.equal(harness.isHome(), false);
    assert.equal(github.view(), view);
    assert.equal(view.getVisible(), true);
    assert.equal(states.at(-1).address, issue);
    assert.equal(states.at(-1).back, true);
    assert.equal(calls.at(-1), 'focus');
  }
  assert.deepEqual(layouts, ['github', 'viewer', 'github', 'viewer', 'github']);
  assert.deepEqual(calls, [false, 'create', url, 'focus', 'focus', 'focus']);
});

test('Back falls back to the active workbench if the covered browser is invalid', () => {
  for (const sync of [false, true]) {
    const { harness, github, calls, setRemote } = setupHarness();
    setRemote({ url });
    harness.githubCommand('show');
    harness.open('/elsewhere');
    setRemote({ url: url + '-new' });
    if (sync) harness.sync();
    harness.close();
    assert.equal(harness.header().mode, 'code');
    assert.equal(github.view(), null);
    assert.deepEqual(calls.slice(-4), ['remove', 'close', true, 'code']);
  }
});

test('explicit workbench actions skip the covered browser and preserve immersed Chat', async () => {
  const { harness, github, calls, tab, setRemote } = setupHarness({
    load: async () => ({ design: { nodes: [{ scope: 'repo', key: 'AGENTS.md' }] } }),
    callHelper: async () => true,
  });
  tab.immersive = { insets: {} };
  setRemote({ url });
  for (const action of ['editor', 'file', 'tab']) {
    harness.githubCommand('show');
    harness.open(tab.repo);
    if (action === 'editor') harness.showCode();
    else if (action === 'file') {
      const { revision } = await harness.get();
      assert.equal(await harness.openFile(revision, 'AGENTS.md'), true);
    } else harness.tabActivated();
    assert.equal(harness.header().mode, 'code');
    assert.equal(harness.header().view, 'chat');
    assert.equal(github.view().getVisible(), false);
    if (action !== 'tab') assert.deepEqual(calls.slice(-2), [true, 'code']);
  }
});
