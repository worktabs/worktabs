const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const chat = require('../src/agents/claude/chat');

// The extension builds the task when the user presses the suggestion. Let its real
// frame-load script run against a mounted button and a minimal sidebar session list.
function sidebar({ inSidebar = true, failSend = false } = {}) {
  const editor = [];
  const sent = [];
  const connection = {
    async startNewConversationTab(...args) { editor.push(args); },
  };
  const context = { comms: { connection: { value: connection } } };
  function session(mode) {
    return {
      permissionMode: { value: mode },
      async setPermissionMode(value) { this.permissionMode.value = value; },
      async send(text) {
        sent.push({ session: this, mode: this.permissionMode.value, text });
        if (failSend) throw Error('send failed');
      },
    };
  }
  const source = session('plan');
  const sessions = {
    context, activeSession: { value: source },
    sessions: { value: [source] },
    async createSession() {
      const next = session('default');
      this.sessions.value = [next, ...this.sessions.value];
      this.activeSession.value = next;
      return next;
    },
  };
  const task = { prompt: 'Verify the sample', permissionMode: 'plan' };
  const start = (request = task) => connection.startNewConversationTab(undefined, undefined, undefined, request);
  const link = { closest: () => link };
  const root = { stateNode: {} };
  root.stateNode.current = root;
  const parent = root.child = { return: root, memoizedProps: { sessions, context } };
  const button = parent.child = { return: parent, memoizedProps: { id: 'tool', start } };
  link.__reactFiber$test = button.child = { return: button, stateNode: link };
  const document = new EventTarget();
  const window = { IS_SIDEBAR: inSidebar, document };
  chat.loaded?.({ executeJavaScript: async script => vm.runInNewContext(script, { window, document, setTimeout }) });
  function click(request) {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: link });
    document.dispatchEvent(event);
    return start(request);
  }
  return { editor, sent, click, sessions, source, task, start };
}

test('Start session sends the suggestion once in a fresh sidebar conversation with its source mode', async () => {
  const { editor, sent, click, sessions, source, task } = sidebar();
  await click();
  assert.equal(editor.length, 0);
  const session = sessions.activeSession.value;
  assert.notEqual(session, source);
  assert.ok(sessions.sessions.value.includes(source));
  assert.deepEqual(sent, [{ session, mode: 'plan', text: task.prompt }]);
});

test('an editor chat, an unknown task or unsupported session API keeps the native action', async () => {
  for (const change of ['editor', 'task', 'api']) {
    const { editor, sent, click, sessions, task } = sidebar({ inSidebar: change !== 'editor' });
    if (change === 'api') delete sessions.createSession;
    const request = change === 'task' ? { ...task, files: ['extra'] } : task;
    await click(request);
    assert.deepEqual(editor, [[undefined, undefined, undefined, request]]);
    assert.deepEqual(sent, []);
  }
});

test('a send failure reaches the button without retrying the task in an editor', async () => {
  const { editor, sent, click, start } = sidebar({ failSend: true });
  await assert.rejects(click(), /send failed/);
  assert.equal(sent.length, 1);
  assert.equal(editor.length, 0);
  await start();
  assert.equal(editor.length, 1);
});

test('an unsupported new session falls back before sending any task', async () => {
  const { sessions, click, sent, editor, task } = sidebar();
  sessions.createSession = async () => sessions.activeSession.value = {};
  await click();
  assert.deepEqual(editor, [[undefined, undefined, undefined, task]]);
  assert.deepEqual(sent, []);
});

test('a refused permission mode never sends the task, even if the panel already shows the requested mode', async () => {
  for (const optimistic of [false, true]) {
    const { sessions, click, sent, editor } = sidebar();
    const create = sessions.createSession.bind(sessions);
    sessions.createSession = async () => {
      const next = await create();
      next.setPermissionMode = async mode => {
        if (optimistic) {
          next.permissionMode.value = mode;
          return 'refused';
        }
      };
      return next;
    };
    await assert.rejects(click());
    assert.deepEqual(sent, []);
    assert.deepEqual(editor, []);
  }
});
