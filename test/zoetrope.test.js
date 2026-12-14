const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { graphSessions, prepareZoetrope, releaseFor, startZoetrope } = require('../src/harness/zoetrope');
const { install } = require('../src/harness/visualizer-tools');
const { createVisualizer } = require('../src/window/visualizer');

const id = '019aaaaa-0000-0000-0000-123456789012';
const hash = crypto.createHash('sha256').update('fixture').digest('hex');

test('list only persisted parent conversations with full session IDs', () => {
  const codex = { agent: 'codex', threadId: id, prompt: 'first' };
  assert.deepEqual(graphSessions([
    { id, title: 'title', prompt: 'last' }, codex, { ...codex, subagent: true }, { ...codex, ephemeral: true },
    { id: '--version' }, { id: '019a' }, { id: '/path' }, { agent: 'codex', id },
  ]), [{ provider: 'codex', id, title: 'first', state: 'idle' }, { provider: 'claude', id, title: 'title', state: 'idle' }]);
});

test('Zoetrope prefers the shown conversation, then working rows, then recent activity', () => {
  const a = { id: 'codex:stored', agent: 'codex', threadId: id, state: 'idle', since: 1 };
  const b = { id: id.replace(/.$/, '3'), state: 'working', since: 10 };
  const c = { id: id.replace(/.$/, '4'), state: 'working', since: 5 };
  const d = { id: id.replace(/.$/, '5'), state: 'done', since: 40 };
  const rows = [a, b, c, d];
  assert.equal(graphSessions(rows, [a.id])[0].id, id);
  assert.deepEqual(graphSessions(rows).map(s => s.id), [b.id, c.id, d.id, id]);
  assert.equal(graphSessions([{ ...a, ephemeral: true }, b, c], [a.id])[0].id, b.id);
  assert.equal(graphSessions([{ ...a, threadId: null }, b], [a.id])[0].id, b.id);
  assert.equal(graphSessions([d, a])[0].id, d.id);
  assert.equal(graphSessions([d])[0].state, 'idle');
  assert.equal(graphSessions([{ ...d, unread: true }])[0].state, 'done');
});

test('the pinned release covers Windows, both Macs and both WSL architectures', () => {
  assert.match(releaseFor('win32', 'x64').url, /x86_64-pc-windows-msvc\.zip$/);
  for (const arch of ['x64', 'arm64']) {
    assert.match(releaseFor('darwin', arch).url, /apple-darwin\.tar\.gz$/);
    assert.match(releaseFor('linux', arch).url, /linux-musl\.tar\.gz$/);
  }
  assert.throws(() => releaseFor('unknown', 'x64'), /unavailable/);
});

test('install checks the archive before extraction and publishes only a complete directory', async (t) => {
  const dir = tempDir(t);
  const asset = releaseFor('win32', 'x64');
  let extracts = 0;
  const net = {
    download: async (url, file, update) => {
      assert.equal(url, asset.url);
      update(1, 1);
      fs.writeFileSync(file, 'fixture');
    },
    extract: async (_, dest) => {
      extracts++;
      fs.mkdirSync(path.join(dest, asset.name));
      if (extracts > 1) fs.writeFileSync(path.join(dest, asset.name, asset.exe), 'zoe');
    },
  };
  await assert.rejects(install(dir, asset, net), /checksum/);
  assert.equal(extracts, 0);
  await assert.rejects(install(dir, { ...asset, hash }, net), /ENOENT/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await install(dir, { ...asset, hash }, net);
  assert.deepEqual(fs.readdirSync(dir), [asset.name]);
  assert.equal(fs.readFileSync(path.join(dir, asset.name, asset.exe), 'utf8'), 'zoe');
});

test('declining the first download writes nothing and a cached copy needs no network', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(prepareZoetrope(dir, null, assert.fail, {}), /code-server/);
  const manager = { codeServerDir: '/server' };
  assert.equal(await prepareZoetrope(dir, manager, async () => ({ response: 1 }), {}), null);
  assert.deepEqual(fs.readdirSync(dir), []);
  const asset = releaseFor(process.platform, process.arch);
  const local = path.join(dir, 'zoetrope', asset.name, asset.exe);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, 'fixture');
  assert.equal(await prepareZoetrope(dir, manager, assert.fail, {}), local);
});

test('WSL installs the Linux executable and license in the distribution once', async (t) => {
  const dir = tempDir(t);
  const asset = releaseFor('linux', 'x64');
  const cache = path.join(dir, 'zoetrope', asset.name);
  fs.mkdirSync(cache, { recursive: true });
  for (const name of ['LICENSE', 'zoe']) fs.writeFileSync(path.join(cache, name), name);
  const files = [];
  const manager = {
    base: '/home/test/.worktabs', codeServerDir: '/server', arch: 'amd64', exists: async () => files.length > 0,
    wsl: { writeDirect: async (file, data, mode) => files.push([file, String(data), mode]) },
  };
  const target = manager.base + '/zoetrope/' + asset.name;
  for (let i = 0; i < 2; i++) assert.equal(await prepareZoetrope(dir, manager, assert.fail, {}), target + '/zoe');
  assert.deepEqual(files, [[target + '/LICENSE', 'LICENSE', undefined], [target + '/zoe', 'zoe', '755']]);
});

