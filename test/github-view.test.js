const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createGithubView, githubHome } = require('../src/window/github-view');
const { createHarnessView } = require('../src/window/harness-view');

const url = 'https://github.com/worktabs/worktabs';
const issue = url + '/issues/213';

function setup() {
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

test('GitHub follows the active tab even if a different report is open or recording is off', () => {
  for (const enabled of [true, false]) {
    const { github, calls } = setup();
    let remote;
    const tab = { repo: '/active', view: { setVisible: (on) => calls.push(on), webContents: { focus: () => calls.push('code') } } };
    const harnessView = { webContents: { isDestroyed: () => false, send: () => {}, focus: () => {} } };
    const harness = createHarnessView({
      views: () => ({ win: {}, harnessView }), activeTab: () => tab, enabled, github,
      remote: (repo) => repo === tab.repo && remote, changed: () => {}, load: assert.fail,
    });
    harness.githubCommand('show');
    assert.equal(harness.isOpen(), false);
    remote = { url };
    harness.sync();
    assert.equal(harness.header().canBrowse, true);
    harness.open('/elsewhere');
    harness.githubCommand('show');
    assert.equal(harness.current(), null);
    assert.equal(harness.header().browsing, true);
    assert.equal(harness.isOpen(), true);
    assert.deepEqual(calls, [false, 'create', url, 'focus']);
    harness.close();
    assert.deepEqual(calls.slice(-2), [true, 'code']);
    assert.equal(github.view().getVisible(), false);
    harness.githubCommand('show');
    harness.tabActivated();
    assert.equal(harness.header().browsing, false);
    harness.githubCommand('show');
    remote = null;
    harness.sync();
    assert.equal(harness.isOpen(), false);
    assert.equal(github.view(), null);
    assert.ok(calls.includes(true));
  }
});
