const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { saveConfig } = require('../src/config');
const { makeRepo, tempDir } = require('./support');
const test = require('node:test');
const { createCloneCoordinator } = require('../src/repos/clone-coordinator');
const { repoKey } = require('../src/repos/clone');

const repo = { url: 'https://github.com/octo/hello', host: 'github.com', owner: 'octo', name: 'hello', visibility: 'private' };
const root = path.resolve('test-clones');
const ghqHome = path.join(root, 'ghq');
// GhqRoots (ghq-roots.js) with no root chosen: ghq's default ~/ghq.
const unset = (home = ghqHome) => ({ roots: [home], primary: home, urlRoots: [], forUrl: home, configured: false });
const chosen = (at) => ({ roots: [at], primary: at, urlRoots: [], forUrl: at, configured: true });
const wslHome = (distro) => `\\\\wsl.localhost\\${distro}\\home\\me\\ghq`;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

function setup(overrides = {}, { config: configOverrides = {}, list = [], ghqDistros = [], remotes = [] } = {}) {
  const calls = [];
  const opened = [];
  let current = null;
  const config = { repoSources: ['ghq'], repos: [], hiddenGithubOwners: [], cloneRoot: '', ...configOverrides };
  const repositories = {
    owned: [repo],
    ghqDistros: new Map(ghqDistros),
    list,
    remotes: new Map(remotes),
    add: (...args) => calls.push(['add', ...args]),
  };
  const cloning = new Set();
  const dialogs = {
    get current() { return current; },
    has: (test) => Boolean(current) && test(current),
    open: (options) => { opened.push(options); current = options; },
    close: () => { current = null; },
  };
  const coordinator = createCloneCoordinator({
    config, repositories, cloning, dialogs,
    saveConfig: (_config, keys) => calls.push(['save', keys]),
    messageBox: async (options) => { calls.push(['message', options.message]); return { response: 0 }; },
    pushState: () => calls.push(['push', [...cloning]]),
    sendRepos: () => calls.push(['send']),
    refreshRepos: () => calls.push(['refresh']),
    cloned: (folder) => calls.push(['cloned', folder]),
    log: (line) => calls.push(['log', line]),
    pickFolder: async () => null,
    windowOpen: () => true,
    hasGhq: async () => false,
    gitProtocol: async () => 'https',
    cloneRepo: async (_repo, { dest }) => dest || path.join(root, 'github.com', 'octo', 'hello'),
    placeFolder: (distro) => (distro ? `\\\\wsl.localhost\\${distro}\\` : null),
    platform: 'linux',
    exists: () => false,
    homedir: () => root,
    ghqRootsAt: async (distro) => unset(distro ? wslHome(distro) : ghqHome),
    runAt: async (folder, command, args) => { calls.push(['runAt', folder, command, args]); return ''; },
    makeFolder: async (folder) => { calls.push(['mkdir', folder]); },
    isFolder: () => true,
    ...overrides,
  });
  return { coordinator, calls, opened, config, cloning, dialogs };
}

test('ownedRepo finds the account repository by its address, in any spelling', () => {
  const { coordinator } = setup();
  assert.equal(coordinator.ownedRepo('https://github.com/Octo/Hello.git'), repo);
  assert.equal(coordinator.ownedRepo('https://github.com/octo/other'), null);
  assert.equal(coordinator.ownedRepo('not a url'), null);
});

test('clonePlaces is only here outside Windows', () => {
  const { coordinator } = setup({}, { ghqDistros: [['ubuntu', 'Ubuntu']] });
  assert.deepEqual(coordinator.clonePlaces(), [{ label: '', distro: null }]);
});

