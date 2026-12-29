const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { tempDir } = require('./support');
const { WslDistro } = require('../src/wsl/wsl');
const { WslCodeServerManager } = require('../src/code-server/code-server-wsl');

const agent = require.resolve('../src/wsl/wsl-agent');
const linux = { skip: process.platform !== 'linux', timeout: 20000 };

test('the bridge refuses to start a supervisor without user lingering', linux, (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'loginctl'), '#!/bin/sh\necho no\n', { mode: 0o700 });
  const result = spawnSync(process.execPath, [agent, 'bridge'], {
    env: { PATH: dir, XDG_RUNTIME_DIR: dir }, encoding: 'utf8', input: 'private payload\n',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Linger=yes/);
  assert.doesNotMatch(result.stderr, /private payload/);
});

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await sleep(25);
  }
  assert.fail('Timed out waiting for supervisor');
}

async function supervise(t, home, file, closeClients) {
  const service = spawn(process.execPath, [file, 'supervise'], { env: { ...process.env, XDG_RUNTIME_DIR: home } });
  let log = '';
  for (const output of [service.stdout, service.stderr]) output.on('data', chunk => { log += chunk; });
  t.after(async () => {
    await closeClients();
    if (service.exitCode === null && !service.signalCode) {
      service.kill();
      await once(service, 'close');
    }
    assert.equal(log, '');
  });
  const socket = () => fs.readdirSync(home).find(name => name.endsWith('.sock'));
  // The directory entry appears before the listening callback sets its mode.
  await until(() => {
    const name = socket();
    return name && (fs.statSync(path.join(home, name)).mode & 0o777) === 0o600;
  });
}

