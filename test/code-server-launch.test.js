const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { CodeServerManager } = require('../src/code-server/code-server');
const { WslCodeServerManager } = require('../src/code-server/code-server-wsl');
const { cleanEnv, firstErrorLine, sanitizedError, launchArgs, launchAuthentication, prepareLaunch, localFiles, writeSettings, DEFAULT_SETTINGS } = require('../src/code-server/code-server-launch');
const { tempDir } = require('./support');
const { APPEARANCE_DEFAULTS } = require('../src/code-server/editor-defaults');
const deferred = () => { let resolve; const promise = new Promise((yes) => { resolve = yes; }); return { promise, resolve }; };

function fixture(t, backend, mode = 'success') {
  const dir = tempDir(t); const launched = deferred(); const health = deferred();
  const calls = []; const ports = []; let stopped = 0; let clock = 0; let proc;
  const owner = {}; const avoid = new Set([4400]);
  const runtime = {
    pickPort: async (preferred, reserved) => { ports.push([preferred, reserved]); return preferred || 4500; },
    prepare: async () => ({ stop: () => stopped++ }), now: () => clock, sleep: async (ms) => { clock += ms; }, timeout: 600,
    health: async () => mode === 'pending' ? health.promise : mode === 'timeout' ? 0 : mode === 'probe-error' ? Promise.reject(new Error('probe failed')) : 200,
    spawn: (command, args, options) => {
      if (mode === 'transport-error') throw new Error('transport failed');
      proc = new EventEmitter(); proc.pid = 999; proc.exitCode = null;
      calls.push({ command, args, env: options.env }); launched.resolve();
      if (mode === 'early-exit') queueMicrotask(() => { proc.exitCode = 7; proc.emit('exit', 7); });
      if (mode === 'process-error') queueMicrotask(() => proc.emit('error', new Error('missing executable')));
      return proc;
    }, kill: (pid) => calls.push({ op: 'stop', pid }),
  };
  const wsl = new EventEmitter();
  wsl.stopAgent = () => {};
  let sockets = 0;
  wsl.request = async (request) => {
    calls.push(request);
    if (request.op === 'editorSocket') return { socket: `/tmp/worktabs-test/${++sockets}.sock` };
    if (request.op === 'openPort' && mode === 'port-retry' && request.port === 4600) {
      throw Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    }
    if (request.op !== 'start') return;
    if (mode === 'transport-error') throw new Error('transport failed');
    launched.resolve();
    if (mode === 'early-exit') queueMicrotask(() => wsl.emit('instance-exit', request.name, 7));
  };
  const manager = backend === 'local'
    ? new CodeServerManager({ dataDir: dir, extensionsDir: path.join(dir, 'extensions'), codeServerDir: path.join(dir, 'server'), locale: 'ja', runtime })
    : new WslCodeServerManager({ distro: 'Ubuntu', dataDir: dir, locale: 'ja', hooks: { token: 'hook-token' }, runtime, wsl });
  if (backend === 'wsl') { manager.home = '/home/me'; manager.codeServerDir = '/server'; manager.arch = 'amd64'; manager.prepare = async () => {}; manager.syncExtensions = async () => {}; manager.ready = () => true; }
  const folder = backend === 'local' ? path.join(dir, 'repo') : '\\\\wsl.localhost\\Ubuntu\\repo';
  const start = (options = {}) => manager.start('tab', folder, 4600, { owner, avoid, ...options });
  const exit = (code) => backend === 'local' ? (proc.exitCode = code, proc.emit('exit', code)) : wsl.emit('instance-exit', manager.instances.get('tab')?.key || 'tab:1', code);
  return { manager, calls, ports, owner, avoid, start, exit, launched, health, stopped: () => stopped };
}

