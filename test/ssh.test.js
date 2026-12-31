const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { makeRepo, tempDir } = require('./support');
const { prepareSshState, parseSshPath, configureSsh, configuredFolder, forward } = require('../src/wsl/ssh');
const { normalizeFolder, parseWslPath, wslDistro, WslDistro } = require('../src/wsl/wsl');
const { createCommandRunner } = require('../src/commands');
const { createServerRegistry } = require('../src/code-server/server-registry');
const { WslCodeServerManager } = require('../src/code-server/code-server-wsl');
const { repoCatalog } = require('../src/repos/repo-catalog');
const { gitWorktrees, mainWorktree, planWorktree, addWorktree, removeWorktree, ignoredOnlyHere } = require('../src/repos/worktrees');
const { localHookInput } = require('../src/conversations/hook-events');
const { createHelperClient } = require('../src/tabs/helper-client');

const folder = 'ssh://dev/home/me/project';
const socket = '/tmp/worktabs-Abc123/0123456789abcdef0123456789abcdef.sock';
const config = { repos: [folder], repoSources: ['ssh:lab'] };

test('SSH setup restricts new and existing state without changing linked project files',
  { skip: process.platform !== 'linux' }, async (t) => {
    const home = tempDir(t);
    const base = path.join(home, 'dev home', '.worktabs', 'ssh', 'lab');
    const wsl = { execDirect: (command, args) => execFileSync(command, args) };
    const permissions = (file) => fs.statSync(file).mode & 0o777;
    await prepareSshState(wsl, base);
    assert.equal(permissions(base), 0o700);
    assert.equal(permissions(path.dirname(base)), 0o700);
    const user = path.join(base, 'instances', 'tab', 'User');
    const settings = path.join(user, 'mcp.json');
    const project = path.join(home, 'project');
    fs.mkdirSync(user, { recursive: true });
    fs.writeFileSync(settings, '{}');
    fs.writeFileSync(project, 'untouched');
    fs.chmodSync(project, 0o644);
    fs.symlinkSync(project, path.join(user, 'symlink'));
    fs.linkSync(project, path.join(user, 'hardlink'));
    fs.chmodSync(base, 0o755);
    fs.chmodSync(user, 0o755);
    fs.chmodSync(settings, 0o644);
    await prepareSshState(wsl, base);
    assert.equal(permissions(base), 0o700);
    assert.equal(permissions(user), 0o700);
    assert.equal(permissions(settings), 0o600);
    assert.equal(permissions(project), 0o644);
    const linked = path.join(path.dirname(base), 'linked');
    fs.symlinkSync(home, linked);
    await assert.rejects(prepareSshState(wsl, linked));
  });

test('SSH paths preserve remote drives, case, spaces and host identity', async () => {
  const remote = 'ssh://dev/mnt/c/My Projects/Repo #1';
  assert.equal(normalizeFolder('ssh://DEV/mnt/c/tmp/../My Projects/Repo #1/'), remote);
  assert.equal(parseWslPath(remote), null);
  assert.equal(parseSshPath('C:\\folder'), null);
  const calls = [];
  const cmds = createCommandRunner({ distro: (name) => ({ exec: (...args) => calls.push([name, ...args]) }) });
  await cmds.runGit(remote, ['status']);
  assert.deepEqual(calls[0].slice(0, 3), ['ssh:dev', 'git', ['-C', '/mnt/c/My Projects/Repo #1', 'status']]);
  assert.equal(cmds.localPath(folder, cmds.hostPath(remote)), remote);
  assert.equal(cmds.localPath('ssh://lab/project', '/mnt/c'), 'ssh://lab/mnt/c');
  assert.deepEqual(localHookInput(remote, { cwd: '/tmp', transcript_path: '/home/me/chat', agent_transcript_path: 'C:\\x' }),
    { cwd: 'ssh://dev/tmp', transcript_path: 'ssh://dev/home/me/chat', agent_transcript_path: '' });
  const registry = createServerRegistry({ createWsl: (name) => ({ name }) });
  registry.prepareWsl([remote]);
  assert.equal(registry.all().length, 0);
  assert.equal(registry.forFolder(remote), registry.forFolder(folder));
  assert.notEqual(registry.forFolder(remote), registry.forFolder('ssh://lab/home/me/project'));
});

