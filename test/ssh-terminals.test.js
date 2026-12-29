const assert = require('node:assert/strict');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const { tempDir } = require('./support');
const { SshTerminals } = require('../src/wsl/ssh-terminals');

async function fixture(t) {
  const dir = tempDir(t);
  const shells = [];
  const killed = [];
  const terminals = new SshTerminals('/work', '/profile', async pid => { killed.push(pid); }, (command, options) => {
    const shell = {
      pid: shells.length + 10, command, options, input: '',
      onData(listener) { this.output = listener; },
      onExit(listener) { this.exit = listener; },
      write(data) { this.input += data; },
      resize(cols, rows) { this.size = [cols, rows]; },
    };
    shells.push(shell);
    return shell;
  });
  t.after(() => terminals.stop());
  let n = 0;
  async function start(loginEnv) {
    const file = path.join(dir, 'editor-' + ++n);
    const env = terminals.start(file, process.execPath, loginEnv);
    const token = env.WORKTABS_TERMINAL_TOKEN;
    assert.ok(token);
    return (key = token, resume) => {
      const client = net.connect(env.WORKTABS_TERMINAL_SOCKET);
      const lines = readline.createInterface({ input: client })[Symbol.asyncIterator]();
      const send = msg => client.write(JSON.stringify(msg) + '\n');
      const read = async () => JSON.parse((await lines.next()).value);
      send({ token: key, resume });
      return { client, send, read };
    };
  }
  return { terminals, shells, killed, start };
}

const linux = { skip: process.platform !== 'linux', timeout: 5000 };

test('SSH terminal output and input stay with the right process across editor restarts', linux, async t => {
  const { terminals, shells, killed, start } = await fixture(t);
  const open = await start();
  const a = open();
  assert.deepEqual((await a.read()).restore, []);
  for (const id of ['one', 'two']) {
    a.send({ op: 'create', id, columns: 82, rows: 24 });
    assert.equal((await a.read()).id, id);
  }
  assert.equal(shells.length, 2);
  assert.equal(shells[0].options.cwd, '/work');
  assert.equal(shells[0].options.cols, 82);
  assert.equal(shells[0].options.env.WORKTABS_HOOK_TOKEN, undefined);
  const closed = once(a.client, 'close');
  terminals.detach();
  await closed;
  assert.throws(() => terminals.check('/other', '/profile'), /folder/);
  assert.throws(() => terminals.check('/work', '/other'), /profile/);
  shells[0].output('hidden' + 'x'.repeat(300000) + 'last\x1b[6n');
  shells[1].output('second');
  const b = (await start())();
  assert.deepEqual((await b.read()).restore, ['one', 'two']);
  b.send({ op: 'attach', id: 'one' });
  const replay = await b.read();
  assert.ok(replay.data.length <= 262144);
  assert.match(replay.data, /last$/);
  assert.doesNotMatch(replay.data, /hidden|\x1b|second/);
  b.send({ op: 'attach', id: 'two' });
  assert.equal((await b.read()).data, 'second');
  b.send({ op: 'resize', id: 'two', columns: 120, rows: 35 });
  b.send({ op: 'input', id: 'two', data: 'echo ok\r' });
  b.send({ op: 'kill', id: 'one' });
  assert.equal((await b.read()).closed, true);
  assert.deepEqual(shells[1].size, [120, 35]);
  assert.deepEqual(shells.map(s => s.input), ['', 'echo ok\r']);
  assert.deepEqual(killed, [10]);
  await terminals.stop();
  assert.deepEqual(killed, [10, 11]);
});

test('a stale or unauthenticated client cannot take control or stop the new attachment', linux, async t => {
  const { shells, start } = await fixture(t);
  const open = await start();
  const a = open();
  const { lease } = await a.read();
  a.send({ op: 'create', id: 'one' });
  await a.read();
  const bad = open('incorrect');
  await once(bad.client, 'close');
  shells[0].output('attached');
  assert.equal((await a.read()).data, 'attached');
  const gone = once(a.client, 'close');
  const b = open();
  assert.deepEqual((await b.read()).restore, ['one']);
  await gone;
  assert.ok(lease);
  const stale = open(undefined, lease);
  assert.equal((await stale.read()).replaced, true);
  b.send({ op: 'attach', id: 'one' });
  assert.equal((await b.read()).data, 'attached');
  shells[0].output('still active');
  assert.equal((await b.read()).data, 'still active');
  shells[0].exit({});
  assert.equal((await b.read()).closed, true);
});

