const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { run } = require('../src/commands');
const { readGhqSettings } = require('../src/repos/ghq-roots');
const { createSourcesPane } = require('../src/repos/sources-pane');
const { tempDir } = require('./support');

const HOME = path.resolve('home', 'me');
const settingsOf = (overrides = {}) => async () => ({ envRoot: '', configRoots: [], urlRoots: [], home: HOME, ...overrides });

function setup(overrides = {}) {
  const calls = [];
  const config = { repoSources: ['ghq', 'wsl:Ubuntu', 'oops'], ignoredRepoSources: ['wsl:Debian'] };
  const pane = createSourcesPane({
    config,
    saveConfig: (next, keys) => calls.push(['save', keys, next.repoSources, next.ignoredRepoSources]),
    repos: () => [
      { path: path.join(HOME, 'ghq', 'github.com', 'a', 'b'), sources: ['ghq'] },
      { path: path.join(HOME, 'src', 'x'), sources: ['ghq'] },
      { path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\r', sources: ['wsl:Ubuntu'] },
    ],
    listDistros: async () => ({ names: ['Ubuntu', 'Debian', 'Alma'], error: null }),
    sshHosts: () => ['box', 'lab'],
    hasGhq: async () => false,
    showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(HOME, 'src') + path.sep] }),
    changed: () => calls.push(['changed']),
    settings: settingsOf({ configRoots: [path.join(HOME, 'src')] }),
    run: async (...args) => { calls.push(['run', ...args.slice(0, 2)]); return ''; },
    platform: process.platform,
    home: HOME,
    ...overrides,
  });
  return { pane, calls, config };
}

test('state lists the roots with counts, the distributions and hosts, and what is not understood', async () => {
  const { pane } = setup({ platform: 'win32' });
  const state = await pane.state();
  assert.equal(state.ghq, false);
  assert.equal(state.wslError, null);
  assert.equal(state.roots.from, 'config');
  assert.deepEqual(state.roots.rows.map(({ primary, count }) => [primary, count]), [[true, 1]]);
  assert.deepEqual(state.view.wsl.distros.map(({ name, state: answer, count }) => [name, answer, count]), [['Ubuntu', 'chosen', 1], ['Debian', 'ignored', 0], ['Alma', 'new', 0]]);
  assert.deepEqual(state.view.ssh.map(({ alias }) => alias), ['box', 'lab']);
  assert.deepEqual(state.view.unknown, ['oops']);
});

test('state reads no WSL off Windows, and says when wsl.exe or git could not be read', async () => {
  let asked = false;
  const mac = await setup({ platform: 'darwin', listDistros: async () => { asked = true; return { names: [], error: null }; } }).pane.state();
  assert.equal(asked, false);
  assert.equal(mac.view.wsl, null);
  const slow = await setup({ platform: 'win32', listDistros: async () => ({ names: null, error: new Error('timed out') }), settings: async () => { throw new Error('git broke'); } }).pane.state();
  assert.equal(slow.wslError, 'timed out');
  assert.deepEqual(slow.view.wsl.distros.map(({ name, installed }) => [name, installed]), [['Ubuntu', null]]);
  assert.ok(slow.roots.error);
  const noWsl = await setup({ platform: 'win32', listDistros: async () => ({ names: [], error: new Error('no WSL') }) }).pane.state();
  assert.equal(noWsl.wslError, null);
  const env = await setup({ settings: settingsOf({ envRoot: path.join(HOME, 'env') }) }).pane.state();
  assert.equal(env.roots.from, 'env');
});

test('save writes only the two keys, only names offered, and only after the page was read', async () => {
  const { pane, calls, config } = setup({ platform: 'win32' });
  pane.save({ wsl: { Alma: true }, ssh: {} });
  assert.deepEqual(calls, []);
  await pane.state();
  pane.save({ wsl: { Alma: true, Ubuntu: true }, ssh: { box: true, evil: true } });
  assert.deepEqual(calls, [['save', ['repoSources', 'ignoredRepoSources'], ['ghq', 'wsl:Ubuntu', 'oops', 'wsl:Alma', 'ssh:box'], ['wsl:Debian']], ['changed']]);
  assert.deepEqual(config.repoSources, ['ghq', 'wsl:Ubuntu', 'oops', 'wsl:Alma', 'ssh:box']);
  calls.length = 0;
  pane.save({ wsl: { Alma: true }, ssh: {} });
  assert.deepEqual(calls, []);
});