test('only explicit SSH aliases run, with pinned hosts and no interactive login', () => {
  configureSsh(config);
  for (const value of ['ssh://-option/p', 'ssh://bad host/p', 'ssh://user@host/p', 'ssh://lab', 'ssh://lab/a\\b', 'ssh://lab/x\ny']) {
    assert.throws(() => normalizeFolder(value));
    assert.equal(configuredFolder(value), false);
  }
  assert.equal(configuredFolder('ssh://other/x'), false);
  assert.equal(configuredFolder(folder), true);
  assert.equal(configuredFolder('ssh://lab/x'), true);
  assert.equal(configuredFolder('C:\\local'), true);
  const linux = new WslDistro('ssh:dev');
  assert.equal(linux.program, 'ssh');
  const args = linux.wslArgs('git', ['-C', "/home/me/it's mine", 'status']);
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('ClearAllForwardings=yes'));
  assert.deepEqual(args.slice(-3), ['--', 'dev', "exec git -C '/home/me/it'\\''s mine' status"]);
  configureSsh({ repos: [], repoSources: [] });
  assert.throws(() => linux.wslArgs('true', []), /not configured/);
});

test('a malformed SSH entry leaves other repositories and local clone destinations intact', async () => {
  const settings = { repos: [folder, 'ssh://oops'], repoSources: ['ssh:-bad'] };
  configureSsh(settings);
  const catalog = await repoCatalog(settings, [], { wslGhq: assert.fail, distros: async () => ({ names: [], error: null }) });
  assert.deepEqual(catalog.repos.map((repo) => repo.path), [folder]);
  assert.equal(catalog.problems.length, 2);
  assert.equal(configuredFolder('ssh://oops/project'), false);
  assert.equal(require('../src/repos/clone').placeOf(folder), 'ssh:dev');
});

test('SSH sources keep their own ghq cache and work without WSL or local ghq', async () => {
  for (const platform of ['win32', 'darwin']) {
    // No WSL: wsl.exe fails, which is no problem of the SSH source.
    const distros = async () => ({ names: [], error: Object.assign(new Error('spawn wsl.exe ENOENT'), { code: 'ENOENT' }) });
    const found = await repoCatalog(config, [], { platform, distros, wslGhq: async (name) => {
      assert.equal(name, 'ssh:lab');
      return { ghq: true, repos: [{ path: 'ssh://lab/home/me/project', git: true }] };
    } });
    assert.equal(found.repos.length, 2);
    assert.ok(found.repos.every((repo) => repo.git));
    const retry = await repoCatalog(config, found.repos, { platform, distros, wslGhq: async () => { throw new Error('offline'); } });
    assert.deepEqual(retry.repos, found.repos);
    assert.equal(retry.problems[0].message, 'offline');
  }
});

function sshChild() {
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => child.emit('close', 0) });
  return child;
}

test('the tunnel binds only loopback and distinguishes a lost connection from a stopped tab', async () => {
  configureSsh(config);
  let lost = 0;
  const child = sshChild();
  const tunnel = forward('dev', 4200, socket, () => lost++, (file, args) => {
    assert.equal(file, 'ssh');
    assert.ok(args.includes('ExitOnForwardFailure=yes'));
    assert.ok(args.includes('127.0.0.1:4200:' + socket));
    return child;
  });
  child.stdout.write('WORKTABS_');
  child.stdout.write('READY\n');
  await tunnel.started;
  child.emit('close', 255);
  assert.equal(lost, 1);
  const other = sshChild();
  const normal = forward('dev', 4301, socket, assert.fail, () => other);
  other.stdout.write('WORKTABS_READY\n');
  await normal.started;
  normal.stop();
  const failed = sshChild();
  const startup = forward('lab', 4200, socket, assert.fail, () => failed);
  failed.stderr.write('port in use');
  failed.emit('close', 255);
  await assert.rejects(startup.started, /port in use/);
  for (const invalid of [4300, '22:other', '/tmp/public.sock', socket + ':22', '']) {
    assert.throws(() => forward('lab', 1234, invalid, assert.fail), /Invalid/);
  }
});

