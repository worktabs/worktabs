const assert = require('node:assert/strict');
const test = require('node:test');
const { showAntigravityChat, startAntigravityChat, revealAntigravityChat } = require('../helper-extension/antigravity');
const manifest = require('../helper-extension/package.json');
const { chat } = require('../src/agents/antigravity/chat');

function fixture({ installed = true, fail } = {}) {
  const calls = [];
  const api = {
    extensions: { getExtension: id => installed && id === chat.extensionId ? { activate: async () => {} } : undefined },
    commands: { executeCommand: async (...args) => {
      calls.push(args);
      if (args[0] === fail) throw new Error('Unavailable command');
    } },
  };
  return { api, calls };
}

test('Antigravity opens its own panel in the secondary side bar that Code, Review and Chat recognize', async () => {
  const { api, calls } = fixture();
  const destination = manifest.contributes.viewsContainers.secondarySidebar.find(({ title }) => title === 'Antigravity');
  assert.equal(chat.view, 'workbench.view.extension.' + destination.id);
  await showAntigravityChat(api);
  assert.deepEqual(calls, [
    ['vscode.moveViews', { viewIds: ['antigravity.panel'], destinationId: chat.view }],
    ['antigravity.panel.focus', { preserveFocus: true }],
  ]);
});

test('a new Antigravity conversation gets only its editable draft, after the hub is ready', async () => {
  const prompt = 'Review README.md\n日本語';
  const { api, calls } = fixture();
  await startAntigravityChat(api, prompt);
  assert.deepEqual(calls.slice(2), [
    ['antigravity.toggleChatFocus', 'focus'],
    ['antigravity.startNewConversation'],
    ['antigravity.addContext', prompt],
  ]);
  const blank = fixture();
  await startAntigravityChat(blank.api);
  assert.deepEqual(blank.calls.at(-1), ['antigravity.startNewConversation']);
});

test('a missing extension or a failed command leaves the task available for recovery', async () => {
  for (const options of [{ installed: false }, { fail: 'antigravity.startNewConversation' }, { fail: 'antigravity.addContext' }]) {
    const { api, calls } = fixture(options);
    await assert.rejects(startAntigravityChat(api, 'task'));
    if (options.fail !== 'antigravity.addContext') assert.ok(!calls.some(([id]) => id === 'antigravity.addContext'));
  }
});

test('history requests can only open an exact Antigravity conversation id', async () => {
  const { api, calls } = fixture();
  for (const id of [null, '', '/c/other', 'x?y', 'x'.repeat(201)]) {
    assert.deepEqual(await revealAntigravityChat(api, id), { opened: false });
  }
  assert.deepEqual(calls, []);
  for (const id of ['thread-one', 'thread_two']) {
    assert.deepEqual(await revealAntigravityChat(api, id), { opened: true });
    assert.deepEqual(calls.at(-1), ['antigravity.openConversation', id]);
  }
});

test('startup waits until the Google bridge reveals the hub, and only a verified URL identifies a conversation', () => {
  const document = { getElementById: () => null };
  assert.equal(chat.started(document), false);
  const frame = { style: { opacity: '0' } };
  document.getElementById = id => id === 'jetski-frame' ? frame : null;
  assert.equal(chat.started(document), false);
  frame.style.opacity = '1';
  assert.equal(chat.started(document), true);
  assert.equal(chat.probe.id(document), null);
  document.__worktabsAntigravity = { id: 'thread-two' };
  assert.equal(chat.probe.id(document), 'thread-two');
});

test('only a verified Google hub with the actual draft can confirm the first task', async () => {
  const { hubs } = require('../src/tabs/antigravity-hub');
  const { firstTask } = chat;
  const wrapper = { frames: [] };
  const child = { parent: wrapper, url: 'http://localhost:5000/' };
  wrapper.frames.push(child);
  assert.equal(firstTask.frame(wrapper), undefined);
  hubs.set(wrapper, 'http://localhost:5000');
  assert.equal(firstTask.frame(wrapper), child);
  const prompt = 'Review README.md\nNext line';
  const editor = { innerText: '', checkVisibility: () => true };
  const document = { querySelectorAll: () => [editor] };
  const window = { document, setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: class { observe() {} disconnect() {} } };
  const check = async () => (await require('node:vm').runInNewContext(firstTask.script(prompt, 0), { document, window })).filled;
  assert.equal(await check(), false);
  editor.innerText = prompt;
  assert.equal(await check(), true);
  editor.checkVisibility = () => false;
  assert.equal(await check(), false);
  wrapper.frames.push({ ...child });
  assert.equal(firstTask.frame(wrapper), undefined);
});