test('clonePlaces on Windows adds the distributions with ghq or listed repositories, whatever repoSources says', () => {
  const list = [{ path: '\\\\wsl.localhost\\Arch\\home\\me\\a' }, { path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\b' }];
  for (const repoSources of [['ghq'], ['ghq', 'wsl:ubuntu'], ['wsl']]) {
    const { coordinator } = setup({ platform: 'win32' }, { config: { repoSources }, list, ghqDistros: [['debian', 'Debian']] });
    assert.deepEqual(coordinator.clonePlaces().map((place) => place.distro), [null, 'Arch', 'Debian', 'Ubuntu']);
  }
});

test('clonePlaces offers every installed distribution without ghq, once they are read', async () => {
  const lists = [{ names: ['Ubuntu-24.04', 'debian'], error: null }, { names: null, error: new Error('timed out') }];
  const { coordinator } = setup({ platform: 'win32', listDistros: async () => lists.shift() },
    { config: { repoSources: ['ghq'] }, ghqDistros: [['debian', 'Debian']] });
  assert.deepEqual(coordinator.clonePlaces(), [{ label: 'Windows', distro: null }, { label: 'WSL: Debian', distro: 'Debian' }]);
  await coordinator.refreshDistros();
  assert.deepEqual(coordinator.clonePlaces(), [
    { label: 'Windows', distro: null },
    { label: 'WSL: Debian', distro: 'Debian' },
    { label: 'WSL: Ubuntu-24.04', distro: 'Ubuntu-24.04' },
  ]);
  // A read that did not answer in time keeps the last list.
  await coordinator.refreshDistros();
  assert.deepEqual(coordinator.clonePlaces().map((place) => place.distro), [null, 'Debian', 'Ubuntu-24.04']);
});

test('refreshDistros reads nothing outside Windows, and once at a time on Windows', async () => {
  let reads = 0;
  const listDistros = async () => { reads += 1; return { names: ['Ubuntu'], error: null }; };
  await setup({ listDistros }).coordinator.refreshDistros();
  assert.equal(reads, 0);
  const { coordinator } = setup({ platform: 'win32', listDistros });
  await Promise.all([coordinator.refreshDistros(), coordinator.refreshDistros()]);
  assert.equal(reads, 1);
});

test('startClone clones with ghq where it is installed, and the repository joins the list from ghq', async () => {
  const { coordinator, calls, cloning } = setup({ hasGhq: async () => true });
  await coordinator.startClone(repo, { label: '', distro: null });
  await settle();
  const folder = path.join(root, 'github.com', 'octo', 'hello');
  assert.deepEqual(calls.find((call) => call[0] === 'add'), ['add', folder, 'ghq', { provider: 'github', url: repo.url, visibility: 'private', current: null }]);
  assert.ok(calls.some((call) => call[0] === 'cloned' && call[1] === folder));
  assert.ok(!calls.some((call) => call[0] === 'save'));
  assert.equal(cloning.size, 0);
  assert.deepEqual(calls.find((call) => call[0] === 'push'), ['push', [repoKey(repo.url)]]);
});

test('a clone with ghq that the list does not read is added to config.repos', async () => {
  const { coordinator, calls, config } = setup({ hasGhq: async () => true }, { config: { repoSources: [] } });
  await coordinator.startClone(repo, { label: '', distro: null });
  await settle();
  const folder = path.join(root, 'github.com', 'octo', 'hello');
  assert.deepEqual(config.repos, [folder]);
  assert.ok(calls.some((call) => call[0] === 'save' && call[1][0] === 'repos'));
  assert.equal(calls.find((call) => call[0] === 'add')[2], 'config');
});

test('a completed clone retries only the settings write, including after another repository is added', async (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, 'hello');
  const other = path.join(dir, 'other');
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ locale: 'ja' }));
  let attempts = 0, clones = 0;
  const { coordinator, config, calls, cloning } = setup({
    hasGhq: async () => true,
    cloneRepo: async () => { clones++; return makeRepo(dir, 'hello'); },
    saveConfig: (next, keys) => {
      assert.deepEqual(keys, ['repos']);
      if (++attempts === 1) throw new Error('disk full');
      assert.deepEqual(next.repos, [other, folder]);
      saveConfig(next, keys);
    },
    messageBox: async (options) => {
      assert.match(options.message, /cloned/);
      assert.ok(options.detail.includes(folder));
      assert.deepEqual(config.repos, []);
      assert.equal(calls.some(([name]) => name === 'add' || name === 'cloned'), false);
      config.repos.push(other);
      return { response: 1 };
    },
  }, { config: { repoSources: [], file } });
  await coordinator.startClone(repo, { distro: null });
  await settle();
  assert.equal(clones, 1);
  assert.equal(attempts, 2);
  assert.equal(cloning.size, 0);
  assert.deepEqual(config.repos, [other, folder]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { locale: 'ja', repos: [other, folder] });
  assert.equal(calls.filter(([name]) => name === 'add').length, 1);
  assert.equal(fs.readFileSync(path.join(folder, 'README.md'), 'utf8'), 'hello\n');
});