for (const backend of ['local', 'wsl']) {
  test(`${backend} applies account directories only to the requested start`, async (t) => {
    const f = fixture(t, backend, backend === 'wsl' ? 'port-retry' : 'success');
    const home = (name) => backend === 'wsl' ? '/home/me/' + name : path.resolve(name);
    const accountEnv = { CLAUDE_CONFIG_DIR: home('Claude Work'), CODEX_HOME: home('Codex Work') };
    const defaults = backend === 'wsl' ? {} : cleanEnv();
    await f.start({ accountEnv });
    f.manager.stop('tab');
    await f.start();
    const [selected, original] = f.calls.filter((call) => call.args);
    for (const key of Object.keys(accountEnv)) {
      assert.equal(selected.env[key], accountEnv[key]);
      assert.equal(original.env[key], defaults[key]);
    }
    f.manager.stop('tab');
  });

  test(`${backend} scopes editor data and settings migration to the selected account pair`, async (t) => {
    const f = fixture(t, backend);
    const paths = backend === 'wsl' ? path.posix : path;
    const home = (name) => backend === 'wsl' ? '/home/me/' + name : path.resolve(name);
    const claude = { CLAUDE_CONFIG_DIR: home('Claude Work') };
    const codex = { CODEX_HOME: home('Codex Work') };
    let wrapperDir;
    f.manager.runtime.prepare = options => prepareLaunch({
      ...options, files: { join: options.files.join, read: async () => null, write: async () => {} },
      prepare: async ({ dir }) => { wrapperDir = dir; },
    });
    async function launch(accountEnv) {
      let shared;
      await f.start({ accountEnv, shareSettings: options => { shared = options; } });
      const request = f.calls.filter(call => call.args).at(-1);
      const dir = request.args[request.args.indexOf('--user-data-dir') + 1];
      assert.equal(request.env.WORKTABS_TAB_ID, 'tab');
      assert.equal(wrapperDir, paths.join(dir, 'codex'));
      assert.equal(shared.userDir('tab'), paths.join(dir, 'User'));
      assert.equal(shared.accountKey, paths.relative(f.manager.userDataDir('tab'), dir));
      assert.equal(shared.userDir('other'), paths.join(f.manager.userDataDir('other'), shared.accountKey, 'User'));
      f.manager.stop('tab');
      return dir;
    }
    const root = f.manager.userDataDir('tab');
    const both = await launch({ ...claude, ...codex });
    assert.equal(paths.dirname(both), root);
    assert.match(paths.basename(both), /^[a-f0-9]{16}$/);
    assert.equal(await launch({ ...codex, ...claude }), both);
    const other = await launch({ ...claude, CODEX_HOME: home('Other') });
    assert.equal(new Set([both, await launch(claude), await launch(codex), other, root]).size, 5);
    assert.equal(await launch(), root);
  });

  test(`${backend} rejects unrelated account variables and malformed paths before launch`, async (t) => {
    const f = fixture(t, backend);
    for (const accountEnv of [{ PATH: '/tmp' }, { CODEX_HOME: '../other' }, { CLAUDE_CONFIG_DIR: '' },
      { CODEX_HOME: '/invalid\0path' }, { CODEX_HOME: '/tmp/../other' }, { CODEX_HOME: undefined }]) {
      await assert.rejects(f.start({ accountEnv }), /account/i);
    }
    assert.ok(!f.calls.some((call) => call.args));
  });

  test(`${backend} launch returns matching authentication and common arguments, then emits one owned exit`, async (t) => {
    const f = fixture(t, backend); const exits = []; f.manager.on('exit', (...args) => exits.push(args));
    const result = await f.start();
    const request = f.calls.find((call) => call.args);
    assert.equal(result.port, 4600); assert.equal(result.cookie.name, 'code-server-session-tab'); assert.equal(result.cookie.value, request.env.HASHED_PASSWORD);
    assert.equal(request.env.WORKTABS_TAB_ID, 'tab');
    if (process.env.NODE_USE_SYSTEM_CA === undefined) assert.equal(request.env.NODE_USE_SYSTEM_CA, '1');
    for (const flag of ['--ignore-last-opened', '--disable-telemetry', '--disable-update-check']) assert.ok(request.args.includes(flag));
    assert.equal(request.args[request.args.indexOf('--locale') + 1], 'ja');
    assert.equal(request.args[request.args.indexOf('--auth') + 1], 'password');
    assert.deepEqual(f.ports, [[4600, f.avoid]]);
    f.exit(7); assert.deepEqual(exits, [['tab', 7, f.owner]]); assert.equal(f.stopped(), 1); assert.equal(f.manager.instances.size, 0);
  });

  for (const mode of ['transport-error', 'early-exit', 'timeout', 'probe-error']) {
    test(`${backend} ${mode} rejects startup and releases settings exactly once`, async (t) => {
      const f = fixture(t, backend, mode); const exits = []; f.manager.on('exit', (...args) => exits.push(args));
      await assert.rejects(f.start(), mode === 'timeout' ? /60 seconds/ : mode === 'early-exit' ? /ended/ : /failed/);
      assert.equal(f.stopped(), 1); assert.equal(f.manager.instances.size, 0); assert.deepEqual(exits, []);
      f.manager.stop('tab'); assert.equal(f.stopped(), 1);
      if (mode === 'timeout' || mode === 'probe-error') assert.equal(f.calls.filter((call) => call.op === 'stop').length, 1);
    });
  }

  test(`${backend} shutdown during preparation releases settings without spawning a process`, async (t) => {
    const f = fixture(t, backend);
    const entered = deferred();
    const release = deferred();
    const prepare = f.manager.runtime.prepare;
    f.manager.runtime.prepare = async () => {
      entered.resolve();
      await release.promise;
      return prepare();
    };
    const pending = f.start();
    await entered.promise;
    f.manager.shutdown();
    release.resolve();
    await assert.rejects(pending, /stopped while starting/);
    assert.equal(f.stopped(), 1);
    assert.equal(f.manager.instances.size, 0);
    assert.ok(f.calls.every((call) => call.op === 'stop'));
  });

  test(`${backend} intentional stop during a health request cannot complete the canceled start`, async (t) => {
    const f = fixture(t, backend, 'pending'); const start = f.start(); await f.launched.promise;
    await new Promise((resolve) => setImmediate(resolve));
    f.manager.stop('tab'); f.manager.stop('tab'); f.health.resolve(200);
    await assert.rejects(start, /stopped while starting/);
    assert.equal(f.stopped(), 1); assert.equal(f.calls.filter((call) => call.op === 'stop').length, 1);
  });

  test(`${backend} startup failure cannot stop a replacement instance with the same ID`, async (t) => {
    const f = fixture(t, backend, 'pending'); const start = f.start(); await f.launched.promise;
    await new Promise((resolve) => setImmediate(resolve));
    const replacement = { key: 'new', proc: { pid: 1000, exitCode: null }, shared: { stop: () => assert.fail('replacement settings') } };
    f.manager.instances.set('tab', replacement); f.health.resolve(200);
    await assert.rejects(start, /stopped while starting/);
    assert.equal(f.manager.instances.get('tab'), replacement); assert.equal(f.stopped(), 1);
    assert.equal(f.calls.filter((call) => call.op === 'stop' && (call.pid === 1000 || call.name === 'new')).length, 0);
    f.manager.instances.delete('tab');
  });

  test(`${backend} repeated intentional stop releases settings without an unexpected-exit event`, async (t) => {
    const f = fixture(t, backend); const exits = []; f.manager.on('exit', (...args) => exits.push(args));
    await f.start(); f.manager.stop('tab'); f.manager.stop('tab'); f.exit(0);
    assert.equal(f.stopped(), 1); assert.deepEqual(exits, []); assert.equal(f.manager.instances.size, 0);
  });
}

