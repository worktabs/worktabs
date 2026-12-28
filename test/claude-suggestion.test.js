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
    async createSession() { return this.activeSession.value = session('default'); },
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
  assert.deepEqual(sent, [{ session, mode: 'plan', text: task.prompt }]);
});

test('an editor chat, an unknown task or unsupported session API keeps Claude Code’s own action', async () => {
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