test('a trusted helper restores a running shell and distinguishes display teardown from Kill Terminal', linux, async t => {
  const { installSshTerminals } = require('../helper-extension/ssh-terminals');
  const { terminals, shells, killed } = await fixture(t);
  const file = path.join(tempDir(t), 'editor');
  const env = terminals.start(file, process.execPath);
  const context = { subscriptions: [] };
  const vscode = {
    workspace: { isTrusted: false },
    TerminalExitReason: { User: 3 },
    EventEmitter: class {
      event = callback => { this.callback = callback; };
      fire(data) { this.callback?.(data); }
      dispose() {}
    },
    TerminalProfile: class { constructor(options) { this.options = options; } },
  };
  installSshTerminals(vscode, context, assert.fail, env);
  assert.equal(context.subscriptions.length, 0);
  vscode.workspace.isTrusted = true;
  let profile;
  let close;
  let announced;
  const registered = new Promise(resolve => { announced = resolve; });
  let restore;
  const restored = new Promise(resolve => { restore = resolve; });
  vscode.window = {
    registerTerminalProfileProvider(id, provider) { profile = provider; },
    onDidCloseTerminal(fn) { close = fn; },
    createTerminal(options) { return { show() { restore(options); } }; },
  };
  const open = ({ pty }) => new Promise(resolve => {
    pty.onDidWrite(resolve);
    pty.open({ columns: 90, rows: 28 });
  });
  installSshTerminals(vscode, context, announced, env);
  const original = profile.provideTerminalProfile().options;
  await open(original);
  terminals.send({ announce: true });
  await registered;
  const cancelled = profile.provideTerminalProfile().options;
  await open(cancelled);
  const before = terminals.client;
  const received = [];
  original.pty.onDidWrite(text => received.push(text));
  original.pty.handleInput('first');
  const wait = require('node:timers/promises').setTimeout;
  for (let i = 0; i < 100 && !shells[0].input; i++) await wait(10);
  shells[0].output('before');
  for (let i = 0; i < 100 && !received.length; i++) await wait(10);
  before.destroy();
  for (let i = 0; i < 20 && terminals.client; i++) await wait(5);
  close({ creationOptions: cancelled, exitStatus: { reason: 3 } });
  shells[0].output('during');
  for (let i = 0; i < 120 && received.length < 2; i++) await wait(10);
  assert.deepEqual(received, ['before', 'during']);
  assert.equal(shells.length, 2);
  for (let i = 0; i < 50 && !killed.length; i++) await wait(10);
  assert.deepEqual(killed, [11]);
  assert.equal(shells[0].input, 'first');
  assert.notEqual(terminals.client, before);
  close({ creationOptions: original, exitStatus: { reason: 1 } });
  context.subscriptions.at(-1).dispose();
  assert.deepEqual(killed, [11]);
  shells[0].output('still here');
  installSshTerminals(vscode, context, announced, env);
  const returned = await restored;
  assert.equal(returned.name, original.name);
  assert.equal(await open(returned), 'beforeduringstill here');
  returned.pty.handleInput('next');
  close({ creationOptions: returned, exitStatus: { reason: 3 } });
  const { setTimeout: sleep } = require('node:timers/promises');
  for (let i = 0; i < 50 && killed.length < 2; i++) await sleep(10);
  assert.equal(shells[0].input, 'firstnext');
  assert.deepEqual(killed, [11, 10]);
  context.subscriptions.at(-1).dispose();
});

test('supervised shells use login PATH and omit Worktabs credentials', linux, async t => {
  const { shells, start } = await fixture(t);
  const open = await start(Promise.resolve({
    PATH: '/login/bin:/bin', WORKTABS_HOOK_TOKEN: 'secret', PASSWORD: 'secret', HASHED_PASSWORD: 'secret',
  }));
  const a = open();
  await a.read();
  a.send({ op: 'create', id: 'one' });
  await a.read();
  assert.deepEqual(Object.keys(shells[0].options.env), ['PATH']);
  assert.equal(shells[0].options.env.PATH, '/login/bin:/bin');
});

test('a slow helper can restore all 32 full histories and continue receiving output', { ...linux, timeout: 15000 }, async t => {
  const { shells, start, terminals } = await fixture(t);
  const open = await start();
  const a = open();
  await a.read();
  const ids = Array.from({ length: 32 }, (_, i) => String(i));
  for (const id of ids) {
    a.send({ op: 'create', id });
    await a.read();
  }
  const gone = once(a.client, 'close');
  a.client.destroy();
  await gone;
  for (const [index, shell] of shells.entries()) shell.output('x'.repeat(262144) + 'end ' + index);
  const b = open();
  assert.deepEqual((await b.read()).restore, ids);
  b.client.pause();
  for (const id of ids) b.send({ op: 'attach', id });
  const wait = require('node:timers/promises').setTimeout;
  await wait(80);
  assert.ok(terminals.client && !terminals.client.destroyed);
  assert.ok(terminals.client.writableLength < 2 * 1024 * 1024);
  b.client.resume();
  const restored = new Set();
  for (const _id of ids) {
    const { id, data } = await b.read();
    restored.add(id);
    assert.ok(data.endsWith('end ' + id));
  }
  assert.equal(restored.size, 32);
  b.client.pause();
  for (let i = 0; i < 48; i++) shells[0].output('y'.repeat(131072));
  shells[0].output('final');
  assert.ok(!terminals.client.destroyed);
  b.client.resume();
  for (;;) {
    const msg = await b.read();
    if (msg.data.endsWith('final')) break;
  }
  b.send({ op: 'input', id: '0', data: 'continue' });
  for (let i = 0; i < 100 && !shells[0].input; i++) await wait(10);
  assert.equal(shells[0].input, 'continue');
});