test('a local spawn error cleans up settings and rejects startup with its diagnostic', async (t) => {
  const f = fixture(t, 'local', 'process-error'); await assert.rejects(f.start(), /missing executable/);
  assert.equal(f.stopped(), 1); assert.equal(f.manager.instances.size, 0);
});

test('a local start writes its own managed settings over the manager\'s, for that start only', async (t) => {
  const f = fixture(t, 'local'); const written = [];
  f.manager.managedSettings = { 'chatgpt.openOnStartup': false, 'extensions.autoUpdate': false };
  const prepare = f.manager.runtime.prepare;
  f.manager.runtime.prepare = (options) => { written.push(options.managed); return prepare(options); };
  await f.manager.start('probe', path.join('repo'), 4600, { settings: { 'chatgpt.openOnStartup': true } });
  await f.manager.start('tab', path.join('repo'), 4600);
  assert.deepEqual(written, [{ 'chatgpt.openOnStartup': true, 'extensions.autoUpdate': false }, { 'chatgpt.openOnStartup': false, 'extensions.autoUpdate': false }]);
});

test('preparation shares managed settings, paths and Codex launchers across filesystem adapters', async (t) => {
  for (const backend of ['local', 'wsl']) {
    const root = backend === 'local' ? tempDir(t) : '/home/me/.worktabs'; const writes = new Map(); let wrapperOptions;
    const files = backend === 'local' ? localFiles : { join: path.posix.join, read: async (file) => writes.get(file) || null, write: async (file, text) => writes.set(file, text) };
    const userDataDir = files.join(root, 'instances', 'tab'); const wrapper = files.join(userDataDir, 'codex', 'codex-wrap');
    const shared = {};
    const result = await prepareLaunch({ files, extensionsDir: files.join(root, 'extensions'), userDataDir,
      userDir: (id) => files.join(root, 'instances', id, 'User'), managed: { 'chatgpt.openOnStartup': true, 'claudeCode.claudeProcessWrapper': '/claude-wrap' },
      wrapperOptions: { node: '/node', platform: backend === 'wsl' ? 'linux' : process.platform },
      prepare: async (options) => { wrapperOptions = options; return wrapper; },
      shareSettings: async ({ managed, files: actual, userDir }) => {
        assert.equal(managed['window.menuBarVisibility'], 'classic');
        assert.equal(actual, files); assert.equal(managed['chatgpt.cliExecutable'], wrapper);
        assert.equal(managed['claudeCode.claudeProcessWrapper'], '/claude-wrap'); assert.equal(userDir('other'), files.join(root, 'instances', 'other', 'User')); return shared;
      } });
    assert.equal(result, shared); assert.equal(wrapperOptions.dir, files.join(userDataDir, 'codex')); assert.equal(wrapperOptions.node, '/node');
    const machine = JSON.parse(await files.read(files.join(userDataDir, 'Machine', 'settings.json')));
    assert.equal(machine['chatgpt.cliExecutable'], wrapper);
    assert.equal(machine['window.menuBarVisibility'], 'classic');
    assert.equal(Object.hasOwn(machine, 'workbench.startupEditor'), false);
    assert.equal(Object.hasOwn(machine, 'security.workspace.trust.enabled'), false);
  }
});