test('a failed clone says what git said and is no longer marked as being cloned', async () => {
  const error = Object.assign(new Error('clone failed'), { stderr: 'fatal: repository not found\n' });
  const { coordinator, calls, cloning } = setup({ hasGhq: async () => true, cloneRepo: async () => { throw error; } });
  await coordinator.startClone(repo, { label: '', distro: null });
  await settle();
  assert.equal(cloning.size, 0);
  assert.ok(calls.some((call) => call[0] === 'log' && call[1] === `clone ${repo.url}: clone failed`));
  assert.ok(calls.some((call) => call[0] === 'message'));
  assert.ok(!calls.some((call) => call[0] === 'add'));
});

test('the dialog requests answer only while the clone dialog is in front', async () => {
  const { coordinator } = setup();
  const closed = { error: 'The dialog that asks where to clone is closed' };
  assert.deepEqual(coordinator.dialogRequests.check('/x'), closed);
  assert.deepEqual(await coordinator.dialogRequests.start('/x'), closed);
  assert.deepEqual(await coordinator.dialogRequests.browse('/x'), closed);
});

test('startClone without ghq or a root asks for the root once, from ~/ghq and the ghq roots in the list', async () => {
  const list = [
    { path: path.join(root, 'src', 'github.com', 'a', 'one'), git: true },
    { path: path.join(root, 'work', 'two'), git: true },
  ];
  const { coordinator, opened, cloning, calls } = setup({}, { list });
  await coordinator.startClone(repo, { label: '', distro: null });
  assert.equal(cloning.size, 0);
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], {
    kind: 'clone',
    url: repo.url,
    slug: 'octo/hello',
    place: '',
    root: ghqHome,
    choices: [{ root: path.join(root, 'src'), count: 1 }, { root: ghqHome, count: 0 }],
  });
  assert.ok(!calls.some(([name]) => name === 'runAt' || name === 'mkdir'));
  // While it is up, another clone does not start.
  await coordinator.startClone(repo, { label: '', distro: null });
  assert.equal(opened.length, 1);
});

test('the root dialog starts from cloneRoot when it is a ghq root, else ~/ghq', async () => {
  const src = path.join(root, 'src');
  const list = [{ path: path.join(src, 'github.com', 'a', 'one'), git: true }];
  const ghqRoot = setup({}, { list, config: { cloneRoot: src } });
  await ghqRoot.coordinator.startClone(repo, { distro: null });
  assert.equal(ghqRoot.opened[0].root, src);
  const parent = setup({}, { list, config: { cloneRoot: path.join(root, 'work') } });
  await parent.coordinator.startClone(repo, { distro: null });
  assert.equal(parent.opened[0].root, ghqHome);
  // cloneRoot in WSL is not a root here.
  const elsewhere = setup({ platform: 'win32' }, { list, config: { cloneRoot: '\\\\wsl.localhost\\Ubuntu\\home\\me\\src' } });
  await elsewhere.coordinator.startClone(repo, { distro: null });
  assert.equal(elsewhere.opened[0].root, ghqHome);
  assert.equal(elsewhere.opened[0].place, 'Windows');
});

test('startClone with a root set clones straight into ghq layout, and the scan lists it', async () => {
  const src = path.join(root, 'src');
  const seen = [];
  const { coordinator, calls, opened, config, cloning } = setup({
    ghqRootsAt: async (distro, url) => { seen.push([distro, url]); return chosen(src); },
  });
  await coordinator.startClone(repo, { label: '', distro: null });
  await settle();
  const dest = path.join(src, 'github.com', 'octo', 'hello');
  assert.deepEqual(seen, [[null, repo.url]]);
  assert.equal(opened.length, 0);
  assert.equal(calls.find((call) => call[0] === 'add')[1], dest);
  assert.equal(calls.find((call) => call[0] === 'add')[2], 'ghq');
  assert.deepEqual(config.repos, []);
  assert.equal(config.cloneRoot, '');
  assert.equal(cloning.size, 0);
});