test('the terminal uses code-server Node and the pinned digest on the host of the worktree', () => {
  for (const wsl of [false, true]) {
    const manager = { nodeExe: '/server/lib/node', codeServerDir: '/server', arch: 'amd64' };
    if (wsl) manager.wsl = { program: 'wsl.exe', wslArgs: (cmd, args) => ['-e', cmd, ...args] };
    const child = new EventEmitter();
    for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough();
    const output = [];
    const launch = (command, args) => {
      assert.equal(command, wsl ? 'wsl.exe' : manager.nodeExe);
      if (wsl) assert.deepEqual(args.splice(0, 2), ['-e', manager.nodeExe]);
      assert.equal(args[0], '-e');
      const options = JSON.parse(args[2]);
      assert.equal(options.exe, '/path with spaces/zoe');
      assert.equal(options.id, id);
      assert.match(options.hash, /^[0-9a-f]{64}$/);
      return child;
    };
    const terminal = startZoetrope(manager, '/path with spaces/zoe', { provider: 'codex', id, follow: true, cols: 80, rows: 24 },
      (data) => output.push(data), (failed) => output.push(failed), launch);
    child.stdout.write('graph');
    terminal.send({ type: 'input', data: 'q' });
    assert.deepEqual(JSON.parse(child.stdin.read()), { type: 'input', data: 'q' });
    terminal.stop();
    assert.equal(child.stdin.writableEnded, true);
    if (wsl) child.emit('error', new Error('unavailable'));
    child.emit('close', 0);
    assert.deepEqual(output, ['graph', wsl]);
  }
});

const request = { type: 'start', key: 'codex:' + id, follow: true, cols: 100, rows: 40 };

function setup() {
  const events = [];
  const launches = [];
  const tab = { id: 'a' };
  const state = { rows: [{ agent: 'codex', threadId: id }], prepare: async () => 'zoe' };
  const graph = createVisualizer({
    shown: () => state.shown || [],
    conversations: (key) => key === tab.id ? state.rows : [],
    prepare: () => state.prepare(),
    start: (owner, exe, options, output, exit) => {
      const messages = [];
      launches.push({ owner, exe, options, output, exit, messages });
      return { send: (msg) => messages.push(msg), stop: () => messages.push('stop') };
    },
    send: (...args) => events.push(args),
  });
  return { tab, graph, events, launches, state };
}

test('a changed default updates the picker without replacing live or replay sessions', async () => {
  for (const follow of [true, false]) {
    const { graph, events, launches, tab, state } = setup();
    const other = { id: id.replace(/.$/, '5'), state: 'working' };
    graph.sync(tab, true);
    await graph.command({ ...request, follow });
    state.rows.push(other);
    state.shown = [other.id];
    graph.sync(tab, true);
    assert.equal(events.at(-1)[1][0].id, other.id);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].options.id, id);
    assert.deepEqual(launches[0].messages, []);
  }
});

test('a graph survives Code and Harness but cannot leak to another worktree', async () => {
  const { graph, events, launches, tab } = setup();
  await graph.command(request);
  graph.sync(tab, true);
  graph.sync(tab, true);
  assert.equal(events.length, 1);
  await graph.command({ ...request, key: '--version' });
  assert.equal(events.at(-1)[0], 'stopped');
  await graph.command({ ...request, cols: -1 });
  await graph.command({ ...request, follow: 'yes' });
  assert.deepEqual(launches, []);
  await graph.command(request);
  await graph.command(request);
  assert.equal(launches.length, 1);
  const current = launches[0];
  assert.deepEqual(current.options, { provider: 'codex', id, follow: true, cols: 100, rows: 40 });
  assert.equal(events.at(-1)[0], 'started');
  current.output('activity');
  assert.deepEqual(events.at(-1), ['output', 'activity']);
  graph.sync(tab, false);
  await graph.command({ type: 'input', data: 'q' });
  assert.deepEqual(current.messages, []);
  graph.sync(tab, true);
  await graph.command({ type: 'input', data: ' ' });
  await graph.command({ type: 'resize', cols: 90, rows: 30 });
  await graph.command({ type: 'resize', cols: 90000, rows: 30 });
  graph.sync({ id: 'b' }, true);
  assert.deepEqual(current.messages, [{ type: 'input', data: ' ' }, { type: 'resize', cols: 90, rows: 30 }, 'stop']);
  current.output('stale');
  current.exit(true);
  assert.deepEqual(events.at(-1), ['sessions', []]);
});

test('cancel, archive and view changes during preparation prevent launch and errors allow retry', async () => {
  const { graph, events, launches, tab, state } = setup();
  graph.sync(tab, true);
  const pending = graph.command(request);
  graph.sync(tab, false);
  graph.sync(tab, true);
  await pending;
  const archived = graph.command(request);
  const saved = state.rows;
  state.rows = [];
  await archived;
  state.rows = saved;
  state.prepare = async () => null;
  await graph.command(request);
  state.prepare = async () => { throw new Error('offline'); };
  await graph.command(request);
  assert.match(events.at(-1)[1], /offline/);
  assert.equal(launches.length, 0);
  state.prepare = async () => 'zoe';
  await graph.command(request);
  launches[0].exit(true);
  assert.match(events.at(-1)[1], /transcript/);
  await graph.command({ ...request, follow: false });
  await graph.command({ type: 'stop' });
  assert.equal(launches[1].options.follow, false);
  assert.deepEqual(launches[1].messages, ['stop']);
});