test('language packs can finish while the Codex launcher is pending, but settings wait for both', async (t) => {
  const root = tempDir(t);
  const extensionsDir = path.join(root, 'extensions');
  const userDataDir = path.join(root, 'tab');
  await localFiles.write(path.join(extensionsDir, 'extensions.json'), '[]');
  const launcher = deferred();
  const written = deferred();
  const files = { ...localFiles, async write(file, text) {
    await localFiles.write(file, text);
    if (file === path.join(userDataDir, 'languagepacks.json')) written.resolve();
  } };
  const start = prepareLaunch({ files, extensionsDir, userDataDir, prepare: () => launcher.promise });
  await written.promise;
  assert.equal(await localFiles.read(path.join(userDataDir, 'languagepacks.json')), '{}');
  const settings = path.join(userDataDir, 'Machine', 'settings.json');
  assert.equal(await localFiles.read(settings), null);
  launcher.resolve('codex-wrap');
  await start;
  assert.equal(JSON.parse(await localFiles.read(settings))['chatgpt.cliExecutable'], 'codex-wrap');
});

test('a language pack error waits for the pending launcher before a retry can start', async () => {
  const launcher = deferred();
  const events = [];
  const files = { join: path.join, read: async () => { throw new Error('index read failed'); } };
  const start = prepareLaunch({ files, extensionsDir: 'extensions', userDataDir: 'tab',
    prepare: async () => { await launcher.promise; events.push('launcher finished'); },
  }).finally(() => events.push('launch finished'));
  const failure = assert.rejects(start, /index read failed/);
  await new Promise((resolve) => setImmediate(resolve));
  launcher.resolve();
  await failure;
  assert.deepEqual(events, ['launcher finished', 'launch finished']);
});

test('a restored tab loses the old hidden toolbar in both settings files', async (t) => {
  const userDataDir = tempDir(t);
  const key = 'workbench.editor.editorActionsLocation';
  const files = ['Machine', 'User'].map((name) => path.join(userDataDir, name, 'settings.json'));
  for (const file of files) await localFiles.write(file, JSON.stringify({ [key]: 'hidden', 'editor.fontSize': 17 }));
  await writeSettings({ files: localFiles, userDataDir, managed: {} });
  for (const file of files) {
    const settings = JSON.parse(await localFiles.read(file));
    assert.equal(settings[key], 'default');
    assert.equal(settings['editor.fontSize'], 17);
    assert.equal(settings.agentLaunchButtons, undefined);
  }
});

