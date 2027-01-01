// What the app and the helper extension do for each agent's chat: the helper calls, the messages
// and the unread marks, in order.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createChatPanel } = require('../src/conversations/chat-panel');
const { createConversationOpening } = require('../src/conversations/conversation-opening');
const { WEBVIEW_FRAME } = require('../src/conversations/chat-frames');
const { VISIBLE_CHAT_FRAMES_SCRIPT } = require('../src/conversations/seen-conversations');
const { CHAT_WIDTH_SCRIPT } = require('../src/conversations/secondary-sidebar');

const AGENT_IDS = ['claude', 'codex'];
const warning = (message, detail) => ['message', { type: 'warning', message, detail }];

// A running tab with one conversation of `agent`, whose helper answers each route with `answers`.
function opening(agent, { answers = {}, row = {} } = {}) {
  const events = [];
  const tab = { id: 'tab', server: 'running' };
  const conversation = { id: 'row', agent, ...(agent === 'codex' ? { threadId: 'thread' } : {}), ...row };
  const service = createConversationOpening({
    tabs: new Map([['tab', tab]]), helpers: new Map([['tab', {}]]),
    sessions: { conversations: () => [conversation], markSeen: () => { events.push(['mark seen']); return true; } },
    activeId: () => 'tab', runCheck: () => () => true, openTab: () => 'tab', activateTab: () => {}, tabAgent: () => agent,
    callHelper: async (_tab, route, body, options) => { events.push([route, body, options]); return answers[route]; },
    read: async (_tab, threadId) => { events.push(['read', threadId]); return [threadId]; },
    focused: () => true, messageBox: async (options) => { events.push(['message', options]); },
    pushState: () => {}, refreshSeen: () => events.push(['refresh seen']), schedule: () => 0, cancel: () => {},
  });
  return { service, events };
}

const revealCall = (agent) => ['/reveal', { sessionId: agent === 'codex' ? 'thread' : 'row', agent }, { result: true }];
const SHOW_CODEX = ['/show-chat', { agent: 'codex' }, undefined];
const OPENED = {
  claude: [revealCall('claude'), ['refresh seen']],
  codex: [revealCall('codex'), ['read', 'thread'], ['mark seen'], ['refresh seen']],
};

test('Antigravity reopens the selected conversation and gives the hub time for a cold start', async () => {
  const { service, events } = opening('antigravity', { row: { threadId: 'cascade' }, answers: { '/reveal': { opened: true } } });
  await service.revealSession('tab', 'row');
  assert.deepEqual(events, [
    ['/reveal', { sessionId: 'cascade', agent: 'antigravity' }, { result: true, timeout: 60000 }],
    ['refresh seen'],
  ]);
});

test('a row opens: Codex once its thread is in view, Claude Code on the helper\'s answer alone', async () => {
  for (const agent of AGENT_IDS) {
    const { service, events } = opening(agent, { answers: { '/reveal': { opened: true } } });
    await service.revealSession('tab', 'row');
    assert.deepEqual(events, OPENED[agent], agent);
  }
});

test('a row that cannot be opened is told in the agent\'s words, Codex with its panel shown', async () => {
  const claude = warning('The conversation could not be opened.', 'Select the conversation from the chat history or try again.');
  const codex = (detail) => warning('The Codex conversation could not be opened.', detail);
  const other = codex('Worktabs tried to open the Codex chat sidebar. Select the conversation from its history, or update the Codex extension and try again.');
  const missing = codex('The Codex extension is not installed in this tab. Import it in Settings, then try again.');
  for (const [agent, answer, told] of [
    ['claude', { opened: false }, [claude]],
    ['claude', false, [claude]],
    ['codex', { opened: false, reason: 'open-failed' }, [SHOW_CODEX, other]],
    ['codex', { opened: false, reason: 'missing-extension' }, [SHOW_CODEX, missing]],
    ['codex', false, [SHOW_CODEX, other]],
  ]) {
    const { service, events } = opening(agent, { answers: { '/reveal': answer } });
    await service.revealSession('tab', 'row');
    assert.deepEqual(events, [revealCall(agent), ...told], `${agent} ${JSON.stringify(answer)}`);
  }
});

