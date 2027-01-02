const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { createChatPanel } = require('../src/conversations/chat-panel');
const { BUILT_IN_CHAT, CHAT_WIDTH_SCRIPT, SECONDARY_VIEW_SCRIPT, resizeScript } = require('../src/conversations/secondary-sidebar');
const { WEBVIEW_FRAME } = require('../src/conversations/chat-frames');
const { VISIBLE_CHAT_FRAMES_SCRIPT } = require('../src/conversations/seen-conversations');
const { runCheckOf } = require('./support');

const repo = path.resolve('repo');

function tabOf(id, folder, answers = {}) {
  const scripts = [];
  return {
    id, folder, repo, server: 'running', repoLookup: Promise.resolve(repo), scripts,
    view: {
      webContents: {
        isDestroyed: () => false,
        executeJavaScript: async (script) => {
          scripts.push(script);
          if (script === CHAT_WIDTH_SCRIPT) return answers.width ?? null;
          if (script === SECONDARY_VIEW_SCRIPT) return answers.view ?? null;
          return answers.resized ?? null;
        },
      },
    },
  };
}

function setup(tabList, { agent = 'claude', helper = true, chatWidth = null } = {}) {
  const calls = [];
  const tabs = new Map(tabList.map((tab) => [tab.id, tab]));
  const runs = new Map(tabList.map((tab) => [tab.id, {}]));
  let known = chatWidth;
  const panelWidths = {
    get: () => known,
    suggest: (widths) => { known = widths.chat; calls.push(['remember', widths]); },
  };
  const panel = createChatPanel({
    tabs, runCheck: runCheckOf(tabs, runs),
    tabAgent: () => agent,
    panelWidths,
    callHelper: async (...args) => { calls.push(['helper', ...args]); return typeof helper === 'function' ? helper() : helper; },
    messageBox: async (options) => { calls.push(['dialog', options.detail]); return { response: 0 }; },
    copy: (text) => calls.push(['copy', text]),
    late: () => new Promise(() => {}),
  });
  return { panel, calls, tabs, runs };
}

test('the first chat takes a third, which is remembered', async () => {
  const tab = tabOf('w', repo, { width: { chat: 300, shared: 1200 }, resized: { chat: 400, shared: 1200 } });
  const { panel, calls } = setup([tab]);
  await panel.fitChat(tab);
  assert.equal(tab.scripts.at(-1), resizeScript(400));
  assert.deepEqual(calls, [['remember', { chat: 400 }]]);
});

test('a chat whose width is known is left to its page', async () => {
  const tab = tabOf('w', repo, { width: { chat: 300, shared: 1200 } });
  const { panel, calls } = setup([tab], { chatWidth: 420 });
  await panel.fitChat(tab);
  assert.deepEqual(tab.scripts, []);
  assert.deepEqual(calls, []);
});

test('the agent chat replaces only the built-in chat', async () => {
  const shown = tabOf('w', path.resolve('repo-fix'), { view: BUILT_IN_CHAT });
  const other = tabOf('o', path.resolve('repo-other'), { view: 'explorer' });
  const { panel, calls } = setup([shown, other]);
  await panel.showAgentChat(other);
  assert.deepEqual(calls, []);
  await panel.showAgentChat(shown);
  assert.deepEqual(calls[0], ['helper', 'w', '/show-chat', { agent: 'claude' }]);
});

test('a tab without a supported agent keeps the workbench and the task text', async () => {
  const tab = tabOf('w', path.resolve('repo-fix'), { view: BUILT_IN_CHAT });
  const { panel, calls } = setup([tab], { agent: null });
  await panel.showAgentChat(tab);
  assert.deepEqual(calls, []);
  await panel.startFirstConversation(tab, 'Fix the bug');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'dialog');
  assert.match(calls[0][1], /Fix the bug/);
});

test("the task's dialog names the agent as the app does", async () => {
  const tab = tabOf('w', path.resolve('repo-fix'), { width: { chat: 300, shared: 1200 } });
  const { panel, calls } = setup([tab], { helper: null });
  await panel.startFirstConversation(tab, 'Fix the bug');
  assert.match(calls.find((call) => call[0] === 'dialog')[1], /^Open a new Claude Code conversation/);
});

test('a tab that closed, reopened, restarted or stopped while its chat opened is left alone', async (t) => {
  const changes = {
    close: ({ tabs, runs }) => { tabs.delete('w'); runs.delete('w'); },
    reopen: ({ tabs }) => tabs.set('w', tabOf('w', path.resolve('repo-fix'))),
    restart: ({ runs }) => runs.set('w', {}),
    'end its run': ({ runs }) => runs.delete('w'),
    stop: ({ tab }) => { tab.server = 'stopped'; },
    'destroy its view': ({ tab }) => { tab.view.webContents.isDestroyed = () => true; },
  };
  for (const [name, change] of Object.entries(changes)) for (const opened of [true, false]) {
    await t.test(`${name}, ${opened ? 'opened' : 'not opened'}`, async () => {
      let answer;
      const tab = tabOf('w', path.resolve('repo-fix'), { width: { chat: 300, shared: 1200 } });
      const harness = setup([tab], { helper: () => new Promise((resolve) => { answer = resolve; }) });
      const done = harness.panel.startFirstConversation(tab, 'Fix the bug');
      change({ tab, ...harness });
      answer(opened);
      assert.equal(await done, undefined);
      assert.deepEqual(harness.calls.map((call) => call[2]), ['/new-conversation']);
      assert.deepEqual(tab.scripts, []);
    });
  }
});

