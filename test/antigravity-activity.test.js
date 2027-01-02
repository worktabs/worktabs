const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { setImmediate } = require('node:timers/promises');
const test = require('node:test');
const vm = require('node:vm');
const { hubs } = require('../src/tabs/antigravity-hub');
const { providerOf, conversationIdOf } = require('../src/agents/providers');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { createSessionNotices } = require('../src/conversations/session-notices');

const ORIGIN = 'http://localhost:5432';

function fixture() {
  const store = new ConversationStore();
  const tabs = new Map([['one', {}], ['two', {}]]);
  const { onSessionState } = createSessionNotices({
    window: () => ({ isFocused: () => true }), tabs, sessions: store, activeId: () => 'one',
    Notification: { isSupported: () => false }, refreshSeen() {},
  });
  store.on('state', onSessionState);
  const connect = (tab = 'one', origin = ORIGIN, folder = process.cwd()) => {
    const hub = { contentWindow: {} };
    const handlers = [];
    const document = { getElementById: id => id === 'jetski-frame' ? hub : null };
    const window = { addEventListener(type, handle) { if (type === 'message') handlers.push(handle); } };
    const context = vm.createContext({ window, document, URL });
    const frame = {
      async executeJavaScript(script) { return vm.runInContext(script, context); },
    };
    if (origin) hubs.set(frame, origin);
    const reports = [];
    const send = (method, payload, overrides) => {
      const data = { type: 'postmessage-rpc', channel: 'agy-ext-extension-api', source: 'antigravity-iframe',
        rpcPath: '/gemini_coder.agent_ui_toolkit.iframe.ExtensionApi/' + method, payload };
      for (const handler of handlers) handler({ isTrusted: true, source: hub.contentWindow, origin: ORIGIN, data, ...overrides });
    };
    const current = () => tabs.has(tab);
    providerOf('antigravity').chat.loaded(frame, {
      current, folder, report(input) {
        reports.push(input);
        store.report('antigravity', tab, input, null);
      },
    });
    return { send, reports, frame, document, update: (...conversations) => send('OnDidChangeConversations', { conversations }) };
  };
  return { connect, store, tabs };
}

function entry(cascadeId, status, reason = 0, ...prompts) {
  return { cascadeId, summary: {
    status, latestExecutorTerminationReason: reason, summary: 'private summary',
    waitingSteps: prompts.map(kind => ({ step: {
      type: 132, requestedInteraction: { interaction: { case: kind, value: 'private input' } },
    } })),
  } };
}

test('only trusted Google hub events report Activity, without any conversation text', async () => {
  const { connect, store, tabs } = fixture();
  const { send, update, reports } = connect();
  const conversation = entry('X', 2, 0, 'permission', 'askQuestion', 'unrecognized');
  for (const overrides of [{ origin: 'http://127.0.0.1:5432' }, { origin: ORIGIN + '0' }, { source: {} }, { isTrusted: false }]) {
    send('OnDidChangeConversations', { conversations: [conversation] }, overrides);
  }
  send('Unrelated', { conversations: [conversation] });
  update(entry('bad/id', 2), entry('B', 99), null, {});
  await setImmediate();
  assert.deepEqual(store.displayRows('one'), []);
  update(conversation);
  await setImmediate();
  assert.doesNotMatch(JSON.stringify(reports), /private|unrecognized/);
  const [row] = store.displayRows('one');
  assert.equal(row.state, 'waiting');
  assert.equal(row.display.approvals, 1);
  assert.equal(row.display.questions, 1);
  assert.equal(conversationIdOf(row), 'X');
  update(entry('X', 1, 4));
  tabs.delete('one');
  await setImmediate();
  assert.equal(store.tabState('one'), 'waiting');
});

