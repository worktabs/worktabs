// A request or a lookup that names no agent Worktabs knows is refused. It must not take another
// agent's path, which would run that agent's commands under the wrong name.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('node:vm');
const { authenticationMessage, resolveAgentCli } = require('../src/agents/agent-cli');
const { suggestBranch } = require('../src/repos/task');

// The helper extension's bridge, as the app calls it, over a VS Code that records its commands.
function helperBridge() {
  const commands = [];
  let handle;
  const vscode = {
    commands: { registerCommand() {}, executeCommand: async (command) => { commands.push(command); } },
    workspace: { isTrusted: true, getConfiguration: () => ({ inspect: () => undefined }) },
    window: { onDidChangeActiveColorTheme() {}, tabGroups: { onDidChangeTabs() {} } },
  };
  const http = { createServer: (handler) => { handle = handler; return { listen() {} }; } };
  const crypto = { randomBytes: () => Buffer.from('token') };
  const helper = path.join(__dirname, '..', 'helper-extension');
  const context = {
    module: {}, process: { env: { WORKTABS_HOOK_URL: 'fixture' } },
    require: (name) => (name.startsWith('./') ? require(path.join(helper, name)) : { vscode, http, crypto }[name] || {}),
  };
  vm.runInNewContext(fs.readFileSync(path.join(helper, 'extension.js'), 'utf8'), context);
  context.module.exports.activate({ subscriptions: [] });
  // What activation runs is not a request's doing.
  commands.length = 0;
  const post = (url, body) => new Promise((resolve) => {
    const listeners = {};
    const req = {
      method: 'POST', url, headers: { 'x-helper-token': Buffer.from('token').toString('hex') },
      setEncoding() {}, on(event, listener) { listeners[event] = listener; },
    };
    let status;
    handle(req, { writeHead(code) { status = code; }, end() { resolve(status); } });
    listeners.data(JSON.stringify(body));
    listeners.end();
  });
  return { commands, post };
}

test('the helper refuses a request that names another agent or none', async () => {
  const { commands, post } = helperBridge();
  for (const route of ['/reveal', '/new-conversation', '/show-chat']) {
    for (const body of [{}, { agent: 'other', sessionId: 'chat' }, { agent: 'constructor' }]) {
      assert.equal(await post(route, body), 500, `${route} ${JSON.stringify(body)}`);
    }
  }
  assert.deepEqual(commands, []);
  assert.equal(await post('/show-chat', { agent: 'claude' }), 200);
  assert.equal(await post('/show-chat', { agent: 'codex' }), 200);
  assert.deepEqual(commands, ['claudeVSCodeSidebarSecondary.open', 'chatgpt.openSidebar']);
});

test('the app refuses an unknown agent’s CLI and branch suggestion', async () => {
  const unknown = /Unknown agent/;
  await assert.rejects(resolveAgentCli('', 'other', { extensionsDir: __dirname }), unknown);
  await assert.rejects(suggestBranch(__dirname, { kind: 'text', text: 'Work' }, { agent: 'other', ask: async () => 'fix/work' }), unknown);
  assert.throws(() => authenticationMessage('other', ''), unknown);
});
