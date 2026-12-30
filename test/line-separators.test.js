// #768: readline ends a line at U+2028 and U+2029, which JSON.stringify leaves as they are.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { tempDir } = require('./support');

const TEXT = 'one\u2028two\u2029three \u0085 \r\n \\u2028 "日本語"';
const options = { timeout: 15000 };

let sockets = 0;
const socketPath = (t) => (process.platform === 'win32' ? `\\\\.\\pipe\\worktabs-test-${process.pid}-${++sockets}` : path.join(tempDir(t), 's'));

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('timed out');
}

test('text with line separators passes between the app and its agent in WSL, both ways', options, async (t) => {
  const { WslDistro } = require('../src/wsl/wsl');
  const distro = new WslDistro('Ubuntu');
  distro.program = process.execPath;
  distro.wslArgs = (_node, args) => args;
  const token = 'a'.repeat(32);
  const port = await distro.startAgent('node', path.join(__dirname, '..', 'src', 'wsl', 'wsl-agent.js'), token);
  t.after(() => distro.agent?.proc.kill('SIGKILL'));

  const echo = ['-e', 'process.stdin.pipe(process.stdout)'];
  const answer = await distro.request({ op: 'exec', command: process.execPath, args: echo, input: TEXT }, 5000);
  assert.equal(answer.stdout, TEXT);

  // A Team reader takes its requests as lines too.
  const output = [];
  distro.on('output', (_name, text) => output.push(text));
  const reader = "require('readline').createInterface({ input: process.stdin }).on('line', (line) => console.log(JSON.stringify(JSON.parse(line).key.length)))";
  await distro.request({ op: 'start', name: 'reader', reader: true, command: process.execPath, args: ['-e', reader] }, 5000);
  await distro.request({ op: 'readerInput', name: 'reader', request: { id: 1, key: TEXT } }, 5000);
  await until(() => output.length);
  assert.equal(output.join('').trim(), String(TEXT.length));

  const post = (route, body) => fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST', body, signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', 'X-Wrapper-Token': token, 'X-Wrapper-Tab': 'tab', 'X-Wrapper-Proc': '1' },
  });
  const events = [];
  distro.on('request', (_route, _tab, _proc, body) => events.push(JSON.parse(body).prompt));
  await post('/hook', JSON.stringify({ prompt: TEXT }));
  await until(() => events.length);
  assert.deepEqual(events, [TEXT]);
  distro.on('ask', ({ ask }) => distro.answer(ask, { status: 200, type: 'text/plain', body: TEXT }));
  assert.equal(await (await post('/agent-token', '{}')).text(), TEXT);
});

test('an SSH terminal shows and takes text with line separators without reconnecting', options, async (t) => {
  const { SshTerminals } = require('../src/wsl/ssh-terminals');
  const { installSshTerminals } = require('../helper-extension/ssh-terminals');
  let shell;
  const terminals = new SshTerminals('/work', '/profile', async () => {}, () => {
    shell = { pid: 1, input: '', onData(listener) { this.output = listener; }, onExit() {}, write(data) { this.input += data; }, resize() {} };
    return shell;
  });
  t.after(() => terminals.stop());
  const env = terminals.start(socketPath(t), process.execPath);
  let provider;
  const context = { subscriptions: [] };
  const vscode = {
    EventEmitter: class {
      event = (listener) => { this.listener = listener; };
      fire(data) { this.listener?.(data); }
      dispose() {}
    },
    TerminalProfile: class { constructor(profile) { this.options = profile; } },
    TerminalExitReason: { User: 3 },
    workspace: { isTrusted: true },
    window: { registerTerminalProfileProvider(_id, value) { provider = value; }, onDidCloseTerminal() {} },
  };
  installSshTerminals(vscode, context, () => {}, env);
  t.after(() => context.subscriptions.at(-1).dispose());
  await until(() => terminals.client);
  const { client } = terminals;
  const { pty } = provider.provideTerminalProfile().options;
  let shown = '';
  pty.onDidWrite((data) => { shown += data; });
  pty.open({ columns: 80, rows: 24 });
  await until(() => shell);
  shell.output(TEXT);
  await until(() => shown);
  pty.handleInput(TEXT);
  await until(() => shell.input);
  assert.deepEqual([shown, shell.input], [TEXT, TEXT]);
  assert.equal(terminals.client, client);
});

test('a message of the Codex extension reaches the Codex of an SSH tab whole, however it is cut', options, async (t) => {
  const { run } = require('../src/codex/codex-wrap');
  const file = socketPath(t);
  const server = http.createServer((req, res) => req.resume().on('end', () => res.end(path.resolve('codex.sock'))));
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(file, resolve));
  const start = { id: 1, method: 'turn/start', params: { text: TEXT } };
  const bytes = Buffer.from(`${JSON.stringify(start)}\n{"id":2}\r\n\n{"id":3}`);
  for (const size of [1, 7, bytes.length]) {
    const sent = [];
    class Socket extends EventEmitter {
      constructor() { super(); setImmediate(() => this.emit('open')); }
      send(line) { sent.push(line); }
      close() { setImmediate(() => this.emit('close')); }
      terminate() { this.close(); }
    }
    const input = new PassThrough();
    for (let at = 0; at < bytes.length; at += size) input.write(bytes.subarray(at, at + size));
    input.end();
    const code = await run({
      binary: 'codex', args: ['app-server'], input, output: new PassThrough(), token: async () => null, send: async () => {},
      ssh: { WORKTABS_CODEX_SOCKET: file, WORKTABS_CODEX_TOKEN: 'key' }, WebSocket: Socket,
    });
    assert.equal(code, 0);
    assert.deepEqual(sent, [JSON.stringify(start), '{"id":2}', '{"id":3}']);
  }
});

test('the Team viewer reads rows with line separators as one message', options, async () => {
  const { startWeb } = require('../src/harness/visualizer-tools');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const logs = { claude: path.resolve('claude'), codex: path.resolve('codex') };
  const web = startWeb({ nodeExe: 'node', wsl: null }, path.resolve('work'), { tool: 'office', dir: path.resolve('viewer'), logs, local: { name: 'Windows' } },
    () => {}, () => {}, () => child);
  const lines = [];
  // As visualizer-server.js reads it.
  readline.createInterface({ input: child.stdin }).on('line', (line) => lines.push(line));
  const message = { index: 1, source: { rows: [{ title: TEXT }] } };
  web.send(message);
  await until(() => lines.length);
  await sleep(20);
  web.stop();
  child.emit('close', 0);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), message);
});