test('an SSH launch reserves the profile before writing settings and releases it on failure', async (t) => {
  const wsl = new EventEmitter();
  const calls = [];
  let conflict = 'EBUSY';
  wsl.request = async ({ op, name, dir }) => {
    calls.push([op, name, dir]);
    if (conflict) throw Object.assign(new Error('reservation failed'), { code: conflict });
    return { reserved: true };
  };
  const manager = new WslCodeServerManager({ distro: 'ssh:dev', wsl, hooks: {}, dataDir: tempDir(t),
    runtime: { pickPort: () => 5123, prepare: () => { throw new Error('writing settings'); } } });
  manager.home = '/home/me';
  const launch = () => manager.launch('t0', '/home/me/project', 0, null, new Set(), 'owner');
  const dir = '/home/me/.worktabs/ssh/dev/instances/t0';
  await assert.rejects(launch(), /already in use/);
  assert.deepEqual(calls, [['reserveEditor', 't0:1', dir]]);
  conflict = '';
  await assert.rejects(launch(), /writing settings/);
  assert.deepEqual(calls.slice(1), [['reserveEditor', 't0:2', dir], ['releaseEditor', 't0:2', undefined]]);
  conflict = 'ENOENT';
  await assert.rejects(launch(), /Install flock/);
  assert.equal(manager.instances.size, 0);
});

test('the SSH manager serves the remote folder through a local port and stops the correct instance', async (t) => {
  const wsl = new EventEmitter();
  const messages = [];
  wsl.request = async (msg) => { messages.push(msg); return { socket }; };
  let lost;
  let stopped = 0;
  const manager = new WslCodeServerManager({ distro: 'ssh:dev', wsl, hooks: { token: 'test' },
    dataDir: tempDir(t), runtime: { pickPort: () => 5123, prepare: () => null,
      health: (url, headers) => {
        assert.equal(url, 'http://127.0.0.1:5123/?folder=/home/me/project');
        assert.deepEqual(headers, { Cookie: 'code-server-session-t0=' + messages[2].env.HASHED_PASSWORD });
        return 200;
      },
      forward: (host, local, remote, onLost) => {
        assert.deepEqual([host, local, remote], ['dev', 5123, socket]);
        lost = onLost;
        return { started: Promise.resolve(), stop: () => stopped++ };
      } } });
  manager.home = '/home/me';
  manager.codeServerDir = '/opt/code-server';
  assert.equal(manager.base, '/home/me/.worktabs/ssh/dev');
  const result = await manager.launch('t0', '/home/me/project', 0, null, new Set(), 'owner');
  assert.equal(result.port, 5123);
  assert.deepEqual(messages[0], { op: 'reserveEditor', name: messages[2].name, dir: messages[2].editorDir });
  assert.equal(messages[2].editorDir, '/home/me/.worktabs/ssh/dev/instances/t0');
  assert.equal(messages[1].op, 'editorSocket');
  assert.equal(messages[2].op, 'start');
  const args = messages[2].args;
  assert.ok(!args.includes('--bind-addr'));
  assert.equal(args[args.indexOf('--socket') + 1], socket);
  assert.equal(args[args.indexOf('--socket-mode') + 1], '0600');
  assert.equal(messages[2].args.at(-1), '/home/me/project');
  assert.equal(manager.folderFromUrl(manager.folderUrl(5123, folder)), folder);
  let exit;
  manager.on('exit', (...args) => { exit = args; });
  lost();
  assert.equal(stopped, 1);
  assert.equal(messages.at(-1).op, 'stop');
  assert.equal(manager.instances.size, 0);
  assert.deepEqual(exit, ['t0', 'SSH connection ended', 'owner']);
});