test('running, questions, approvals, background work, interruption and later results stay with their tab', async () => {
  const { connect, store } = fixture();
  const left = connect(), right = connect('two');
  const states = [];
  store.on('state', (tab, id, state) => { if (tab === 'one') states.push(state); });
  left.update(entry('old', 1, 4), entry('A', 2, 0, 'askQuestion'));
  right.update(entry('A', 2));
  await setImmediate();
  assert.equal(store.displayRows('one').length, 1);
  assert.equal(store.displayRows('one')[0].display.questions, 1);
  left.update(entry('A', 2, 4, 'permission'));
  await setImmediate();
  assert.equal(store.displayRows('one')[0].display.approvals, 1);
  left.update(entry('A', 2, 4, 'unknown'));
  await setImmediate();
  assert.equal(store.displayRows('one')[0].display.approvals, 0);
  left.update(entry('A', 3, 4, 'permission'));
  left.update(entry('A', 1, 2));
  await setImmediate();
  assert.equal(store.displayRows('one')[0].display.outcome, 'interrupted');
  assert.equal(store.hasUnread('one'), false);
  left.send('OnDidSendChatMessage', { cascadeId: 'A' });
  left.update(entry('A', 2, 2));
  const background = entry('A', 1, 4);
  background.summary.notFullyIdle = true;
  left.update(background);
  right.update(entry('A', 1, 1));
  await setImmediate();
  assert.equal(store.tabState('one'), 'working');
  assert.equal(store.displayRows('one')[0].display.outcome, undefined);
  assert.ok(store.tabPromptAt('one'));
  assert.equal(store.displayRows('two')[0].display.outcome, 'failed');
  left.update(entry('A', 1, 4));
  left.update(entry('A', 1, 4));
  await setImmediate();
  assert.deepEqual(states, ['waiting', 'working', 'idle', 'working', 'done']);
  const [done] = store.displayRows('one');
  assert.equal(done.display.outcome, 'completed');
  assert.equal(done.unread, true);
  assert.equal(store.markSeen('one', done.id), true);
  assert.equal(store.archive('one', done.id), true);
  const saved = store.history('one');
  const restored = new ConversationStore();
  restored.restoreHistory('one', saved);
  assert.deepEqual(restored.displayRows('one'), []);
  left.update(entry('A', 1, 4));
  await setImmediate();
  assert.deepEqual(store.displayRows('one'), []);
  left.update(entry('A', 2));
  await setImmediate();
  assert.equal(store.tabState('one'), 'working');
  restored.restoreHistory('two', store.history('one'));
  const [row] = restored.displayRows('two');
  assert.equal(conversationIdOf(row), 'A');
  assert.equal(row.state, 'idle');
  assert.equal(row.unread, false);
});

test('renaming a completed conversation updates history without repeating a notification', async () => {
  const { connect, store } = fixture();
  const { update } = connect();
  update(entry('done', 2), entry('done', 1, 4));
  await setImmediate();
  const [row] = store.displayRows('one');
  store.markSeen('one', row.id);
  const events = [];
  store.on('state', () => events.push('state'));
  store.on('change', () => events.push('change'));
  const renamed = entry('done', 1, 4);
  renamed.summary.annotations = { title: 'Review docs' };
  update(renamed);
  update(renamed);
  await setImmediate();
  assert.deepEqual(events, ['change']);
  assert.equal(store.history('one')[0].title, 'Review docs');
  assert.equal(store.hasUnread('one'), false);
});

test('the chat can identify only a conversation the hub reports as visible', async () => {
  const { connect } = fixture();
  const { document, send } = connect();
  const shown = () => providerOf('antigravity').chat.probe.id(document);
  send('OnDidChangeUrl', { path: '/c/A' });
  assert.equal(shown(), 'A');
  send('OnDidChangeUrl', { path: '/c/B' }, { origin: ORIGIN + '0' });
  assert.equal(shown(), 'A');
  send('OnDidChangeUrl', { path: '/' });
  assert.equal(shown(), null);
  send('OnDidChangeUrl', { path: '/c/A/more' });
  assert.equal(shown(), null);
});