test('a clone with a root set goes to the root git picks for its address', async () => {
  const work = path.join(root, 'work');
  const { coordinator, calls } = setup({ ghqRootsAt: async () => ({ ...chosen(path.join(root, 'src')), forUrl: work }) });
  await coordinator.startClone(repo, { distro: null });
  await settle();
  assert.equal(calls.find((call) => call[0] === 'add')[1], path.join(work, 'github.com', 'octo', 'hello'));
});

test('a git repository already where the clone goes joins the list; another folder there stops it', async () => {
  const src = path.join(root, 'src');
  const dest = path.join(src, 'github.com', 'octo', 'hello');
  let clones = 0;
  const cloneRepo = async () => { clones += 1; return dest; };
  const there = setup({ ghqRootsAt: async () => chosen(src), cloneRepo, exists: (p) => p === dest || p === path.join(dest, '.git') });
  await there.coordinator.startClone(repo, { distro: null });
  await settle();
  assert.equal(clones, 0);
  assert.equal(there.calls.find((call) => call[0] === 'add')[1], dest);
  assert.equal(there.cloning.size, 0);
  const other = setup({ ghqRootsAt: async () => chosen(src), cloneRepo, exists: (p) => p === dest });
  await other.coordinator.startClone(repo, { distro: null });
  await settle();
  assert.equal(clones, 0);
  assert.deepEqual(other.calls.filter((call) => call[0] === 'message').map((call) => call[1]), ['Could not clone octo/hello.']);
  assert.ok(!other.calls.some((call) => call[0] === 'add'));
  assert.equal(other.cloning.size, 0);
});

test('a repository listed with the same remote is not cloned again', async () => {
  const listed = path.join(root, 'elsewhere', 'hello');
  // By the remote's address, or by where GitHub has a renamed one now.
  for (const remote of [{ url: 'https://github.com/Octo/Hello.git', current: null }, { url: 'https://github.com/octo/old-name', current: repo.url }]) {
    let asked = 0;
    const { coordinator, calls, cloning } = setup({ hasGhq: async () => { asked += 1; return true; } },
      { list: [{ path: listed, git: true }], remotes: [[listed.toLowerCase(), remote]] });
    await coordinator.startClone(repo, { distro: null });
    await settle();
    assert.equal(asked, 0);
    assert.equal(cloning.size, 0);
    assert.deepEqual(calls.filter((call) => call[0] === 'message').map((call) => call[1]), ['octo/hello is already cloned.']);
    assert.ok(!calls.some((call) => call[0] === 'add' || call[0] === 'push'));
  }
});

test('a root of a distribution on a Windows drive still clones with git in that distribution', async () => {
  const seen = [];
  const { coordinator, calls, config } = setup({
    platform: 'win32',
    // ghq.root = /mnt/c/repos in Ubuntu: the app keeps it as C:\repos.
    ghqRootsAt: async () => chosen('C:\\repos'),
    gitProtocol: async (at) => { seen.push(['protocol', at]); return 'https'; },
    cloneRepo: async (_repo, options) => { seen.push(['clone', options.dest, options.distro]); return options.dest; },
  }, { config: { repoSources: ['ghq', 'wsl'] } });
  await coordinator.startClone(repo, { label: 'WSL: Ubuntu', distro: 'Ubuntu' });
  await settle();
  const dest = 'C:\\repos\\github.com\\octo\\hello';
  assert.deepEqual(seen, [['protocol', '\\\\wsl.localhost\\Ubuntu\\'], ['clone', dest, 'Ubuntu']]);
  // Into a distribution not chosen yet ("wsl" no longer reads every one): it is chosen, so that
  // its scan lists the clone.
  assert.equal(calls.find((call) => call[0] === 'add')[2], 'wsl:Ubuntu');
  assert.deepEqual(config.repoSources, ['ghq', 'wsl', 'wsl:Ubuntu']);
  assert.deepEqual(calls.filter((call) => call[0] === 'save'), [['save', ['repoSources', 'ignoredRepoSources']]]);
  assert.deepEqual(config.repos, []);
});