test('SSH helper calls never use a local port', async () => {
  const helpers = new Map([['tab', { port: 3000, token: 'secret' }]]);
  const remote = () => ({ request: async (message) => {
    assert.equal(message.op, 'helper');
    assert.equal(message.token, 'secret');
    return { success: true, text: '{"opened":true}' };
  } });
  const client = createHelperClient(helpers, { request: assert.fail, remote });
  assert.deepEqual(await client.callHelper('tab', '/reveal', {}, { result: true }), { opened: true });
});

test('SSH worktree creation and removal keep all filesystem operations on the host',
  { skip: process.platform === 'win32' }, async (t) => {
    const repo = makeRepo(tempDir(t), 'sample repo');
    const uri = 'ssh://fixture' + repo;
    const linux = wslDistro('ssh:fixture');
    // Simulate the remote host locally, without depending on an sshd in CI.
    t.mock.method(linux, 'exec', async (cmd, args, opts) => {
      try {
        return execFileSync(cmd, args, { input: opts.input, encoding: 'utf8', stdio: 'pipe' });
      } catch (error) {
        // WslDistro reports a nonzero exit status as error.code.
        throw Object.assign(error, { code: error.status });
      }
    });
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'local.txt\n.worktreeinclude\n');
    fs.writeFileSync(path.join(repo, 'local.txt'), 'hello');
    fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'local.txt\n');
    assert.equal(await mainWorktree(uri), uri);
    const plan = await planWorktree(uri, 'feat/x');
    assert.equal(plan.folder, uri + '-feat-x');
    const added = await addWorktree(uri, 'feat/x');
    assert.equal(added.folder, plan.folder);
    assert.deepEqual(added.copied, ['local.txt']);
    assert.equal((await gitWorktrees(uri)).length, 2);
    assert.deepEqual(await ignoredOnlyHere(added.folder, uri), ['local.txt']);
    await removeWorktree(uri, added.folder);
    assert.equal((await gitWorktrees(uri)).length, 1);
  });

test('a hosted editor requires supervisor support and the same running viewer mode', async (t) => {
  const wsl = new EventEmitter();
  const calls = [];
  const remote = {};
  wsl.request = async msg => {
    calls.push(msg);
    if (msg.op === 'findEditor') return remote;
    if (msg.op === 'hostedBrowser') return remote.browser;
    if (msg.op === 'hosted') {
      if (!msg.message) throw new Error('Install Chromium');
      return { data: 'image' };
    }
    return { socket };
  };
  const manager = new WslCodeServerManager({ distro: 'ssh:dev', wsl, hooks: { token: 'test' },
    dataDir: tempDir(t), hosted: true, persistent: true, runtime: {
      pickPort: () => 5123, prepare: () => null, health: () => 200,
      forward: () => ({ started: Promise.resolve(), stop() {} }),
    } });
  manager.home = '/home/me';
  manager.codeServerDir = '/opt/code-server';
  manager.arch = 'amd64';
  const launch = () => manager.launch('t0', '/home/me/project', 0, null, new Set(), 'owner');
  await assert.rejects(launch(), /update the SSH service/);
  remote.hostedSupported = true;
  remote.editor = { name: 'old', sessionKey: 'secret', socket };
  await assert.rejects(launch(), /changing its hosted editor setting/);
  assert.deepEqual(calls.map(c => c.op), ['findEditor', 'findEditor']);
  remote.editor.hosted = true;
  await assert.rejects(launch(), /Install Chromium/);
  assert.equal(calls.at(-1).op, 'hosted');
  delete remote.editor;
  await assert.rejects(launch(), /update the SSH service/);
  remote.browserInstaller = true;
  remote.browser = { installed: true, sha256: require('../src/wsl/ssh-browser').browserRelease('amd64').sha256 };
  await assert.rejects(launch(), /Install Chromium/);
  const start = calls.find(msg => msg.op === 'start');
  assert.equal(start.editor.hosted, true);
  assert.deepEqual(calls.at(-1), { op: 'stop', name: start.name });
  await assert.rejects(manager.hostedRequest('t0', { type: 'frame' }), /unavailable/);
});