test('the first snapshot can arrive as the wrapper connects, and a changed hub invalidates in-flight events', async () => {
  const { connect, store } = fixture();
  const { frame, update } = connect('one', null);
  hubs.set(frame, ORIGIN);
  const mixed = entry('X', 2, 0, 'askQuestion');
  mixed.summary.waitingSteps.unshift(null);
  update(mixed);
  await setImmediate();
  assert.equal(store.tabState('one'), 'waiting');
  update(entry('X', 1, 4));
  hubs.set(frame, ORIGIN + '0');
  await setImmediate();
  assert.equal(store.tabState('one'), 'waiting');
});

test('a snapshot shared by several worktrees contributes only matching and unscoped conversations', async () => {
  const { connect, store } = fixture();
  const folder = process.cwd() + '/Repo';
  const { update, send, reports } = connect('one', ORIGIN, folder);
  const own = pathToFileURL(folder).href.replace(/\/([a-z]):\//i, '/$1%3A/');
  const elsewhere = pathToFileURL(process.cwd() + '/another').href;
  const otherCase = own.replace(/Repo$/, 'repo');
  const scoped = (id, ...uris) => {
    const item = entry(id, 2);
    item.summary.workspaces = uris.map(workspaceFolderAbsoluteUri => ({ workspaceFolderAbsoluteUri }));
    return item;
  };
  send('OnDidSendChatMessage', { cascadeId: 'other' });
  update(scoped('local', elsewhere, own + '/'), scoped('other', elsewhere), scoped('unscoped'), scoped('invalid', 'bad uri'),
    scoped('case', otherCase));
  await setImmediate();
  const matches = ['local', 'unscoped'];
  if (process.platform === 'win32') matches.push('case');
  assert.deepEqual(store.displayRows('one').map(row => row.threadId), matches);
  assert.doesNotMatch(JSON.stringify(reports), /file:|another/);
});

test('Google child conversations follow their own parent across reloads and archives', async () => {
  const { connect, store } = fixture();
  const { update } = connect();
  function family(status) {
    const parent = entry('root', status, 4);
    const child = entry('child', status, 4);
    parent.summary.annotations = { title: 'Build the demo' };
    child.summary.trajectoryMetadata = { parentConversationId: 'root', nestingDepth: 1 };
    const fork = entry('fork', status, 4);
    fork.summary.trajectoryMetadata = { parentConversationId: 'root', nestingDepth: 0 };
    update(parent, child, fork);
  }
  family(2);
  await setImmediate();
  const [root, child, fork] = store.displayRows('one');
  assert.equal(root.title, 'Build the demo');
  assert.equal(child.subagent, true);
  assert.equal(child.parentThreadId, 'root');
  assert.equal(fork.subagent, undefined);
  family(1);
  await setImmediate();
  const restored = new ConversationStore();
  restored.restoreHistory('one', store.history('one'));
  assert.equal(restored.displayRows('one')[1].parentThreadId, 'root');
  assert.equal(restored.displayRows('one')[0].title, 'Build the demo');
  restored.restoreHistory('one', [{ agent: 'codex', threadId: 'elsewhere', subagent: true, parentThreadId: 'root' }]);
  assert.equal(restored.archive('one', root.id), true);
  assert.deepEqual(restored.displayRows('one').map(row => row.threadId), ['fork', 'elsewhere']);
});

test('Linux Activity compares the case-sensitive remote workspace and retains the tab folder', async () => {
  for (const folder of ['//wsl.localhost/Ubuntu/home/User/Project #1', 'ssh://build/home/User/Project #1']) {
    const { connect } = fixture();
    const { update, reports } = connect('one', ORIGIN, folder);
    const conversation = entry('remote', 3);
    conversation.summary.workspaces = [{ workspaceFolderAbsoluteUri: 'file:///home/user/Project%20%231' }];
    update(conversation);
    await setImmediate();
    assert.deepEqual(reports, []);
    conversation.summary.workspaces[0].workspaceFolderAbsoluteUri = 'file:///home/User/Project%20%231';
    update(conversation);
    await setImmediate();
    assert.deepEqual(reports.map(item => item.cwd), [folder]);
  }
});