test('a temporary thread is not asked for, only explained', async () => {
  const codex = opening('codex', { row: { ephemeral: true } });
  await codex.service.revealSession('tab', 'row');
  assert.deepEqual(codex.events, [SHOW_CODEX, warning('The Codex conversation could not be restored.',
    'This is a temporary Codex thread without saved history. Return to the panel that created it.')]);
  // Claude Code has no such thread: its rows are asked for as any other.
  const claude = opening('claude', { row: { ephemeral: true }, answers: { '/reveal': { opened: true } } });
  await claude.service.revealSession('tab', 'row');
  assert.deepEqual(claude.events, OPENED.claude);
});

test('a new chat is asked for in the form each helper answers', async () => {
  for (const [agent, answer, opened] of [
    ['claude', true, true], ['claude', false, false],
    ['codex', { opened: true }, true], ['codex', { opened: false, reason: 'open-failed' }, false], ['codex', false, false],
  ]) {
    const { service, events } = opening(agent, { answers: { '/new-conversation': answer } });
    assert.equal(await service.newChat('/repo'), opened, `${agent} ${JSON.stringify(answer)}`);
    assert.deepEqual(events, [['/new-conversation', { agent, fresh: true }, { result: agent === 'codex' }],
      ...(opened ? [] : [['message', { type: 'warning', message: 'The new chat could not be opened.' }]])]);
  }
});

test('a Codex thread that fails to restore later is explained with its panel; Claude Code reports none', async () => {
  for (const agent of AGENT_IDS) {
    const { service, events } = opening(agent, { answers: { '/reveal': { opened: true } } });
    await service.revealSession('tab', 'row');
    service.restoreFailed('tab', 'row');
    assert.deepEqual(events, [...OPENED[agent], ...(agent === 'claude' ? [] : [SHOW_CODEX,
      warning('The Codex conversation could not be restored.',
        'The saved thread may have been archived, deleted, or moved to another Codex home. Select an available conversation from the Codex chat history.')])], agent);
  }
});

// The first conversation of a new worktree of `agent`, whose page has a Codex chat that answers
// the task's script with `filled`.
async function firstTask(agent, { answer, prompt = 'Task', filled = { filled: true }, assignment = null }) {
  const events = [];
  const base = `http://127.0.0.1:5001/stable${WEBVIEW_FRAME}`;
  const host = { url: `${base}index.html?extensionId=openai.chatgpt` };
  const frame = { url: `${base}fake.html`, parent: host, executeJavaScript: async () => { events.push(['task script']); return filled; } };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    mainFrame: { framesInSubtree: [host, frame] },
    executeJavaScript: async (script) => {
      if (script === VISIBLE_CHAT_FRAMES_SCRIPT) return [host.url];
      if (script !== CHAT_WIDTH_SCRIPT) return null;
      events.push(['size the chat']);
      return { chat: 300, shared: 1200 };
    },
  });
  const tab = { id: 'w', folder: path.resolve('repo-fix'), server: 'running', repoLookup: Promise.resolve(null), view: { webContents: contents } };
  const panel = createChatPanel({
    tabs: new Map([['w', tab]]), runCheck: () => () => true, tabAgent: () => agent,
    panelWidths: { get: () => null, remember() {} },
    callHelper: async (_tab, route, body, options) => { events.push([route, body, options]); return route === '/new-conversation' ? answer : true; },
    messageBox: async (options) => { events.push(['message', options]); return { response: 1 }; },
    copy: (text) => events.push(['copy', text]), late: () => new Promise(() => {}),
  });
  await panel.startFirstConversation(tab, prompt, assignment);
  return events;
}