test('a clone into a distribution chosen already saves nothing; one declined is chosen again', async () => {
  const clone = async (config) => {
    const run = setup({
      platform: 'win32',
      ghqRootsAt: async () => chosen(wslHome('Ubuntu')),
      cloneRepo: async (_repo, options) => options.dest,
    }, { config });
    await run.coordinator.startClone(repo, { label: 'WSL: Ubuntu', distro: 'Ubuntu' });
    await settle();
    return run;
  };
  const chosenAlready = await clone({ repoSources: ['ghq', 'wsl:ubuntu'] });
  assert.equal(chosenAlready.calls.find((call) => call[0] === 'add')[2], 'wsl:Ubuntu');
  assert.ok(!chosenAlready.calls.some((call) => call[0] === 'save'));
  const declined = await clone({ repoSources: ['ghq'], ignoredRepoSources: ['wsl:Ubuntu'] });
  assert.deepEqual([declined.config.repoSources, declined.config.ignoredRepoSources], [['ghq', 'wsl:Ubuntu'], []]);
});

test('a clone into WSL whose choice cannot be saved is kept in config.repos instead', async () => {
  const { coordinator, calls, config } = setup({
    platform: 'win32',
    ghqRootsAt: async () => chosen(wslHome('Ubuntu')),
    cloneRepo: async (_repo, options) => options.dest,
    saveConfig: (_config, keys) => {
      if (keys.includes('repoSources')) throw new Error('read-only');
      calls.push(['save', keys]);
    },
  }, { config: { repoSources: ['ghq'] } });
  await coordinator.startClone(repo, { label: 'WSL: Ubuntu', distro: 'Ubuntu' });
  await settle();
  assert.equal(calls.find((call) => call[0] === 'add')[2], 'config');
  assert.deepEqual(config.repoSources, ['ghq']);
  assert.equal(config.repos.length, 1);
  assert.ok(calls.some((call) => call[0] === 'log' && /read-only/.test(call[1])));
});

test('roots that cannot be read are not taken for none: the clone stops and says why', async () => {
  const error = Object.assign(new Error('git config failed'), { stderr: 'fatal: bad config line 3 in file ~/.gitconfig\n' });
  const { coordinator, calls, opened, cloning } = setup({ ghqRootsAt: async () => { throw error; } });
  await coordinator.startClone(repo, { distro: null });
  assert.equal(opened.length, 0);
  assert.equal(cloning.size, 0);
  assert.deepEqual(calls.filter((call) => call[0] === 'message').map((call) => call[1]), ["Could not read ghq.root from git's settings."]);
  assert.ok(calls.some((call) => call[0] === 'log' && /bad config|git config failed/.test(call[1])));
});

test('Save and clone makes the root, adds it to ghq.root, and clones under it once', async () => {
  const { coordinator, calls, config, cloning, dialogs } = setup({ platform: process.platform });
  await coordinator.openCloneDialog(repo, null);
  assert.equal(dialogs.current.root, ghqHome);
  assert.equal(coordinator.dialogRequests.check('').error, 'Enter the root folder');
  assert.equal(coordinator.dialogRequests.check('relative').error, 'Enter a full path');
  const dest = path.join(ghqHome, 'github.com', 'octo', 'hello');
  assert.deepEqual(coordinator.dialogRequests.check(ghqHome), { root: ghqHome, dest, distro: null, linux: null, rootLinux: null, error: null });
  const started = coordinator.dialogRequests.start(ghqHome);
  assert.equal(cloning.size, 1);
  assert.deepEqual(await coordinator.dialogRequests.start(ghqHome), { error: 'This repository is being cloned' });
  assert.deepEqual(await started, {});
  await settle();
  const steps = calls.filter(([name]) => ['mkdir', 'runAt', 'add'].includes(name)).map((call) => call.slice(0, 4));
  assert.deepEqual(steps, [
    ['mkdir', ghqHome],
    ['runAt', null, 'git', ['config', '--global', '--add', 'ghq.root', ghqHome]],
    ['add', dest, 'ghq', { provider: 'github', url: repo.url, visibility: 'private', current: null }],
  ]);
  // cloneRoot is no longer written: ghq.root is where the root is kept.
  assert.equal(config.cloneRoot, '');
  assert.ok(!calls.some((call) => call[0] === 'save'));
  assert.equal(cloning.size, 0);
});