test('SSH quit and connection loss detach a running job, explicit close stops it', linux, async (t) => {
  const home = tempDir(t);
  const folder = 'ssh://lab' + home;
  const app = path.join(home, 'app');
  const clients = [];
  const sockets = [];
  const create = (token, dataDir = app, alias = 'lab') => {
    const distro = 'ssh:' + alias;
    const wsl = new WslDistro(distro);
    // Bypass SSH, keeping the real agent upload, bridge and supervisor protocol.
    wsl.program = 'env';
    wsl.wslArgs = (command, args) => ['XDG_RUNTIME_DIR=' + home, 'PATH=' + home + ':' + process.env.PATH, command, ...args];
    const manager = new WslCodeServerManager({ distro, wsl, dataDir, persistent: true, hooks: { token },
      version: () => 'test', extensions: [], runtime: {
        prepare: () => null, pickPort: () => 5123, health: () => 200,
        forward: (host, port, socket, lost) => {
          sockets.push({ socket, lost });
          return { started: Promise.resolve(), stop() {} };
        },
      } });
    manager.home = home;
    manager.arch = 'amd64';
    manager.codeServerDir = manager.wantedDir();
    clients.push(manager);
    return manager;
  };
  const first = create('original');
  const file = path.join(first.base, 'bin', 'wsl-agent.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(agent, file);
  fs.mkdirSync(path.join(first.codeServerDir, 'lib'), { recursive: true });
  fs.symlinkSync(process.execPath, first.nodeExe);
  fs.writeFileSync(path.join(first.codeServerDir, 'index.js'), `
    const fs = require('node:fs');
    const file = process.argv.at(-1) + '/ticks';
    setInterval(() => fs.appendFileSync(file, process.pid + '\\n'), 50);
  `);
  // Even if the private listener fails, never invoke a real service manager.
  fs.writeFileSync(path.join(home, 'loginctl'), '#!/bin/sh\necho no\n', { mode: 0o700 });
  const failed = create('first-attempt');
  await assert.rejects(failed.startAgent(failed.nodeExe), /Linger=yes/);
  await failed.stopPersistentTab('tab', folder);
  assert.equal(failed.wsl.agent, null);
  await supervise(t, home, file, async () => {
    for (const client of clients) await client.wsl.stopAgent();
  });
  assert.notEqual(first.sshOwner(), create('other', app, 'other').sshOwner());
  const connect = manager => manager.startAgent(manager.nodeExe);
  await connect(first);
  await assert.rejects(connect(create('duplicate')), /already attached/);
  const launch = await first.start('tab', folder);
  const ticks = path.join(home, 'ticks');
  await until(() => fs.existsSync(ticks) && fs.statSync(ticks).size);
  const pid = Number(fs.readFileSync(ticks, 'utf8').split('\n')[0]);
  const gone = once(first.wsl, 'agent-exit');
  first.shutdown();
  await gone;
  const size = fs.statSync(ticks).size;
  await until(() => fs.statSync(ticks).size > size);
  await assert.rejects(connect(create('foreign', path.join(home, 'foreign'))), /another Worktabs/);

  const second = create('replacement');
  await connect(second);
  assert.equal(second.hooks.token, 'original');
  assert.equal(second.hookUrl, first.hookUrl);
  await assert.rejects(second.launch('tab', '/different', 0, null, new Set()), /another folder/);
  await assert.rejects(second.wsl.request({ op: 'findEditor', tabId: 'tab', folder: home, dir: '/other' }), /profile/);
  second.runtime.prepare = assert.fail;
  second.syncExtensions = assert.fail;
  await second.applyUpdate(assert.fail);
  delete second.syncExtensions;
  let shared;
  let stopped = 0;
  const shareSettings = target => {
    shared = target;
    return { stop: () => stopped++ };
  };
  assert.deepEqual((await second.start('tab', folder, 0, { shareSettings })).cookie, launch.cookie);
  assert.equal(shared?.resume, true);
  assert.equal(shared.userDir('tab'), path.join(second.userDataDir('tab'), 'User'));
  assert.equal(shared.accountKey, '');
  assert.ok(Object.hasOwn(shared.managed, 'chatgpt.cliExecutable'));
  assert.ok(Object.hasOwn(shared.managed, 'extensions.allowed'));
  sockets.at(-1).lost();
  assert.equal(stopped, 1);
  assert.equal(second.instances.size, 0);
  const lost = once(second.wsl, 'agent-exit');
  second.wsl.agent.proc.kill('SIGKILL');
  await lost;

  const last = create('last');
  await connect(last);
  assert.deepEqual((await last.start('tab', folder)).cookie, launch.cookie);
  assert.equal(new Set(sockets.map(item => item.socket)).size, 1);
  assert.doesNotThrow(() => process.kill(pid, 0));
  await last.wsl.stopAgent();
  const upgraded = create('upgraded');
  upgraded.version = () => 'new-version';
  await upgraded.stopPersistentTab('tab', folder);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(new Set(fs.readFileSync(ticks, 'utf8').trim().split('\n')), new Set([String(pid)]));
});

for (const explicit of [true, false]) {
  test(`SSH restart waits for the editor group after ${explicit ? 'stop' : 'natural wrapper exit'}`, linux, async (t) => {
    const home = tempDir(t);
    const wsl = new WslDistro('ssh:lab');
    wsl.program = 'env';
    wsl.wslArgs = (command, args) => ['XDG_RUNTIME_DIR=' + home, 'PATH=' + home, command, ...args];
    await supervise(t, home, agent, () => wsl.stopAgent());
    await wsl.startAgent(process.execPath, agent, 'original', 'a'.repeat(64));
    const dir = path.join(home, 'profile');
    const name = 'tab:1';
    const editor = { tabId: 'tab', folder: home };
    await wsl.request({ op: 'reserveEditor', name, dir });
    // The serving process outlives its wrapper and holds the profile during cleanup.
    const ready = once(wsl, 'output');
    const exited = once(wsl, 'instance-exit');
    const wrapper = `
      const child = require('node:child_process').spawn(process.execPath, ['-e', \`
        process.on('SIGTERM', () => {});
        console.log('ready');
        setTimeout(() => process.exit(), 750);
      \`], { stdio: ['ignore', 'inherit', 'ignore'] });
      ${explicit ? '' : 'child.unref()'}
    `;
    await wsl.request({ op: 'start', name, editor, editorDir: dir, command: process.execPath, args: ['-e', wrapper] });
    await ready;
    const stopped = explicit && wsl.request({ op: 'stop', name });
    await exited;
    const result = await wsl.request({ op: 'findEditor', ...editor, dir }, 6000);
    assert.equal(result.editor, undefined);
    assert.equal((await wsl.request({ op: 'reserveEditor', name: 'tab:2', dir })).reserved, true);
    await stopped;
  });
}

test('explicit stop includes late editor group members that its wrapper leaves behind', linux, async t => {
  const home = tempDir(t);
  const wsl = new WslDistro('ssh:lab');
  wsl.program = 'env';
  wsl.wslArgs = (command, args) => ['XDG_RUNTIME_DIR=' + home, 'PATH=' + home, command, ...args];
  await supervise(t, home, agent, () => wsl.stopAgent());
  await wsl.startAgent(process.execPath, agent, 'original', 'a'.repeat(64));
  const dir = path.join(home, 'profile');
  const name = 'tab:1';
  const editor = { tabId: 'tab', folder: home };
  await wsl.request({ op: 'reserveEditor', name, dir });
  const ready = once(wsl, 'output');
  const wrapper = `
    process.on('SIGTERM', () => {
      require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: 'ignore' }).unref();
      process.exit();
    });
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  await wsl.request({ op: 'start', name, editor, editorDir: dir, command: process.execPath, args: ['-e', wrapper] });
  await ready;
  await wsl.request({ op: 'stopEditor', ...editor }, 10000);
  assert.equal((await wsl.request({ op: 'reserveEditor', name: 'tab:2', dir })).reserved, true);
});