test('a chat that opened after its assignment was cancelled is left alone', async () => {
  let answer;
  let granted = true;
  const tab = tabOf('w', path.resolve('repo-fix'), { width: { chat: 300, shared: 1200 } });
  const { panel, calls } = setup([tab], { helper: () => new Promise((resolve) => { answer = resolve; }) });
  const done = panel.startFirstConversation(tab, 'Fix the bug', { provider: 'claude', current: () => granted });
  granted = false;
  answer(true);
  assert.equal(await done, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(tab.scripts, []);
});

test('a tab without a run is left alone once it gets one', async () => {
  let answer;
  const tab = tabOf('w', path.resolve('repo-fix'), { width: { chat: 300, shared: 1200 } });
  const { panel, calls, runs } = setup([tab], { helper: () => new Promise((resolve) => { answer = resolve; }) });
  runs.clear();
  const done = panel.startFirstConversation(tab, 'Fix the bug');
  runs.set('w', {});
  answer(true);
  await done;
  assert.equal(calls.length, 1);
  assert.deepEqual(tab.scripts, []);
});

test("a worktree's task waits for Codex's chat to load, then is put in it, waiting in its page", async () => {
  const base = `http://127.0.0.1:5001/stable${WEBVIEW_FRAME}`;
  const host = { url: `${base}index.html?id=1&extensionId=openai.chatgpt` };
  const scripts = [];
  const chat = { url: `${base}fake.html?id=1`, parent: host, executeJavaScript: async (script) => { scripts.push(script); return { filled: true }; } };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    mainFrame: { framesInSubtree: [] },
    executeJavaScript: async (script) => {
      if (script === VISIBLE_CHAT_FRAMES_SCRIPT) return contents.mainFrame.framesInSubtree.length ? [host.url] : [];
      return script === CHAT_WIDTH_SCRIPT ? { chat: 300, shared: 1200 } : null;
    },
  });
  const tab = { ...tabOf('w', path.resolve('repo-fix')), view: { webContents: contents } };
  const { panel, calls } = setup([tab], { agent: 'codex', helper: { opened: true } });
  const started = Date.now();
  const done = panel.startFirstConversation(tab, 'Fix the bug');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(scripts, [], 'no chat to ask yet');
  contents.mainFrame.framesInSubtree = [host, chat];
  contents.emit('did-frame-finish-load');
  await done;
  assert.ok(Date.now() - started < 900, 'asked again as the frame loaded, not a second later');
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /Fix the bug/);
  assert.match(scripts[0], /, 10000, window\);/);
  assert.equal(calls.some((call) => call[0] === 'dialog'), false);
  assert.equal(contents.listenerCount('did-frame-finish-load'), 0);
});

test('an Antigravity assignment waits for the draft to appear without inserting it twice', async () => {
  const { hubs } = require('../src/tabs/antigravity-hub');
  const base = 'http://127.0.0.1:5001/stable' + WEBVIEW_FRAME;
  const host = { url: base + 'index.html?extensionId=google.google-antigravity&purpose=webviewView' };
  const wrapper = { url: base + 'fake.html', parent: host, frames: [] };
  const prompt = 'Review the changes';
  const editor = { innerText: '', checkVisibility: () => true };
  const document = { querySelectorAll: () => [editor] };
  const window = { document, setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: class {
    constructor(changed) { this.changed = changed; }
    observe() { setTimeout(() => { editor.innerText = prompt; this.changed(); }, 10); }
    disconnect() {}
  } };
  wrapper.frames.push({ parent: wrapper, url: 'http://localhost:5000/',
    executeJavaScript: async script => require('node:vm').runInNewContext(script, { document, window }) });
  hubs.set(wrapper, 'http://localhost:5000');
  const tab = tabOf('w', repo);
  tab.view.webContents.mainFrame = { framesInSubtree: [host, wrapper] };
  tab.view.webContents.executeJavaScript = async () => [host.url];
  const { panel, calls } = setup([tab], { chatWidth: 420 });
  const opened = await panel.startFirstConversation(tab, prompt, { provider: 'antigravity', current: () => true });
  assert.equal(opened, true);
  assert.deepEqual(calls.map(call => call[3]), [{ agent: 'antigravity', prompt }]);
});

test('a new conversation is sized as soon as it shows, before its task is in', async () => {
  const tab = tabOf('w', path.resolve('repo-fix'), { width: { chat: 300, shared: 1200 }, resized: { chat: 400, shared: 1200 } });
  const { panel } = setup([tab], { agent: 'claude' });
  const order = [];
  await panel.startFirstConversation(tab, 'task', null, () => order.push(tab.scripts.length));
  assert.equal(order.length, 1);
  assert.ok(order[0] > 0);
});