test('Save and clone into WSL makes the root and writes ghq.root with git in the distribution', async () => {
  const ghq = wslHome('Ubuntu');
  const { coordinator, calls, config } = setup({ platform: 'win32' }, { config: { repoSources: ['ghq', 'wsl'] } });
  await coordinator.startClone(repo, { label: 'WSL: Ubuntu', distro: 'Ubuntu' });
  assert.deepEqual(coordinator.dialogRequests.check(ghq), {
    root: ghq,
    dest: `${ghq}\\github.com\\octo\\hello`,
    distro: 'Ubuntu',
    linux: '/home/me/ghq/github.com/octo/hello',
    rootLinux: '/home/me/ghq',
    error: null,
  });
  // The root must be where the dialog is for: not another distribution.
  assert.equal(coordinator.dialogRequests.check('\\\\wsl.localhost\\Debian\\home\\me\\ghq').error, 'Choose a folder in WSL: Ubuntu');
  // Nor a network share, which has no path there.
  assert.equal(coordinator.dialogRequests.check('\\\\server\\share\\repos').error, 'Choose a folder in WSL: Ubuntu');
  // A Windows drive is the distribution's /mnt, however it is written (the folder picker gives
  // C:\). Only Windows resolves C:\ as a drive.
  for (const text of process.platform === 'win32' ? ['\\\\wsl.localhost\\Ubuntu\\mnt\\c\\repos', 'C:\\repos'] : []) {
    assert.deepEqual(coordinator.dialogRequests.check(text), {
      root: 'C:\\repos',
      dest: 'C:\\repos\\github.com\\octo\\hello',
      distro: 'Ubuntu',
      linux: '/mnt/c/repos/github.com/octo/hello',
      rootLinux: '/mnt/c/repos',
      error: null,
    });
  }
  assert.deepEqual(await coordinator.dialogRequests.start(ghq), {});
  await settle();
  const at = '\\\\wsl.localhost\\Ubuntu\\';
  assert.deepEqual(calls.filter((call) => call[0] === 'runAt'), [
    ['runAt', at, 'mkdir', ['-p', '--', '/home/me/ghq']],
    ['runAt', at, 'git', ['config', '--global', '--add', 'ghq.root', '/home/me/ghq']],
  ]);
  assert.ok(!calls.some((call) => call[0] === 'mkdir'));
  // The distribution is chosen, and its scan lists the clone without ghq.
  assert.equal(calls.find((call) => call[0] === 'add')[2], 'wsl:Ubuntu');
  assert.deepEqual(config.repos, []);
});

test('Save and clone into WSL with a root on a Windows drive writes its /mnt path in the distribution', { skip: process.platform !== 'win32' && 'only Windows resolves C:\\ as a drive' }, async () => {
  const seen = [];
  const { coordinator, calls } = setup({
    platform: 'win32',
    cloneRepo: async (_repo, options) => { seen.push([options.dest, options.distro]); return options.dest; },
  });
  await coordinator.openCloneDialog(repo, 'Ubuntu');
  assert.deepEqual(await coordinator.dialogRequests.start('C:\\repos'), {});
  await settle();
  const at = '\\\\wsl.localhost\\Ubuntu\\';
  assert.deepEqual(calls.filter((call) => call[0] === 'runAt'), [
    ['runAt', at, 'mkdir', ['-p', '--', '/mnt/c/repos']],
    ['runAt', at, 'git', ['config', '--global', '--add', 'ghq.root', '/mnt/c/repos']],
  ]);
  assert.deepEqual(seen, [['C:\\repos\\github.com\\octo\\hello', 'Ubuntu']]);
});

