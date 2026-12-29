const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const { closeTabPage, createTabViews } = require('../src/tabs/tab-view');
const { CHAT_FOCUS_GUARD, WEBVIEW_FRAME, pageFocusScript } = require('../src/conversations/chat-frames');
const { CHAT_FILE_LINKS } = require('../src/conversations/chat-file-links');
const { CLAUDE_SUGGESTIONS } = require('../src/agents/claude/suggestions');
const { CHAT_LEFT_SCRIPT } = require('../src/conversations/chat-left');
const { CHAT_IME_RESYNC } = require('../src/conversations/chat-ime');
const { codexApprovalScript } = require('../src/codex/codex-approval');
const path = require('node:path');
const { tempDir } = require('./support');
const { codexOnboardingScript, createCodexGuidance } = require('../src/agents/agent-onboarding');

function setup({ open = true, guidance = { seen: () => false, remember() {} }, frame = null, frames = [] } = {}) {
  const calls = [];
  const loaded = [];
  const gone = [];
  const contents = new EventEmitter();
  contents.getURL = () => 'http://127.0.0.1:5001/?folder=/src/app';
  contents.pageScripts = [];
  contents.executeJavaScript = async (js) => contents.pageScripts.push(js);
  contents.focused = false;
  contents.isFocused = () => contents.focused;
  contents.mainFrame = { framesInSubtree: frames };
  contents.setWindowOpenHandler = (handler) => { contents.openHandler = handler; };
  const createTabView = createTabViews({
    guidance,
    makeView: () => ({ webContents: contents }),
    frameOf: (processId, routingId) => { calls.push(['frame', processId, routingId]); return frame; },
    folderFromUrl: (url) => (url.includes('folder=') ? '/src/other' : null),
    openTab: (folder) => calls.push(['open', folder]),
    openExternal: (url) => calls.push(['external', url]),
    openFile: async (file, tab) => { calls.push(['file', file, tab.id]); return true; },
    hostKeys: (_event, input, target) => calls.push(['keys', input.key, target === contents]),
    current: () => open,
    applyButtons: (tab) => calls.push(['buttons', tab.id]),
    vsCodeLoaded: (tab) => calls.push(['vscode', tab.id]),
    approvalMode: () => 'manual',
    changed: () => calls.push(['changed']),
    chatLoaded: (tab, agent) => loaded.push([tab.id, agent]),
    input: (tab) => calls.push(['input', tab.id]),
    pageGone: (tab) => gone.push(tab.id),
  });
  return { createTabView, contents, calls, loaded, gone };
}

test('apply the menu preference on load and resume while the tab is still open', () => {
  for (const open of [true, false]) {
    const { createTabView, contents, calls } = setup({ open });
    createTabView({ id: 't1' });
    contents.emit('did-finish-load');
    contents.emit('did-finish-load');
    assert.deepEqual(calls, open ? [['buttons', 't1'], ['buttons', 't1']] : []);
  }
});

test('only the page of a running VS Code is followed, not a placeholder', () => {
  for (const [server, url, followed] of [
    ['running', 'http://127.0.0.1:5001/?folder=/src/app', true],
    ['running', 'data:text/html,suspended', false],
    ['starting', 'http://127.0.0.1:5001/?folder=/src/app', false],
  ]) {
    const { createTabView, contents, calls } = setup();
    contents.getURL = () => url;
    createTabView({ id: 't1', server });
    contents.emit('did-finish-load');
    assert.equal(calls.some(([name]) => name === 'vscode'), followed, `${server} ${url}`);
  }
});

test('new windows of a code-server folder become tabs, web links open in the browser, and nothing opens in Electron', () => {
  const { createTabView, contents, calls } = setup();
  const view = createTabView({ id: 't1' });
  assert.equal(view.webContents, contents);
  assert.deepEqual(contents.openHandler({ url: 'http://127.0.0.1:5001/?folder=/src/other' }), { action: 'deny' });
  assert.deepEqual(contents.openHandler({ url: 'https://example.com/' }), { action: 'deny' });
  assert.deepEqual(contents.openHandler({ url: 'file:///etc/passwd' }), { action: 'deny' });
  assert.deepEqual(calls, [['open', '/src/other'], ['external', 'https://example.com/']]);
});

