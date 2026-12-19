// The claude wrapper in WSL (src/wsl/wsl-claude-wrap.sh), which claude-wrap.exe is on Windows.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { HookServer } = require('../src/conversations/hooks');
const { tempDir } = require('./support');
const { MCP_ARGS, MCP_KEYS, MCP_TOKEN, keyEnv, serveAgentToken, settingsCases, tokenEnv } = require('./wrap-fixture');

const WRAPPER = path.join(__dirname, '..', 'src', 'wsl', 'wsl-claude-wrap.sh');
const skip = process.platform === 'win32' ? 'needs a POSIX shell' : false;

// The stand-in for claude as one program (see settingsCases). Writes each argument on a line.
const ARGS_CHILD = '#!/bin/sh\nprintf \'%s\\n\' "$@"\n';

test('the WSL wrapper puts the app\'s settings before claude\'s arguments, so a subcommand takes them too', { skip }, (t) => {
  const dir = tempDir(t);
  const child = path.join(dir, 'args-child');
  fs.writeFileSync(child, ARGS_CHILD, { mode: 0o755 });
  const settings = path.join(dir, 'hook settings.json');

  for (const { args, expected } of settingsCases(settings)) {
    // Run in a WSL tab, the tests must not ask that tab's app for a token.
    const out = execFileSync('sh', [WRAPPER, child, ...args], { env: { ...process.env, WORKTABS_CLAUDE_SETTINGS: settings, WORKTABS_NODE: '' } }).toString();
    assert.deepEqual(out.split('\n').slice(0, -1), expected, `with ${args.join(' ') || 'no arguments'}`);
  }
});

// Reports what reached claude: its arguments, its token and the agents' keys.
const MCP_CHILD = [
  '#!/bin/sh',
  'printf \'%s\\n\' "$@"',
  `printf 'token=%s\\n' "$${tokenEnv}"`,
  `printf 'keys=%s%s\\n' "$${keyEnv.claude}" "$${keyEnv.codex}"`,
].join('\n') + '\n';

test('the WSL wrapper gets claude its local MCP token through the agent, only in its environment', { skip, timeout: 30000 }, async (t) => {
  const dir = tempDir(t);
  const child = path.join(dir, 'mcp-child');
  fs.writeFileSync(child, MCP_CHILD, { mode: 0o755 });
  const settings = path.join(dir, 'hook settings.json');
  // Answers as the app does through the WSL agent (HookServer.tokenAnswer).
  const server = new HookServer();
  await server.listen();
  t.after(() => server.close());
  const run = async (/** @type {Record<string, string>} */ extra = {}) => {
    // A token claude would inherit from another session must not reach it.
    const proc = spawn('sh', [WRAPPER, child, 'auth', 'status'], { env: { ...process.env, WORKTABS_HOOK_URL: server.url,
      WORKTABS_HOOK_TOKEN: server.token, WORKTABS_TAB_ID: 'tab1', WORKTABS_NODE: process.execPath, WORKTABS_CLAUDE_SETTINGS: settings,
      [tokenEnv]: 'cd'.repeat(32), ...MCP_KEYS, ...extra } });
    let out = '';
    proc.stdout.on('data', (chunk) => (out += chunk));
    await new Promise((resolve) => proc.on('close', resolve));
    return { lines: out.split('\n').slice(0, -1), pid: String(proc.pid) };
  };
  const none = ['--settings', settings, 'auth', 'status', 'token=', 'keys='];

  let calls = serveAgentToken(server);
  const on = await run();
  assert.deepEqual(on.lines, [...MCP_ARGS, '--settings', settings, 'auth', 'status', `token=${MCP_TOKEN}`, 'keys=']);
  // The wrapper's own id, which claude takes over.
  assert.deepEqual(calls, [['issue', 'claude', 'tab1', on.pid, 'claude-key']]);
  assert.deepEqual((await run({ WORKTABS_CLAUDE_SETTINGS: '' })).lines, [...MCP_ARGS, 'auth', 'status', `token=${MCP_TOKEN}`, 'keys=']);

  calls = serveAgentToken(server, { on: false });
  assert.deepEqual((await run()).lines, none);
  assert.equal(calls.length, 1);
  // Without the node to ask with, or without its key, it does not ask.
  calls = serveAgentToken(server);
  assert.deepEqual((await run({ WORKTABS_NODE: '' })).lines, none);
  assert.deepEqual((await run({ [keyEnv.claude]: '' })).lines, none);
  assert.deepEqual(calls, []);
  // An answer that is not a token gives claude nothing.
  server.agentTokens = { issue: () => ({ token: 'not-a-token', args: MCP_ARGS }), release: () => {}, call: () => {} };
  assert.deepEqual((await run()).lines, none);
});