test('folders outside git also receive the global editor settings on every launch', async (t) => {
  const userDataDir = tempDir(t);
  const file = path.join(userDataDir, 'User', 'settings.json');
  const existing = { 'editor.fontSize': 17, 'workbench.startupEditor': 'readme', 'security.workspace.trust.enabled': true };
  await localFiles.write(file, JSON.stringify({ ...existing, 'window.menuBarVisibility': 'compact' }));
  const start = (managed) => writeSettings({ files: localFiles, userDataDir, managed });
  await start({});
  assert.deepEqual(JSON.parse(await localFiles.read(file)), { ...DEFAULT_SETTINGS, ...existing, ...APPEARANCE_DEFAULTS });
  await start({ 'window.menuBarVisibility': 'hidden' });
  assert.equal(JSON.parse(await localFiles.read(file))['window.menuBarVisibility'], 'hidden');
});

test('a tab drops stale user scans on first launch and when a listed extension disappears or returns', async (t) => {
  const root = tempDir(t);
  const extensionsDir = path.join(root, 'extensions');
  const manifest = path.join(extensionsDir, 'tool', 'package.json');
  const userDataDir = path.join(root, 'tab');
  const cache = path.join(userDataDir, 'CachedProfilesData', '__default__profile__');
  const scans = ['extensions.user.cache', 'extensions.user.ja.cache', 'extensions.user.zh-cn.cache'];
  const others = ['extensions.builtin.ja.cache', 'state.json'];
  const seed = () => Promise.all(scans.map((name) => localFiles.write(path.join(cache, name), 'old')));
  const start = () => prepareLaunch({ files: localFiles, extensionsDir, userDataDir, prepare: async () => null });
  const list = async () => (await localFiles.list(cache)).sort();
  await localFiles.write(path.join(extensionsDir, 'extensions.json'), JSON.stringify([
    { identifier: { id: 'acme.tool' }, relativeLocation: 'tool', version: '1.0.0' },
  ]));
  const pkg = JSON.stringify({ publisher: 'acme', name: 'tool', version: '1.0.0' });
  for (const name of others) await localFiles.write(path.join(cache, name), 'keep');
  await localFiles.write(manifest, pkg);
  await seed();
  await start();
  assert.deepEqual(await list(), others);
  await seed();
  await start();
  assert.deepEqual(await list(), [...others, ...scans].sort());
  await localFiles.remove(manifest);
  await start();
  assert.deepEqual(await list(), others);
  // The host cached a list without the extension. The index still has the same version.
  await seed();
  await localFiles.write(manifest, pkg);
  await start();
  assert.deepEqual(await list(), others);
});

test('a start goes on without a refused extension manifest or user scan, but not without the extension list', async (t) => {
  const root = tempDir(t);
  const extensionsDir = path.join(root, 'extensions');
  const userDataDir = path.join(root, 'tab');
  const cache = path.join(userDataDir, 'CachedProfilesData', '__default__profile__');
  const scan = path.join(cache, 'extensions.user.cache');
  const refused = new Set();
  const refuse = (method) => async (file) => {
    if (refused.has(file)) throw Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' });
    return localFiles[method](file);
  };
  const start = () => prepareLaunch({ files: { ...localFiles, read: refuse('read'), list: refuse('list') }, extensionsDir, userDataDir,
    prepare: async () => null, gallerySpecs: () => ['acme.tool'], shareSettings: async ({ managed }) => managed['extensions.allowed']['acme.tool'] });
  const packs = async () => JSON.parse(/** @type {string} */ (await localFiles.read(path.join(userDataDir, 'languagepacks.json'))));
  await localFiles.write(path.join(extensionsDir, 'extensions.json'), JSON.stringify(['tool', 'ja'].map((name) => (
    { identifier: { id: `acme.${name}` }, relativeLocation: name, version: '1.0.0' }))));
  await localFiles.write(path.join(extensionsDir, 'tool', 'package.json'), '{}');
  await localFiles.write(path.join(extensionsDir, 'ja', 'package.json'), JSON.stringify({ version: '1.0.0',
    contributes: { localizations: [{ languageId: 'ja', languageName: 'Japanese' }] } }));

  refused.add(path.join(extensionsDir, 'tool', 'package.json'));
  assert.deepEqual(await start(), ['1.0.0']);
  assert.deepEqual(Object.keys(await packs()), ['ja']);

  // A scan that could not be dropped goes at the next start.
  refused.clear();
  await localFiles.write(scan, 'old');
  refused.add(cache);
  assert.deepEqual(await start(), ['1.0.0']);
  assert.equal(await localFiles.read(scan), 'old');
  refused.clear();
  await start();
  assert.equal(await localFiles.read(scan), null);

  await localFiles.write(scan, 'old');
  refused.add(path.join(userDataDir, 'worktabs-extension-scan'));
  assert.deepEqual(await start(), ['1.0.0']);
  assert.equal(await localFiles.read(scan), null);

  // Taken for an empty list, it would turn every extension of the app off in the tab.
  refused.clear();
  refused.add(path.join(extensionsDir, 'extensions.json'));
  await assert.rejects(start(), /EBUSY/);
});

