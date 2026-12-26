// An agent whose chat module names only its panel's extension goes through the shared chat modules
// without them knowing it: what it cannot do is left out, and it is not treated as another agent.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { PROVIDERS } = require('../src/agents/providers');
const { WEBVIEW_FRAME, agentChatFrames, chatAgent, shownConversations } = require('../src/conversations/chat-frames');
const { CHAT_FILE_LINKS } = require('../src/conversations/chat-file-links');
const { CHAT_IME_RESYNC } = require('../src/conversations/chat-ime');
const { createChatPanel } = require('../src/conversations/chat-panel');
const { createConversationOpening } = require('../src/conversations/conversation-opening');
const { SeenConversations, VISIBLE_CHAT_FRAMES_SCRIPT, conversationProbe } = require('../src/conversations/seen-conversations');
const { CHAT_WIDTH_SCRIPT, ChatWidths } = require('../src/conversations/secondary-sidebar');
const { createTabViews } = require('../src/tabs/tab-view');

PROVIDERS.sample = /** @type {any} */ ({ chat: { extensionId: 'sample.agent' } });

// Its chat's frame in a page, recording the scripts it is given.
function samplePage() {
  const base = `http://127.0.0.1:5001/stable${WEBVIEW_FRAME}`;
  const host = { url: `${base}index.html?extensionId=Sample.agent` };
  const scripts = [];
  const frame = { url: `${base}fake.html`, parent: host, executeJavaScript: async (script) => { scripts.push(script); return null; } };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isFocused: () => true,
    setWindowOpenHandler() {},
    mainFrame: { framesInSubtree: [host, frame] },
    executeJavaScript: async (script) => {
      if (script === VISIBLE_CHAT_FRAMES_SCRIPT) return [host.url];
      return script === CHAT_WIDTH_SCRIPT ? { chat: 300, shared: 1200 } : null;
    },
  });
  return { contents, frame, scripts };
}

test('its chat frame is found and gets only what every chat gets', () => {
  const { contents, frame, scripts } = samplePage();
  assert.equal(chatAgent(frame), 'sample');
  assert.deepEqual(agentChatFrames(contents, 'sample'), [frame]);
  assert.deepEqual(agentChatFrames(contents, 'claude'), []);
  const loaded = [];
  const tab = { id: 't' };
  createTabViews({
    makeView: () => ({ webContents: contents }), frameOf: () => frame, folderFromUrl: () => null, openTab: () => {},
    openExternal: () => {}, hostKeys: () => {}, current: () => true, approvalMode: () => 'manual', changed: () => {},
    chatLoaded: (_tab, agent) => loaded.push(agent), guidance: { seen: () => assert.fail('Codex\'s'), remember() {} },
  })(tab);
  contents.emit('did-frame-finish-load', {}, false, 1, 2);
  contents.emit('focus');
  assert.deepEqual(scripts, [CHAT_IME_RESYNC, CHAT_FILE_LINKS]);
  assert.deepEqual(loaded, ['sample']);
});

test('its chat in view proves no conversation, so no unread mark clears', async () => {
  const { contents, scripts } = samplePage();
  assert.deepEqual(await shownConversations(contents), []);
  const tab = {};
  const seen = new SeenConversations({
    activeTab: () => tab, focused: () => true, hasUnread: () => true, read: () => shownConversations(contents),
    conversations: () => [{ id: 'row', agent: 'sample' }], markSeen: () => assert.fail('Nothing was seen'),
    changed: () => {}, setTimer: () => 1, clearTimer: () => {},
  });
  await seen.check();
  assert.deepEqual(seen.shownIds(tab), []);
  assert.deepEqual(scripts, []);
  assert.deepEqual(conversationProbe('sample', { querySelectorAll: () => [] }), { available: false, reason: 'unknown-conversation' });
});

test('its rows and new chats open by the helper, with the general messages', async () => {
  for (const succeeds of [true, false]) {
    const events = [];
    const tab = { id: 'tab', server: 'running' };
    const service = createConversationOpening({
      tabs: new Map([['tab', tab]]), helpers: new Map([['tab', {}]]),
      sessions: { conversations: () => [{ id: 'row', agent: 'sample', ephemeral: true }], markSeen: () => assert.fail('Not confirmed') },
      activeId: () => 'tab', runFor: () => 'run', openTab: () => 'tab', activateTab: () => {}, tabAgent: () => 'sample',
      callHelper: async (_tab, route, body) => {
        events.push([route, body]);
        if (!succeeds) return false;
        return route === '/reveal' ? { opened: true } : true;
      },
      read: () => assert.fail('Nothing to confirm'), focused: () => true,
      messageBox: async (options) => { events.push(['message', options.message]); },
      pushState: () => {}, refreshSeen: () => events.push(['refresh seen']), schedule: () => 0, cancel: () => {},
    });
    await service.revealSession('tab', 'row');
    await service.newChat('/repo');
    service.restoreFailed('tab', 'row');
    assert.deepEqual(events, [
      ['/reveal', { sessionId: 'row', agent: 'sample' }],
      succeeds ? ['refresh seen'] : ['message', 'The conversation could not be opened.'],
      ['/new-conversation', { agent: 'sample', fresh: true }],
      ...(succeeds ? [] : [['message', 'The new chat could not be opened.']]),
    ]);
  }
});

test('a new worktree\'s task goes to its helper', async () => {
  const { contents, scripts } = samplePage();
  const calls = [];
  const tab = { id: 'w', folder: path.resolve('repo-fix'), server: 'running', repoLookup: Promise.resolve(null), view: { webContents: contents } };
  const panel = createChatPanel({
    tabs: new Map([['w', tab]]), runs: () => 'run', tabIdFor: (folder) => folder, tabAgent: () => 'sample',
    chatWidths: new ChatWidths(), saveTabs: () => {}, callHelper: async (...args) => { calls.push(args); return true; },
    messageBox: () => assert.fail('No failure'), copy: () => {}, late: () => new Promise(() => {}),
  });
  await panel.startFirstConversation(tab, 'Task');
  assert.deepEqual(calls, [['w', '/new-conversation', { agent: 'sample', prompt: 'Task' }, { result: false }]]);
  assert.deepEqual(scripts, []);
});
