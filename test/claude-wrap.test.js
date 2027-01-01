// claude-wrap.exe, built from native/ClaudeWrap.cs and ChildProcess.cs with the C# compiler that
// comes with Windows. Runs on Windows only.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { HookServer } = require('../src/conversations/hooks');
const { tempDir } = require('./support');
const { EXPECTED_CODE, EXPECTED_ERR, EXPECTED_OUT, MCP_ARGS, MCP_KEYS, MCP_TOKEN, keyEnv, REORDERED, USAGE, runWrapper, serveAgentToken, settingsCases, tokenEnv,
  writeChild } = require('./wrap-fixture');

const CSC = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const skip = process.platform !== 'win32' || !fs.existsSync(CSC) ? 'needs Windows and its C# compiler' : false;

function buildWrapper(dir) {
  const exe = path.join(dir, 'claude-wrap.exe');
  execFileSync(CSC, ['-nologo', '-target:exe', '-platform:x64', `-out:${exe}`, path.join(__dirname, '..', 'native', 'ClaudeWrap.cs'), path.join(__dirname, '..', 'native', 'ChildProcess.cs')]);
  return exe;
}

test('claude-wrap.exe passes claude\'s output through as it comes, and posts the rate_limit_event lines', { skip, timeout: 60000 }, async (t) => {
  const dir = tempDir(t);
  const exe = buildWrapper(dir);
  const claude = writeChild(dir);

  const server = new HookServer();
  await server.listen();
  t.after(() => server.close());
  const usage = [];
  const hooks = [];
  server.on('usage', (input) => usage.push(input));
  server.on('hook', (...args) => hooks.push(args));

  const env = { ...process.env, WORKTABS_HOOK_URL: server.url, WORKTABS_HOOK_TOKEN: server.token, WORKTABS_TAB_ID: 'tab1' };
  delete env.WORKTABS_CLAUDE_SETTINGS;
  const { code, out, err } = await runWrapper(exe, claude, env);

  assert.equal(code, EXPECTED_CODE);
  assert.equal(out, EXPECTED_OUT);
  assert.equal(err, EXPECTED_ERR);
  // Posted in order, before the wrapper exits.
  assert.deepEqual(usage, [JSON.parse(USAGE), JSON.parse(REORDERED)]);
  assert.deepEqual(hooks, []);
});

// The stand-in for claude as one program (see settingsCases). Writes each argument on a line.
const ARGS_CHILD = 'static class ArgsChild { static void Main(string[] args) { foreach (string arg in args) System.Console.Write(arg + "\\n"); } }';

test('claude-wrap.exe puts the app\'s settings before claude\'s arguments, so a subcommand takes them too', { skip, timeout: 60000 }, async (t) => {
  const dir = tempDir(t);
  const exe = buildWrapper(dir);
  const source = path.join(dir, 'args-child.cs');
  fs.writeFileSync(source, ARGS_CHILD);
  const child = path.join(dir, 'args-child.exe');
  execFileSync(CSC, ['-nologo', '-target:exe', `-out:${child}`, source]);
  // A space, so the wrapper has to quote it.
  const settings = path.join(dir, 'hook settings.json');

  for (const { args, expected } of settingsCases(settings)) {
    const out = execFileSync(exe, [child, ...args], { env: { ...process.env, WORKTABS_CLAUDE_SETTINGS: settings } }).toString();
    assert.deepEqual(out.split('\n').slice(0, -1), expected, `with ${args.join(' ') || 'no arguments'}`);
  }
});

test('claude-wrap.exe --hook passes on the session inbox that claude gives hooks', { skip, timeout: 60000 }, async (t) => {
  const dir = tempDir(t);
  const exe = buildWrapper(dir);
  const server = new HookServer();
  await server.listen();
  t.after(() => server.close());
  const hooks = [];
  const inboxes = [];
  server.on('hook', (...args) => hooks.push(args));
  server.on('claude-inbox', (...args) => inboxes.push(args));
  const pipe = '\\\\.\\pipe\\LOCAL\\cc-msg-test';
  const env = { ...process.env, WORKTABS_HOOK_URL: server.url, WORKTABS_HOOK_TOKEN: server.token, WORKTABS_TAB_ID: 'tab1',
    WORKTABS_PROC_ID: '4242', CLAUDE_CODE_MESSAGING_SOCKET: pipe, CLAUDE_CODE_MESSAGING_TOKEN: 'tok' };
  const input = { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' };
  const proc = spawn(exe, ['--hook'], { env });
  proc.stdin.end(JSON.stringify(input));
  assert.equal(await new Promise((resolve) => proc.on('close', resolve)), 0);
  assert.deepEqual(hooks, [['tab1', input, '4242']]);
  assert.deepEqual(inboxes, [['tab1', '4242', 's1', { socket: pipe, token: 'tok' }, 'startup']]);
});

// Writes its arguments, then the token variable and both keys it got ("-" for none), a line each.
const ENV_CHILD = 'static class EnvChild { static void Main(string[] args) { foreach (string arg in args) System.Console.Write(arg + "\\n"); '
  + 'foreach (string name in new[] { "' + [tokenEnv, keyEnv.claude, keyEnv.codex].join('", "') + '" }) '
  + 'System.Console.Write((System.Environment.GetEnvironmentVariable(name) ?? "-") + "\\n"); } }';

test('claude-wrap.exe gets claude its local MCP token, only in its environment, and gives it back', { skip, timeout: 60000 }, async (t) => {
  const dir = tempDir(t);
  const exe = buildWrapper(dir);
  const source = path.join(dir, 'env-child.cs');
  fs.writeFileSync(source, ENV_CHILD);
  const child = path.join(dir, 'env-child.exe');
  execFileSync(CSC, ['-nologo', '-target:exe', `-out:${child}`, source]);
  const settings = path.join(dir, 'hook settings.json');
  const server = new HookServer();
  await server.listen();
  t.after(() => server.close());

  const run = () => new Promise((resolve) => {
    const env = { ...process.env, WORKTABS_HOOK_URL: server.url, WORKTABS_HOOK_TOKEN: server.token, WORKTABS_TAB_ID: 'tab1',
      WORKTABS_CLAUDE_SETTINGS: settings, [tokenEnv]: 'cd'.repeat(32), ...MCP_KEYS };
    const proc = spawn(exe, [child, 'auth', 'status', '--json'], { env });
    let out = '';
    proc.stdout.on('data', (chunk) => (out += chunk));
    proc.on('close', () => resolve({ lines: out.split('\n').slice(0, -1), pid: String(proc.pid) }));
  });

  let calls = serveAgentToken(server);
  const on = await run();
  // In front of a subcommand too, which takes it there as --settings.
  // Neither key reaches claude.
  assert.deepEqual(on.lines, [...MCP_ARGS, '--settings', settings, 'auth', 'status', '--json', MCP_TOKEN, '-', '-']);
  assert.deepEqual(calls, [['issue', 'claude', 'tab1', on.pid, 'claude-key'], ['release', 'claude', 'tab1', on.pid, 'claude-key']]);

  calls = serveAgentToken(server, { on: false });
  const off = await run();
  assert.deepEqual(off.lines, ['--settings', settings, 'auth', 'status', '--json', '-', '-', '-']);
  assert.deepEqual(calls, [['issue', 'claude', 'tab1', off.pid, 'claude-key']]);
});