test('the Codex proxy goes in wherever its extension is installed, and only an enabled Codex fails the start without it', async (t) => {
  const root = tempDir(t);
  const launch = (managed, prepare) => prepareLaunch({ files: localFiles, extensionsDir: path.join(root, 'extensions'),
    userDataDir: path.join(root, 'instances', 'tab'), userDir: (id) => path.join(root, 'instances', id, 'User'), managed,
    wrapperOptions: { node: '/node' }, prepare, shareSettings: async ({ managed: written }) => written['chatgpt.cliExecutable'] });
  // agents without Codex: no chatgpt.openOnStartup in the managed settings.
  assert.equal(await launch({}, async () => '/codex-wrap'), '/codex-wrap');
  assert.equal(await launch({}, async () => null), undefined);
  assert.equal(await launch({}, async () => { throw new Error('no launcher'); }), undefined);
  await assert.rejects(launch({ 'chatgpt.openOnStartup': false }, async () => { throw new Error('no launcher'); }), /no launcher/);
});

test('authentication uses fresh per-start secrets and locale-free arguments omit the locale flag', () => {
  const first = launchAuthentication('tab'); const second = launchAuthentication('tab');
  assert.match(first.sessionKey, /^[a-f0-9]{64}$/); assert.notEqual(first.sessionKey, second.sessionKey);
  assert.equal(first.cookie.value, first.sessionKey);
  const args = launchArgs({ baseArgs: ['server'], port: 4500, tabId: 'tab', folder: '/folder' });
  assert.equal(args.includes('--locale'), false); assert.equal(args.at(-1), '/folder');
});

test('WSL preferred-port fallback releases the old handle and keeps its owner and reserved ports', async (t) => {
  const f = fixture(t, 'wsl', 'port-retry'); const result = await f.start();
  assert.equal(result.port, 4500); assert.equal(f.stopped(), 1);
  assert.equal(f.ports.length, 2); assert.equal(f.ports[1][0], 0);
  assert.deepEqual([...f.ports[1][1]], [4400, 4600]);
  assert.equal(f.manager.instances.get('tab').owner, f.owner);
  assert.deepEqual(f.calls.filter((call) => call.op === 'openPort').map((call) => call.port), [4600, 4500]);
  assert.deepEqual(f.calls.filter((call) => call.op === 'start').map((call) => call.name), ['tab:2']);
  f.manager.stop('tab'); assert.equal(f.stopped(), 2);
});

// The ports the agent was asked to open and close, in order.
const portCalls = (f) => f.calls.filter((call) => /Port$/.test(call.op)).map((call) => `${call.op} ${call.port || call.tab}`);

test('a WSL tab that resumes at once keeps its port without probing it, on a new private socket', async (t) => {
  const f = fixture(t, 'wsl');
  for (let i = 0; i < 3; i++) {
    assert.equal((await f.start()).port, 4600);
    f.manager.stop('tab');
  }
  assert.equal(f.ports.length, 1, 'only the first start picks a port');
  assert.deepEqual(portCalls(f), ['openPort 4600', 'openPort 4600', 'openPort 4600']);
  const opened = f.calls.filter((call) => call.op === 'openPort').map((call) => call.socket);
  assert.equal(new Set(opened).size, 3);
  const starts = f.calls.filter((call) => call.op === 'start').map((call) => call.args);
  assert.deepEqual(starts.map((args) => args[args.indexOf('--socket') + 1]), opened);
  assert.ok(starts.every((args) => !args.includes('--bind-addr') && args[args.indexOf('--socket-mode') + 1] === '0600'));
});

test('a WSL start that nothing answers gives its port up, so that the next one picks again', async (t) => {
  for (const mode of ['timeout', 'probe-error']) {
    const f = fixture(t, 'wsl', mode);
    await assert.rejects(f.start());
    assert.deepEqual(portCalls(f), ['openPort 4600', 'closePort tab']);
    await assert.rejects(f.start());
    assert.equal(f.ports.length, 2);
  }
});

