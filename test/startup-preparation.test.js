const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareCodeServer, wrapperProblem } = require('../src/code-server/startup-preparation');
const { StartupGate } = require('../src/tabs/startup-gate');

test('wrapperProblem names a missing or broken claude wrapper only when Claude is turned on', () => {
  const wrapExe = '/data/bin/claude-wrap';
  assert.equal(wrapperProblem({ agents: ['codex'], platform: 'darwin', wrapExe, exists: false, error: null }), null);
  assert.equal(wrapperProblem({ agents: ['claude'], platform: 'darwin', wrapExe, exists: true, error: null }), null);
  assert.equal(wrapperProblem({ agents: ['claude'], platform: 'win32', wrapExe: 'C:\\claude-wrap.exe', exists: false, error: null }),
    'C:\\claude-wrap.exe is missing. Run npm run build:native.');
  assert.equal(wrapperProblem({ agents: ['claude'], platform: 'darwin', wrapExe, exists: true, error: new Error('read-only') }),
    `Could not set up the claude wrapper (${wrapExe}). read-only`);
  assert.equal(wrapperProblem({ agents: ['claude'], platform: 'darwin', wrapExe, exists: false, error: null }),
    `Could not set up the claude wrapper (${wrapExe}).`);
});

function setup({ config = {}, ensure, install = null, extensions, wrapper = null } = {}) {
  const shown = [];
  const calls = [];
  const startup = new StartupGate();
  const servers = {
    checkInstall: () => install,
    ensureExtensions: extensions || (async (specs) => calls.push(['extensions', specs])),
  };
  const run = () => prepareCodeServer({
    config: { codeServerVersion: '4.0.0', file: '/data/config.json', ...config },
    show: (title, detail, progress) => shown.push(progress === undefined ? [title, detail] : [title, detail, progress]),
    startup,
    ensureCodeServer: ensure || (async (options) => { calls.push(['ensure', options.version]); return '/data/code-server'; }),
    createServers: (dir) => { calls.push(['create', dir]); return servers; },
    made: (made) => calls.push(['made', made === servers]),
    wrapper: () => wrapper,
    specs: () => ['ext'],
    changed: () => calls.push(['changed']),
  });
  return { run, shown, calls, startup, servers };
}

test('code-server is downloaded, the extensions installed, and the gate opened', async () => {
  const { run, shown, calls, startup, servers } = setup();
  assert.equal(await run(), servers);
  assert.equal(startup.status, 'ready');
  assert.deepEqual(calls, [['ensure', '4.0.0'], ['create', '/data/code-server'], ['made', true], ['extensions', ['ext']]]);
  assert.deepEqual(shown.map(([, detail]) => detail), [
    'Preparing code-server 4.0.0…', 'Checking the extensions…', 'Open a worktree from the side bar on the left.',
  ]);
});

test('repair rechecks prerequisites and lets new tab attempts through after a failed extension install', async () => {
  let attempts = 0;
  const { run, calls, startup, servers } = setup({
    extensions: async () => { if (++attempts < 3) throw new Error('install ' + attempts); },
  });
  assert.equal(await run(), null);
  const original = startup.wait();
  await assert.rejects(original, /install 1/);
  servers.checkInstall = () => 'code-server unavailable';
  await assert.rejects(startup.retryAfterRepair(), /code-server unavailable/);
  servers.checkInstall = () => null;
  await assert.rejects(startup.retryAfterRepair(), /install 2/);
  await assert.rejects(startup.wait(), /install 2/);
  assert.equal(startup.status, 'failed');
  assert.equal(await startup.retryAfterRepair(), true);
  assert.equal(startup.status, 'ready');
  await startup.wait();
  await assert.rejects(original, /install 1/);
  assert.equal(await startup.retryAfterRepair(), false);
  assert.equal(attempts, 3);
  assert.equal(calls.filter(([op]) => op === 'made').length, 1);
  const settings = setup({ wrapper: 'missing wrapper' });
  await settings.run();
  assert.equal(await settings.startup.retryAfterRepair(), false);
  await assert.rejects(settings.startup.wait(), /missing wrapper/);
});

test('the page without tabs shows how far the download and the extracting of code-server have gone', async () => {
  const { run, shown } = setup({
    ensure: async ({ onProgress, onExtract }) => {
      onProgress(59, 236);
      onProgress(236, 236);
      onExtract(118, 236);
      return '/data/code-server';
    },
  });
  await run();
  assert.deepEqual(shown.slice(0, 4), [
    ['Worktabs', 'Preparing code-server 4.0.0…'],
    ['Worktabs', 'Downloading code-server 4.0.0… 59 / 236 MB', 0.25],
    ['Worktabs', 'Downloading code-server 4.0.0… 236 / 236 MB', 1],
    ['Worktabs', 'Extracting code-server 4.0.0…', 0.5],
  ]);
  assert.deepEqual(shown[4], ['Worktabs', 'Checking the extensions…']);
});

test('a stand-in code-server from a development check is used as it is', async () => {
  const { run, calls } = setup({ config: { devCodeServerDir: '/opt/code-server' } });
  await run();
  assert.deepEqual(calls[0], ['create', '/opt/code-server']);
});

test('a code-server folder left in the settings file is not used (#517)', async () => {
  const { run, calls } = setup({ config: { devCodeServerDir: '', codeServerDir: '/opt/code-server' } });
  await run();
  assert.deepEqual(calls.slice(0, 2), [['ensure', '4.0.0'], ['create', '/data/code-server']]);
});

test('each step that fails shows why and fails the gate', async () => {
  const download = setup({ ensure: async () => { throw new Error('offline'); } });
  assert.equal(await download.run(), null);
  assert.equal(download.startup.status, 'failed');
  assert.deepEqual(download.shown.at(-1), ['Could not prepare code-server', 'offline']);
  await assert.rejects(download.startup.wait(), /Could not prepare code-server: offline/);

  const settings = setup({ wrapper: 'claude-wrap.exe is missing.' });
  assert.equal(await settings.run(), null);
  assert.deepEqual(settings.shown.at(-1), ['Settings needed', 'claude-wrap.exe is missing. (settings file: /data/config.json)']);
  assert.deepEqual(settings.calls.at(-1), ['changed']);
  // The control port still comes up, to look into it.
  assert.ok(settings.calls.some(([kind]) => kind === 'made'));

  const install = setup({ install: 'code-server is not installed', wrapper: 'ignored' });
  await install.run();
  assert.match(install.shown.at(-1)[1], /^code-server is not installed/);

  const extensions = setup({ extensions: async () => { throw new Error('gallery down'); } });
  assert.equal(await extensions.run(), null);
  assert.equal(extensions.startup.status, 'failed');
  assert.deepEqual(extensions.shown.at(-1), ['Could not install the extensions', 'gallery down']);
});