test('a root is added only after it was picked, and not while GHQ_ROOT is set', async () => {
  const { pane } = setup();
  await assert.rejects(pane.addRoot(path.join(HOME, 'src')), /Add a root/);
  const env = setup({ settings: settingsOf({ envRoot: path.join(HOME, 'env') }) }).pane;
  assert.ok((await env.browseRoot()).error);
  const picked = await pane.browseRoot();
  assert.equal(picked.root, path.join(HOME, 'src'));
  assert.equal(picked.command, `git config --global --add ghq.root ${path.join(HOME, 'src')}`);
  await assert.rejects(pane.addRoot(path.join(HOME, 'other')), /Add a root/);
  assert.deepEqual((await setup({ showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }).pane.browseRoot()), { canceled: true });
});

test('a root that is already primary is not written again', async () => {
  const { pane, calls } = setup();
  await pane.browseRoot();
  await pane.addRoot(path.join(HOME, 'src'));
  assert.deepEqual(calls.filter((call) => call[0] === 'run'), []);
  assert.ok(calls.some((call) => call[0] === 'changed'));
});

// git with its global settings in a file of the test's own.
function realGit(t) {
  const dir = tempDir(t);
  const file = path.join(dir, 'gitconfig');
  fs.writeFileSync(file, '');
  const env = { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1', HOME: dir };
  const gitRun = (command, args, timeout, options = {}) => run(command, args, timeout, { ...options, env });
  const settings = () => readGhqSettings({ run: gitRun, env: {}, home: dir });
  const roots = async () => (await gitRun('git', ['config', '--global', '--get-all', 'ghq.root']).catch(() => '')).split(/\r?\n/).filter(Boolean);
  return { dir, gitRun, settings, roots };
}

test('adding a root listed already moves it to the end of ghq.root, where it is primary', async (t) => {
  const { dir, gitRun, settings, roots } = realGit(t);
  const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')];
  await gitRun('git', ['config', '--global', '--add', 'ghq.root', b]);
  await gitRun('git', ['config', '--global', '--add', 'ghq.root', a]);
  const { pane } = setup({ run: gitRun, settings, home: dir, showOpenDialog: async () => ({ canceled: false, filePaths: [b] }) });
  await pane.browseRoot();
  const state = await pane.addRoot(b);
  assert.deepEqual(await roots(), [a, b]);
  assert.equal(state.roots.rows[0].path, b);
});

test('a new root is added at the end, and an old git without --fixed-value adds it again', async (t) => {
  const { dir, gitRun, settings, roots } = realGit(t);
  const [a, b, c] = [path.join(dir, 'a'), path.join(dir, 'b'), path.join(dir, 'c')];
  await gitRun('git', ['config', '--global', '--add', 'ghq.root', b]);
  await gitRun('git', ['config', '--global', '--add', 'ghq.root', a]);
  const fresh = setup({ run: gitRun, settings, home: dir, showOpenDialog: async () => ({ canceled: false, filePaths: [c] }) }).pane;
  await fresh.browseRoot();
  await fresh.addRoot(c);
  assert.deepEqual(await roots(), [b, a, c]);
  // git before 2.37 exits with 129 on --fixed-value.
  const oldGit = (command, args, timeout, options) => (args.includes('--fixed-value')
    ? Promise.reject(Object.assign(new Error('unknown option'), { code: 129 }))
    : gitRun(command, args, timeout, options));
  const old = setup({ run: oldGit, settings, home: dir, showOpenDialog: async () => ({ canceled: false, filePaths: [a] }) }).pane;
  await old.browseRoot();
  const state = await old.addRoot(a);
  assert.deepEqual(await roots(), [b, a, c, a]);
  assert.equal(state.roots.rows[0].path, a);
});

test('the first root added keeps an existing ~/ghq, which ghq read only while no ghq.root was set', async (t) => {
  const { dir, gitRun, settings, roots } = realGit(t);
  const [ghq, b] = [path.join(dir, 'ghq'), path.join(dir, 'b')];
  fs.mkdirSync(ghq);
  const { pane } = setup({ run: gitRun, settings, home: dir, exists: fs.existsSync, showOpenDialog: async () => ({ canceled: false, filePaths: [b] }) });
  await pane.browseRoot();
  const state = await pane.addRoot(b);
  assert.deepEqual(await roots(), [ghq, b]);
  assert.deepEqual(state.roots.rows.map(({ path: root, primary }) => [root, primary]), [[b, true], [ghq, false]]);
  // Without a ~/ghq there is nothing to keep.
  const other = realGit(t);
  const c = path.join(other.dir, 'c');
  const fresh = setup({ run: other.gitRun, settings: other.settings, home: other.dir, exists: fs.existsSync, showOpenDialog: async () => ({ canceled: false, filePaths: [c] }) }).pane;
  await fresh.browseRoot();
  await fresh.addRoot(c);
  assert.deepEqual(await other.roots(), [c]);
});

test('a root added before a ghq.root from an included file says which file keeps the primary root', async (t) => {
  const { dir, gitRun, settings, roots } = realGit(t);
  const [a, b, z] = [path.join(dir, 'a'), path.join(dir, 'b'), path.join(dir, 'z')];
  const included = path.join(dir, 'included');
  fs.writeFileSync(included, `[ghq]\n\troot = ${z.replace(/\\/g, '/')}\n`);
  fs.writeFileSync(path.join(dir, 'gitconfig'), `[ghq]\n\troot = ${a.replace(/\\/g, '/')}\n[include]\n\tpath = ${included.replace(/\\/g, '/')}\n`);
  const { pane } = setup({ run: gitRun, settings, home: dir, showOpenDialog: async () => ({ canceled: false, filePaths: [b] }) });
  await pane.browseRoot();
  const state = await pane.addRoot(b);
  assert.ok((await roots()).some((value) => path.normalize(value) === path.normalize(b)));
  assert.equal(path.normalize(state.roots.rows[0].path), path.normalize(z));
  assert.match(state.warning, /included/);
  assert.match(state.warning, /comes after it/);
});

test('state carries the lists below the sources, and save writes them with the sources in one write', async () => {
  const calls = [];
  const config = { repoSources: ['ghq'], ignoredRepoSources: [], repos: ['C:\\a', 'C:\\b', 3], hiddenGithubOwners: ['big-org'], unclonedRepos: false, githubHosts: ['ghe.example.com'] };
  const { pane } = setup({
    config,
    saveConfig: (next, keys) => calls.push(['save', keys, Object.fromEntries(keys.map((key) => [key, next[key]]))]),
    changed: (keys) => calls.push(['changed', keys]),
    platform: 'darwin',
  });
  const state = await pane.state();
  assert.deepEqual([state.repos, state.hiddenOwners, state.uncloned, state.githubHosts], [['C:\\a', 'C:\\b'], ['big-org'], false, ['ghe.example.com']]);
  pane.save({ ghq: false, wsl: {}, ssh: {} }, { removeRepos: ['C:\\b'], showOwners: ['big-org'], unclonedRepos: true, githubHosts: ['ghe.example.com', 'git.example.co.jp'] });
  assert.deepEqual(calls, [
    ['save', ['repoSources', 'ignoredRepoSources', 'repos', 'hiddenGithubOwners', 'unclonedRepos', 'githubHosts'], {
      repoSources: [], ignoredRepoSources: [], repos: ['C:\\a', 3], hiddenGithubOwners: [], unclonedRepos: true, githubHosts: ['ghe.example.com', 'git.example.co.jp'],
    }],
    ['changed', ['repoSources', 'ignoredRepoSources', 'repos', 'hiddenGithubOwners', 'unclonedRepos', 'githubHosts']],
  ]);
  assert.deepEqual(config.repos, ['C:\\a', 3]);
  assert.equal(config.unclonedRepos, true);
  // Nothing that changes writes nothing.
  calls.length = 0;
  pane.save(null, { removeRepos: ['C:\\b'], unclonedRepos: true });
  assert.deepEqual(calls, []);
  // Only the owners: only that key.
  config.hiddenGithubOwners = ['x'];
  pane.save(null, { showOwners: ['X'] });
  assert.deepEqual(calls, [['save', ['hiddenGithubOwners'], { hiddenGithubOwners: [] }], ['changed', ['hiddenGithubOwners']]]);
});

test('save writes nothing when a host is not a host name or the file cannot be written', async () => {
  const calls = [];
  const config = { repoSources: ['ghq'], ignoredRepoSources: [], repos: ['C:\\a'], githubHosts: [] };
  const { pane } = setup({ config, saveConfig: () => calls.push('save'), changed: () => calls.push('changed'), platform: 'darwin' });
  await pane.state();
  assert.throws(() => pane.save(null, { removeRepos: ['C:\\a'], githubHosts: ['ghe example'] }), /ghe example/);
  assert.deepEqual(calls, []);
  assert.deepEqual(config.repos, ['C:\\a']);
  const failing = setup({ config, saveConfig: () => { throw new Error('EACCES'); }, changed: () => calls.push('changed'), platform: 'darwin' });
  assert.throws(() => failing.pane.save(null, { removeRepos: ['C:\\a'] }), /EACCES/);
  assert.deepEqual(config.repos, ['C:\\a']);
  assert.deepEqual(calls, []);
});