test('a WSL start that was canceled, or whose code-server ended, keeps the port', async (t) => {
  const ended = fixture(t, 'wsl', 'early-exit');
  await assert.rejects(ended.start(), /ended/);
  assert.deepEqual(portCalls(ended), ['openPort 4600']);

  const canceled = fixture(t, 'wsl', 'pending');
  const start = canceled.start();
  await canceled.launched.promise;
  canceled.manager.stop('tab');
  canceled.health.resolve(200);
  await assert.rejects(start, /stopped while starting/);
  assert.deepEqual(portCalls(canceled), ['openPort 4600']);
});

test('a WSL port is probed again once the agent has ended, and closed when the worktree is removed', async (t) => {
  const f = fixture(t, 'wsl');
  f.manager.wsl.exec = async () => '';
  await f.start();
  f.manager.wsl.emit('agent-exit');
  await f.start();
  assert.equal(f.ports.length, 2);
  f.manager.stop('tab');
  f.manager.removeInstanceData('tab');
  f.manager.removeInstanceData('tab');
  assert.deepEqual(portCalls(f), ['openPort 4600', 'openPort 4600', 'closePort tab']);
});

test('the local manager still resolves a folder URL through the neutral helper', () => {
  const folder = path.resolve('repo');
  const manager = { ports: () => [4600] };
  assert.equal(CodeServerManager.prototype.folderFromUrl.call(manager, `http://127.0.0.1:4600/?folder=${encodeURIComponent(folder)}`), folder);
  assert.equal(CodeServerManager.prototype.folderFromUrl.call(manager, 'http://127.0.0.1:4700/?folder=/other'), null);
});

test('cleanEnv has Node trust the OS certificate store, unless the user set it', (t) => {
  const saved = process.env.NODE_USE_SYSTEM_CA;
  t.after(() => { if (saved === undefined) delete process.env.NODE_USE_SYSTEM_CA; else process.env.NODE_USE_SYSTEM_CA = saved; });
  delete process.env.NODE_USE_SYSTEM_CA;
  assert.equal(cleanEnv().NODE_USE_SYSTEM_CA, '1');
  assert.equal(cleanEnv({ EXTENSIONS_GALLERY: undefined }).NODE_USE_SYSTEM_CA, '1');
  process.env.NODE_USE_SYSTEM_CA = '0';
  assert.equal(cleanEnv().NODE_USE_SYSTEM_CA, '0');
});

test('firstErrorLine skips Node warnings, which would pass for the error line', () => {
  const stderr = [
    'Installing extensions...',
    '(node:40472) [DEP0169] DeprecationWarning: `url.parse()` behavior is not standardized and prone to errors that have security implications.',
    '(Use `node --trace-deprecation ...` to show where the warning was created)',
    'Error while installing extensions: self-signed certificate in certificate chain',
    'self-signed certificate in certificate chain',
  ].join('\r\n');
  assert.equal(firstErrorLine(stderr, 'fallback'), 'Error while installing extensions: self-signed certificate in certificate chain');
  assert.equal(firstErrorLine('(node:1) Warning: something errored\n  first line  \n', 'fallback'), 'first line');
  assert.equal(firstErrorLine('(node:1) ExperimentalWarning: error\n', 'fallback'), 'fallback');
  assert.equal(firstErrorLine(undefined, 'fallback'), 'fallback');
});

test('WSL extension installs have Node trust the CA store and report the error, not a Node warning', async (t) => {
  const dir = tempDir(t); const calls = [];
  const wsl = new EventEmitter();
  wsl.exec = async (command, args, options) => {
    calls.push({ command, args, options });
    throw Object.assign(new Error('exit 1'), {
      stderr: '(node:7) [DEP0169] DeprecationWarning: prone to errors\nError while installing extensions: self-signed certificate in certificate chain\n',
    });
  };
  const manager = new WslCodeServerManager({ distro: 'Ubuntu', dataDir: dir, hooks: { token: 'hook-token' }, wsl });
  manager.home = '/home/me'; manager.codeServerDir = '/server';
  await assert.rejects(manager.installExtension('Anthropic.claude-code'),
    { message: 'Anthropic.claude-code: Error while installing extensions: self-signed certificate in certificate chain' });
  assert.equal(calls[0].command, 'env');
  assert.deepEqual(calls[0].args.slice(0, 3), ['NODE_USE_SYSTEM_CA=1', manager.nodeExe, '/server']);
  assert.equal(calls[0].options.shellEnv, true);
});