test('leaving the page is not asked about, and the keys go to the app first', () => {
  const { createTabView, contents, calls } = setup();
  createTabView({ id: 't1' });
  let prevented = false;
  contents.emit('will-prevent-unload', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  contents.emit('before-input-event', {}, { key: 'Tab' });
  assert.deepEqual(calls, [['keys', 'Tab', true]]);
});

test('each page the tab loads clears the history, so the back button has nothing to go back to', () => {
  const { createTabView, contents } = setup();
  let cleared = 0;
  contents.navigationHistory = { clear: () => { cleared += 1; } };
  createTabView({ id: 't1' });
  contents.emit('did-navigate', {}, 'data:text/html,starting');
  contents.emit('did-navigate', {}, 'http://127.0.0.1:5001/?folder=/src/app');
  assert.equal(cleared, 2);
});

test('clicks and the keys that can switch conversations have the tab read the chat in view', () => {
  const { createTabView, contents, calls } = setup();
  createTabView({ id: 't1' });
  contents.emit('before-mouse-event', {}, { type: 'mouseDown' });
  contents.emit('before-mouse-event', {}, { type: 'mouseMove' });
  contents.emit('before-mouse-event', {}, { type: 'mouseUp' });
  for (const key of [{ key: 'a' }, { key: 'Enter' }, { key: 'Escape' }, { key: 'n', control: true }, { key: 'Enter', type: 'keyUp' }]) {
    contents.emit('before-input-event', {}, { type: 'keyDown', ...key });
  }
  assert.deepEqual(calls.filter(([name]) => name === 'input'), [['input', 't1'], ['input', 't1'], ['input', 't1'], ['input', 't1']]);
});

// A chat's page frame, inside the webview host frame that names its extension.
function chatFrame(extensionId, scripts) {
  const base = `http://127.0.0.1:5001/stable${WEBVIEW_FRAME}`;
  return {
    url: `${base}fake.html`, parent: { url: `${base}index.html?extensionId=${extensionId}` },
    executeJavaScript: async (script) => scripts.push(script),
  };
}

test('a Claude chat frame gets the focus guard and its page gets the chat layout', () => {
  const scripts = [];
  const { createTabView, contents, calls } = setup({ frame: chatFrame('Anthropic.claude-code', scripts) });
  createTabView({ id: 't1' });
  contents.emit('did-frame-finish-load', {}, true, 1, 2);
  assert.deepEqual(calls, []);
  contents.emit('did-frame-finish-load', {}, false, 1, 2);
  assert.deepEqual(contents.pageScripts, [CHAT_LEFT_SCRIPT]);
  // The chat that loaded is read for the conversation it shows.
  assert.deepEqual(calls, [['frame', 1, 2], ['input', 't1']]);
  assert.deepEqual(scripts, [pageFocusScript(false), CHAT_FOCUS_GUARD, CLAUDE_SUGGESTIONS, CHAT_IME_RESYNC, CHAT_FILE_LINKS]);
});

test('an HTML page clicked in a chat opens for the tab it was clicked in', async (t) => {
  const file = path.join(tempDir(t), 'page.html');
  fs.writeFileSync(file, '');
  const frame = chatFrame('openai.chatgpt', []);
  const links = [{ target: file, reference: true }];
  frame.executeJavaScript = async (script) => (script.includes('worktabsNextPageLink?.') ? links.shift() : undefined);
  const { createTabView, contents, calls } = setup({ frame });
  createTabView({ id: 't1', folder: path.dirname(file) });
  contents.emit('did-frame-finish-load', {}, false, 1, 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(calls.filter(([name]) => name === 'file'), [['file', file, 't1']]);
});

test('the Claude chats are told when the page gets and loses the focus, which they cannot read from their own site', () => {
  const claude = [];
  const codex = [];
  const { createTabView, contents } = setup({ frames: [chatFrame('Anthropic.claude-code', claude), chatFrame('openai.chatgpt', codex)] });
  createTabView({ id: 't1' });
  contents.focused = true;
  contents.emit('focus');
  contents.focused = false;
  contents.emit('blur');
  assert.deepEqual(claude, [pageFocusScript(true), pageFocusScript(false)]);
  assert.deepEqual(codex, []);
  // A page that has gone answers no more.
  Object.defineProperty(contents, 'mainFrame', { get: () => { throw new Error('destroyed'); } });
  assert.doesNotThrow(() => contents.emit('focus'));
});

test('primary and linked Codex frames share only completed guidance across restarts in either order', async (t) => {
  for (const firstLinked of [false, true]) {
    const file = path.join(tempDir(t), 'guidance.json');
    async function visit(linkedWorktree, seen, results, open = true) {
      const scripts = [];
      const frame = chatFrame('openai.chatgpt', scripts);
      frame.executeJavaScript = async (script) => results[scripts.push(script) - 1];
      const { createTabView, contents } = setup({ frame, open, guidance: createCodexGuidance(file) });
      createTabView({ id: 't1', linkedWorktree });
      contents.emit('did-frame-finish-load', {}, false, 1, 2);
      assert.deepEqual(scripts, [codexOnboardingScript('intro', seen[0]), codexOnboardingScript('banner', seen[1]),
        codexApprovalScript('manual'), CHAT_IME_RESYNC, CHAT_FILE_LINKS]);
      await Promise.resolve();
    }
    await visit(firstLinked, [false, false], [true, true], false);
    await visit(firstLinked, [false, false], [true, 'true']);
    await visit(!firstLinked, [true, false], [false, true]);
    await visit(true, [true, true], []);
    await visit(false, [true, true], []);
  }
});

test('a page process that ends shows on its open tab only', () => {
  const tab = { id: 't1' };
  const { createTabView, contents, calls } = setup();
  createTabView(tab);
  contents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.match(tab.error, /crashed/);
  assert.deepEqual(calls, [['changed']]);

  const closed = setup({ open: false });
  const gone = { id: 't2' };
  closed.createTabView(gone);
  closed.contents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(gone.error, undefined);
});

// A page that records when it is closed, against a clock the waits move on.
function closingPage() {
  const events = [];
  let destroyed = false;
  let at = 0;
  return {
    events,
    destroy: () => { destroyed = true; },
    contents: { isDestroyed: () => destroyed, close: () => { events.push(['close', at]); destroyed = true; } },
    sleep: async (ms) => { at += ms; events.push(['wait', ms]); },
  };
}

test('a tab\'s page is closed a moment after it leaves the window, so that VS Code can save its state', async () => {
  const page = closingPage();
  await closeTabPage(page.contents, { sleep: page.sleep });
  assert.deepEqual(page.events, [['wait', 500], ['close', 500]]);
});

test('a page that has gone meanwhile, or before, is not closed again', async () => {
  const meanwhile = closingPage();
  await closeTabPage(meanwhile.contents, { sleep: async (ms) => { await meanwhile.sleep(ms); meanwhile.destroy(); } });
  assert.deepEqual(meanwhile.events, [['wait', 500]]);
  const before = closingPage();
  before.destroy();
  await closeTabPage(before.contents, { sleep: before.sleep });
  assert.deepEqual(before.events, []);
});

test('each agent chat frame that loads is watched as it starts; other frames are not', () => {
  for (const [extensionId, agent] of [['Anthropic.claude-code', 'claude'], ['openai.chatgpt', 'codex'], ['vscode.markdown-language-features', null]]) {
    const { createTabView, contents, loaded } = setup({ frame: chatFrame(extensionId, []) });
    createTabView({ id: 't1' });
    contents.emit('did-frame-finish-load', {}, true, 1, 2);
    contents.emit('did-frame-finish-load', {}, false, 1, 2);
    assert.deepEqual(loaded, agent ? [['t1', agent]] : []);
  }
});

test('a page replaced or ended is reported, for what the app had done to it', () => {
  const { createTabView, contents, gone } = setup();
  contents.navigationHistory = { clear() {} };
  createTabView({ id: 't1' });
  contents.emit('did-navigate', {}, 'http://127.0.0.1:5001/');
  contents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(gone, ['t1', 't1']);
});