const newCall = (agent, prompt) => ['/new-conversation', { agent, ...(prompt ? { prompt } : {}) }, { result: agent === 'codex' }];
const recovery = (agent, label) => [
  ['/show-chat', { agent }, undefined],
  ['message', { type: 'warning', message: 'The task could not be put in the new conversation.',
    detail: `Open a new ${label} conversation and paste this task. Worktabs has not sent it.\n\nTask`,
    buttons: ['Close', 'Copy task'], defaultId: 0, cancelId: 0 }],
  ['copy', 'Task'],
];
const SIZE = ['size the chat'];

test('a first task goes in by the helper for Claude Code and by a script in the chat for Codex', async () => {
  assert.deepEqual(await firstTask('claude', { answer: true }), [newCall('claude', 'Task'), SIZE]);
  assert.deepEqual(await firstTask('claude', { answer: true, prompt: null }), [newCall('claude'), SIZE]);
  assert.deepEqual(await firstTask('codex', { answer: { opened: true } }), [newCall('codex', 'Task'), SIZE, ['task script']]);
  assert.deepEqual(await firstTask('codex', { answer: { opened: true }, prompt: null }), [newCall('codex'), SIZE]);
});

test('a first task that cannot go in is offered to copy, unless a local MCP assignment sent it', async () => {
  assert.deepEqual(await firstTask('claude', { answer: false }), [newCall('claude', 'Task'), ...recovery('claude', 'Claude Code'), SIZE]);
  assert.deepEqual(await firstTask('codex', { answer: { opened: false, reason: 'open-failed' } }),
    [newCall('codex', 'Task'), ...recovery('codex', 'Codex'), SIZE]);
  assert.deepEqual(await firstTask('codex', { answer: { opened: true }, filled: { filled: false, reason: 'input-rejected' } }),
    [newCall('codex', 'Task'), SIZE, ['task script'], ...recovery('codex', 'Codex')]);
  for (const agent of AGENT_IDS) {
    const assignment = { provider: agent, current: () => true };
    const answer = agent === 'codex' ? { opened: false } : false;
    assert.deepEqual(await firstTask(agent, { answer, assignment }), [newCall(agent, 'Task'), SIZE]);
  }
});

// The helper extension's bridge over a VS Code that records its commands and setting writes.
// `unavailable`: commands that fail. `location`: what inspect says of claudeCode.preferredLocation.
function helper({ unavailable = [], location = { defaultValue: 'panel' } } = {}) {
  const log = [];
  const commands = {};
  let handle;
  const vscode = {
    commands: {
      registerCommand(name, run) { commands[name] = run; },
      executeCommand: async (...args) => {
        log.push(args);
        if (unavailable.includes(args[0])) throw new Error('Unavailable command');
      },
    },
    workspace: {
      isTrusted: true,
      getConfiguration: (section) => ({ inspect: () => (section === 'claudeCode' ? location : undefined),
        update: async (key, value, target) => { log.push(['setting', key, value ?? 'unset', target]); } }),
    },
    window: { onDidChangeActiveColorTheme() {}, tabGroups: { onDidChangeTabs() {} } },
    ConfigurationTarget: { Global: 'global' },
    env: { uriScheme: 'code-oss' },
    Uri: { from: (value) => value },
    extensions: { getExtension: () => ({ activate: async () => { log.push(['activate']); } }) },
  };
  const http = { createServer: (handler) => { handle = handler; return { listen() {} }; } };
  const crypto = { randomBytes: () => Buffer.from('token') };
  const dir = path.join(__dirname, '..', 'helper-extension');
  const context = {
    module: {}, process: { env: { WORKTABS_HOOK_URL: 'fixture' } },
    require: (name) => (name.startsWith('./') ? require(path.join(dir, name)) : { vscode, http, crypto }[name] || {}),
  };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'extension.js'), 'utf8'), context);
  context.module.exports.activate({ subscriptions: [] });
  log.length = 0;
  // Resolves what the request ran, its status and its body.
  const post = (url, body) => new Promise((resolve) => {
    const listeners = {};
    const req = { method: 'POST', url, headers: { 'x-helper-token': Buffer.from('token').toString('hex') },
      setEncoding() {}, on(event, listener) { listeners[event] = listener; } };
    let status;
    handle(req, { writeHead(code) { status = code; },
      end(text) { resolve({ ran: JSON.parse(JSON.stringify(log.splice(0))), status, body: text && JSON.parse(text) }); } });
    listeners.data(JSON.stringify(body));
    listeners.end();
  });
  return Object.assign(post, { commands });
}