test('theme controls only live in User, including after a Machine copy and before repository sync', async t => {
  const userDataDir = tempDir(t);
  const machine = path.join(userDataDir, 'Machine', 'settings.json');
  const user = path.join(userDataDir, 'User', 'settings.json');
  const managed = { 'worktabs.colorTheme': 'worktabs', 'worktabs.colorScheme': 'light', 'worktabs.darkTheme': 'Topaz',
    'worktabs.lightTheme': 'Sky', 'window.autoDetectColorScheme': false };
  await localFiles.write(machine, JSON.stringify({ ...managed, 'editor.fontSize': 19 }));
  await writeSettings({ files: localFiles, userDataDir, managed });
  const settings = JSON.parse(await localFiles.read(machine));
  for (const key of ['worktabs.colorTheme', 'worktabs.colorScheme', 'worktabs.darkTheme', 'worktabs.lightTheme']) {
    assert.equal(Object.hasOwn(settings, key), false);
    assert.equal(JSON.parse(await localFiles.read(user))[key], managed[key]);
  }
  assert.equal(settings['editor.fontSize'], 19);
  const result = await writeSettings({ files: localFiles, userDataDir, managed, shareSettings: options => options.managed });
  assert.deepEqual(result, { ...APPEARANCE_DEFAULTS, ...managed });
});

test('sanitizedError keeps paths, credentials and secret-looking values out of one short line', () => {
  const cases = [
    ['golang.go@0.48.0: read ECONNRESET', 'golang.go@0.48.0: read ECONNRESET'],
    // Windows paths, quoted or not, with spaces, UNC and WSL ones, and forward slashes.
    ["EPERM: rename 'C:\\Users\\Jane Doe\\.worktabs\\ext' -> 'D:\\x'", "EPERM: rename '<path> <path>' -> '<path>'"],
    ['ENOENT \\\\wsl.localhost\\Ubuntu\\home\\jane\\x and \\\\server\\share\\y', 'ENOENT <path> and <path>'],
    ['open C:/Users/jane/x.vsix failed', 'open <path> failed'],
    // POSIX paths, also from the home folder; a slash between words is not one.
    ['EACCES: mkdir /home/jane/.local/share and ~/code/app --dir=/opt/jane', 'EACCES: mkdir <path> and <path> --dir=<path>'],
    ['and/or 1/2 a / b', 'and/or 1/2 a / b'],
    // URLs keep their origin and path.
    ['GET https://jane:hunter2@open-vsx.org/api/-/query?extensionId=a&token=b#top: HTTP 503', 'GET https://open-vsx.org/api/-/query: HTTP 503'],
    ['file:///home/jane/x.vsix', '<path>'],
    // Tokens, keys and passwords.
    ['Authorization: Bearer abc.def', 'Authorization: *** ***'],
    ['proxy password="p@ss" api_key=XYZ, token: abc; sig=1', 'proxy password=*** api_key=***, token: ***; sig=***'],
    ['using ghp_abcdefghijklmnop and gho_x and github_pat_11AB_cd', 'using *** and *** and ***'],
    ['sha256 0123456789abcdef0123456789abcdef01234567 mismatch', 'sha256 *** mismatch'],
    ['blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456789+/== end', 'blob *** end'],
    // Several lines become one.
    ['first\n  second \r\n\nthird', 'first second third'],
  ];
  for (const [input, expected] of cases) assert.equal(sanitizedError(input), expected, input);
  const long = sanitizedError('word '.repeat(100));
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('…'));
  assert.equal(sanitizedError(undefined), '');
});

test('an opted-in SSH profile takes over + and restores the old default when disabled', async t => {
  const userDataDir = tempDir(t);
  const file = path.join(userDataDir, 'User', 'settings.json');
  const key = 'terminal.integrated.defaultProfile.linux';
  const start = sshTerminal => prepareLaunch({ files: localFiles, extensionsDir: path.join(userDataDir, 'extensions'),
    userDataDir, sshTerminal, prepare: async () => null });
  const profile = async () => JSON.parse(await localFiles.read(file))[key];
  await localFiles.write(file, JSON.stringify({ [key]: 'zsh' }));
  await start(true);
  assert.equal(await profile(), 'Worktabs SSH');
  await start(true);
  await start(false);
  assert.equal(await profile(), 'zsh');
});