test('a dialog here refuses a root in WSL', async () => {
  const { coordinator } = setup({ platform: 'win32' });
  await coordinator.openCloneDialog(repo, null);
  assert.equal(coordinator.dialogRequests.check(wslHome('Ubuntu')).error, 'Choose a folder in Windows');
});

test('a root that cannot be made or saved stops before cloning, and the dialog stays usable', async () => {
  const failing = (what) => async () => { throw Object.assign(new Error(`${what} failed`), { stderr: `error: could not lock config file\n` }); };
  const made = setup({ platform: process.platform, makeFolder: async () => { throw new Error('mkdir failed'); } });
  await made.coordinator.openCloneDialog(repo, null);
  assert.match((await made.coordinator.dialogRequests.start(ghqHome)).error, /^Could not create .*: mkdir failed$/);
  assert.ok(!made.calls.some((call) => call[0] === 'runAt'));
  const saved = setup({ platform: process.platform, runAt: failing('git') });
  await saved.coordinator.openCloneDialog(repo, null);
  assert.deepEqual(await saved.coordinator.dialogRequests.start(ghqHome), { error: 'Could not save ghq.root: could not lock config file' });
  for (const { calls, cloning, coordinator } of [made, saved]) {
    assert.equal(cloning.size, 0);
    assert.ok(!calls.some((call) => call[0] === 'add'));
    assert.equal(coordinator.isCloning(repo), false);
  }
});

test('the dialog opened by the control port with a root set starts from that root', async () => {
  const src = path.join(root, 'src');
  const { coordinator, dialogs } = setup({ ghqRootsAt: async () => chosen(src) });
  await coordinator.openCloneDialog(repo, null);
  assert.equal(dialogs.current.root, src);
});

test('Browse in the dialog picks the root, opening near the root written', async () => {
  const picked = [];
  const near = path.join(root, 'work');
  const { coordinator } = setup({
    exists: (folder) => folder === near,
    pickFolder: async (options) => { picked.push(options); return picked.length === 1 ? path.join(root, 'elsewhere') : null; },
  });
  await coordinator.openCloneDialog(repo, null);
  assert.deepEqual(await coordinator.dialogRequests.browse(path.join(near, 'missing')), { root: path.join(root, 'elsewhere') });
  assert.equal(picked[0].defaultPath, near);
  assert.equal(picked[0].title, 'Root folder for repositories (ghq.root)');
  assert.deepEqual(await coordinator.dialogRequests.browse(''), { root: null });
  assert.equal(picked[1].defaultPath, root);
});

test('Browse in a dialog for WSL starts in that distribution\'s /home when no folder is written', async () => {
  const picked = [];
  const home = '\\\\wsl.localhost\\Ubuntu\\home';
  const options = (exists) => ({ platform: 'win32', exists, pickFolder: async (o) => { picked.push(o); return null; } });
  const first = setup(options((folder) => folder === home));
  await first.coordinator.openCloneDialog(repo, 'Ubuntu');
  await first.coordinator.dialogRequests.browse('');
  assert.equal(picked[0].defaultPath, home);
  // The distribution's root when /home cannot be seen.
  const second = setup(options(() => false));
  await second.coordinator.openCloneDialog(repo, 'Ubuntu');
  await second.coordinator.dialogRequests.browse('');
  assert.equal(picked[1].defaultPath, '\\\\wsl.localhost\\Ubuntu\\');
  // A dialog for here still starts in the home folder.
  const here = setup(options(() => false));
  await here.coordinator.openCloneDialog(repo, null);
  await here.coordinator.dialogRequests.browse('');
  assert.equal(picked[2].defaultPath, root);
});

test('hideOwner keeps the owner out once, and redraws the list', () => {
  const { coordinator, calls, config } = setup();
  coordinator.hideOwner('github.com', 'octo');
  coordinator.hideOwner('github.com', 'Octo');
  assert.deepEqual(config.hiddenGithubOwners, ['octo']);
  assert.equal(calls.filter((call) => call[0] === 'save').length, 1);
  assert.equal(calls.filter((call) => call[0] === 'send').length, 2);
});