const open = (session, prompt) => ['claude-vscode.editor.open', session, prompt, null, null, null, { programmatic: 'honor-preferred-location' }];
const inSidebar = (command) => [['setting', 'preferredLocation', 'sidebar', 'global'], command, ['setting', 'preferredLocation', 'unset', 'global']];
const FOCUS = ['claudeVSCodeSidebarSecondary.focus'];

test('the helper drives the Claude Code chat with that extension\'s commands', async () => {
  const post = helper();
  const ask = (route, body = {}) => post(route, { agent: 'claude', ...body });
  assert.deepEqual(await ask('/reveal', { sessionId: 'chat' }), { ran: inSidebar(open('chat', null)), status: 200, body: { opened: true } });
  assert.deepEqual(await ask('/new-conversation', { fresh: true }), { ran: [FOCUS, ['claude-vscode.newConversation']], status: 200, body: undefined });
  assert.deepEqual(await ask('/new-conversation', { prompt: 'Task' }), { ran: inSidebar(open(null, 'Task')), status: 200, body: undefined });
  assert.deepEqual(await ask('/new-conversation'), { ran: [FOCUS], status: 200, body: undefined });
  assert.deepEqual(await ask('/show-chat'), { ran: [['claudeVSCodeSidebarSecondary.open', { preserveFocus: true }]], status: 200, body: undefined });

  // The workspace's settings decide where conversations open, and there is no secondary side bar.
  const decided = helper({ location: { workspaceValue: 'panel' },
    unavailable: ['claudeVSCodeSidebarSecondary.focus', 'claudeVSCodeSidebarSecondary.open'] });
  const askDecided = (route, body = {}) => decided(route, { agent: 'claude', ...body });
  assert.deepEqual(await askDecided('/reveal', { sessionId: 'chat' }),
    { ran: [FOCUS, ['claudeVSCodeSidebar.focus']], status: 200, body: { opened: false } });
  assert.deepEqual((await askDecided('/new-conversation', { prompt: 'Task' })).ran, [open(null, 'Task')]);
  assert.deepEqual((await askDecided('/show-chat')).ran,
    [['claudeVSCodeSidebarSecondary.open', { preserveFocus: true }], ['claudeVSCodeSidebar.open', { preserveFocus: true }]]);
});

test('the helper drives the Codex chat with that extension\'s commands', async () => {
  const post = helper();
  const ask = (route, body = {}) => post(route, { agent: 'codex', ...body });
  const sidebar = ['chatgpt.openSidebar'];
  assert.deepEqual(await ask('/reveal', { sessionId: 'thread' }), { status: 200, body: { opened: true },
    ran: [['activate'], sidebar, ['_workbench.open', { scheme: 'code-oss', authority: 'openai.chatgpt', path: '/local/thread' }]] });
  for (const body of [{ fresh: true }, { prompt: 'Task' }, {}]) {
    assert.deepEqual(await ask('/new-conversation', body), { ran: [['activate'], ['chatgpt.newChat']], status: 200, body: { opened: true } });
  }
  assert.deepEqual(await ask('/show-chat'), { ran: [['chatgpt.openSidebar', { preserveFocus: true }]], status: 200, body: undefined });
  const older = helper({ unavailable: ['chatgpt.openSidebar'] });
  assert.deepEqual((await older('/show-chat', { agent: 'codex' })).ran, [['chatgpt.openSidebar', { preserveFocus: true }], ['chatgpt.newChat']]);
});

test('Codex can show a file in the file manager with the command only desktop VS Code has', () => {
  const { commands } = helper();
  assert.equal(typeof commands.revealFileInOS, 'function');
  assert.equal(commands.revealFileInOS, commands['worktabs.revealInExplorer']);
});
