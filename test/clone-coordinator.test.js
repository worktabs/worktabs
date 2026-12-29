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
  const config = { repoSources: ['ghq'], repos: [], hiddenGithubOwners: [], ...configOverrides };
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
    open: (options) => { opened.push(options); calls.push(['open', options.mode || 'root']); current = options; },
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

// What the coordinator did, in order. A push tells whether anything was marked as being cloned then.
const steps = (calls) => calls.map(([name, value]) => (name === 'push' ? `push ${value.length ? 'cloning' : 'idle'}` : name));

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

test('the root dialog starts from ~/ghq, and a leftover cloneRoot from earlier versions is ignored', async () => {
  const src = path.join(root, 'src');
  const list = [{ path: path.join(src, 'github.com', 'a', 'one'), git: true }];
  const leftover = setup({}, { list, config: { cloneRoot: src } });
  await leftover.coordinator.startClone(repo, { distro: null });
  assert.equal(leftover.opened[0].root, ghqHome);
  // The listed root is still offered as a choice.
  assert.deepEqual(leftover.opened[0].choices, [{ root: src, count: 1 }, { root: ghqHome, count: 0 }]);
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
  assert.ok(!('cloneRoot' in config));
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
  // ghq.root is where the root is kept, not Worktabs' settings.
  assert.ok(!('cloneRoot' in config));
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

// ---- Cloning by URL ("Clone repository…") ------------------------------------------------------

const lab = 'https://gitlab.com/g/sub/p';

test('Clone repository… opens the URL dialog with the places to clone at, once at a time', async () => {
  const { coordinator, opened } = setup({ platform: 'win32', listDistros: async () => ({ names: ['Ubuntu'] }) });
  await coordinator.openUrlDialog();
  await coordinator.openUrlDialog();
  assert.deepEqual(opened, [{ kind: 'clone', mode: 'url', places: ['Windows', 'WSL: Ubuntu'] }]);
});

test('the URL dialog says what the URL comes to, and where repositories go before one is written', async () => {
  const src = path.join(root, 'src');
  const none = setup();
  await none.coordinator.openUrlDialog();
  assert.deepEqual(await none.coordinator.dialogRequests.check({ url: '' }), { empty: true, pattern: '', distro: null });
  assert.equal((await none.coordinator.dialogRequests.check({ url: 'octo/hello' })).urlError, 'Enter a URL that starts with https:// or ssh://, or is git@host:owner/repo');
  const set = setup({ ghqRootsAt: async () => chosen(src) });
  await set.coordinator.openUrlDialog();
  assert.deepEqual(await set.coordinator.dialogRequests.check({ url: ' ' }), { empty: true, pattern: path.join(src, '<host>', '<owner>', '<name>'), distro: null });
});

test('a URL clone with a root set goes into ghq layout with every folder of the path, over the URL as it is', async () => {
  const src = path.join(root, 'src');
  const seen = [];
  const { coordinator, calls, cloning } = setup({
    ghqRootsAt: async (distro, url) => { seen.push(url); return chosen(src); },
    gitProtocol: async () => { throw new Error('gh is not asked for a URL'); },
    cloneRepo: async (cloned, options) => { seen.push([cloned.remote, options]); return options.dest; },
  });
  await coordinator.openUrlDialog();
  const dest = path.join(src, 'gitlab.com', 'g', 'sub', 'p');
  assert.deepEqual(await coordinator.dialogRequests.check({ url: `${lab}/-/tree/main`, place: 0 }), { slug: 'g/sub/p', ghq: false, dest, distro: null, linux: null });
  assert.deepEqual(await coordinator.dialogRequests.start({ url: `${lab}/-/tree/main`, place: 0 }), {});
  assert.deepEqual(seen, [lab, [lab, { folder: null, ghq: false, ssh: false, dest, distro: null }]]);
  // Without a key: the next read of the remotes tells what the host is (a GitHub host gh signs in to, say).
  assert.deepEqual(calls.find((call) => call[0] === 'add'), ['add', dest, 'ghq', {
    provider: 'gitlab', url: null, owner: { host: 'gitlab.com', owner: 'g/sub' }, visibility: null, current: null,
  }]);
  assert.ok(calls.some((call) => call[0] === 'cloned' && call[1] === dest));
  assert.equal(cloning.size, 0);
});

test('a URL clone deeper than the scan without ghq looks is kept in config.repos; ghq lists one at any depth', async () => {
  const src = path.join(root, 'src');
  const deep = 'https://gitlab.com/g/a/b/c/d/p';
  const dest = path.join(src, 'gitlab.com', 'g', 'a', 'b', 'c', 'd', 'p');
  const clone = async (overrides) => {
    const run = setup({ ghqRootsAt: async () => chosen(src), cloneRepo: async () => dest, ...overrides });
    await run.coordinator.openUrlDialog();
    assert.deepEqual(await run.coordinator.dialogRequests.start({ url: deep, place: 0 }), {});
    return run;
  };
  const git = await clone({});
  assert.equal(git.calls.find((call) => call[0] === 'add')[2], 'config');
  assert.deepEqual(git.config.repos, [dest]);
  const ghq = await clone({ hasGhq: async () => true });
  assert.equal(ghq.calls.find((call) => call[0] === 'add')[2], 'ghq');
  assert.deepEqual(ghq.config.repos, []);
  // A location that cannot be saved asks to retry behind the dialog (DialogQueue): the start does
  // not wait for that answer, so the dialog closes, and the repository stays marked as being
  // cloned until it is answered.
  let answer;
  const asked = [];
  const failing = await clone({
    saveConfig: () => { throw new Error('read-only'); },
    messageBox: (options) => { asked.push(options.message); return new Promise((resolve) => { answer = resolve; }); },
  });
  await settle();
  assert.deepEqual(asked, ['The repository was cloned, but its location could not be saved.']);
  assert.equal(failing.cloning.size, 1);
  answer({ response: 0 });
  await settle();
  assert.equal(failing.cloning.size, 0);
  assert.ok(!failing.calls.some((call) => call[0] === 'add'));
});

test('a URL clone with ghq there runs ghq get with the URL, and asks git for the root of an scp-like URL as ssh://', async () => {
  const seen = [];
  const folder = path.join(ghqHome, 'github.com', 'octo', 'other');
  const { coordinator, calls } = setup({
    hasGhq: async () => true,
    ghqRootsAt: async (distro, url) => { seen.push(url); return unset(); },
    cloneRepo: async (cloned, options) => { seen.push([cloned.remote, options.ghq, options.ssh]); return folder; },
  });
  await coordinator.openUrlDialog();
  const sent = { url: 'git@github.com:octo/other.git', place: 0 };
  assert.deepEqual(await coordinator.dialogRequests.check(sent), { slug: 'octo/other', ghq: true, dest: folder, distro: null, linux: null });
  assert.deepEqual(await coordinator.dialogRequests.start(sent), {});
  assert.deepEqual(seen, ['ssh://git@github.com/octo/other.git', ['git@github.com:octo/other.git', true, true]]);
  const added = calls.find((call) => call[0] === 'add');
  assert.equal(added[3].url, 'https://github.com/octo/other');
  assert.equal(added[3].provider, 'github');
  // Kept without a key, so that the next read resolves the SSH host (it may be an alias).
  assert.ok(!('key' in added[3]));
});

test('a URL clone over an SSH alias is read again, so the host it stands for is kept', async () => {
  const folder = path.join(ghqHome, 'github-work', 'octo', 'hello');
  const { coordinator, calls } = setup({ hasGhq: async () => true, cloneRepo: async () => folder });
  await coordinator.openUrlDialog();
  assert.deepEqual(await coordinator.dialogRequests.start({ url: 'git@github-work:octo/hello.git', place: 0 }), {});
  const added = calls.find((call) => call[0] === 'add')[3];
  assert.equal(added.provider, 'other');
  // RepositoryService reads a remote again when its key is undefined (readRemotes resolves the alias).
  assert.equal(added.key, undefined);
});

test('a URL whose repository is listed is not cloned: the start shows it in the list', async () => {
  const listed = path.join(root, 'elsewhere', 'p');
  const byKey = setup({}, { list: [{ path: listed, git: true }], remotes: [[listed.toLowerCase(), { provider: 'gitlab', url: null, key: 'gitlab.com/g/sub/p' }]] });
  await byKey.coordinator.openUrlDialog();
  assert.deepEqual(await byKey.coordinator.dialogRequests.check({ url: `${lab}.git` }), { slug: 'g/sub/p', listed });
  assert.deepEqual(await byKey.coordinator.dialogRequests.start({ url: `${lab}.git` }), { shown: true });
  assert.deepEqual(byKey.calls.filter((call) => call[0] === 'cloned'), [['cloned', listed]]);
  assert.ok(!byKey.calls.some((call) => call[0] === 'add' || call[0] === 'push'));
  // A repository whose remote is not read yet, by its folder in ghq's layout.
  const unread = path.join(root, 'src', 'gitlab.com', 'g', 'sub', 'p');
  const byFolder = setup({}, { list: [{ path: unread, git: true }] });
  await byFolder.coordinator.openUrlDialog();
  assert.equal((await byFolder.coordinator.dialogRequests.check({ url: lab })).listed, unread);
  // An SSH host of ~/.ssh/config, by the host it stands for.
  const github = path.join(root, 'work', 'hello');
  const alias = setup({ sshHostname: async (_folder, host) => (host === 'github-work' ? 'github.com' : null) },
    { list: [{ path: github, git: true }], remotes: [[github.toLowerCase(), { provider: 'github', url: repo.url, key: 'github.com/octo/hello' }]] });
  await alias.coordinator.openUrlDialog();
  assert.equal((await alias.coordinator.dialogRequests.check({ url: 'git@github-work:octo/hello.git' })).listed, github);
});

test('a URL clone without ghq or a root asks for the root in the dialog, saves it, then clones', async () => {
  const { coordinator, calls } = setup({ platform: process.platform, cloneRepo: async (_r, options) => options.dest }, {
    list: [{ path: path.join(root, 'src', 'github.com', 'a', 'one'), git: true }],
  });
  await coordinator.openUrlDialog();
  const dest = path.join(ghqHome, 'gitlab.com', 'g', 'sub', 'p');
  const first = await coordinator.dialogRequests.check({ url: lab, place: 0, root: null });
  assert.equal(first.needsRoot, true);
  assert.equal(first.root, ghqHome);
  assert.deepEqual(first.choices, [{ root: path.join(root, 'src'), count: 1 }, { root: ghqHome, count: 0 }]);
  assert.deepEqual(first.check, { root: ghqHome, dest, distro: null, linux: null, rootLinux: null, error: null });
  assert.equal((await coordinator.dialogRequests.check({ url: lab, place: 0, root: 'relative' })).check.error, 'Enter a full path');
  assert.deepEqual(await coordinator.dialogRequests.start({ url: lab, place: 0, root: 'relative' }), { error: 'Enter a full path' });
  assert.deepEqual(await coordinator.dialogRequests.start({ url: lab, place: 0, root: ghqHome }), {});
  assert.deepEqual(calls.filter((call) => call[0] === 'mkdir' || call[0] === 'runAt'), [
    ['mkdir', ghqHome],
    ['runAt', null, 'git', ['config', '--global', '--add', 'ghq.root', ghqHome]],
  ]);
  assert.equal(calls.find((call) => call[0] === 'add')[1], dest);
});

test('a URL clone into WSL without a root says the Linux paths, saves the root there, and chooses the distribution', async () => {
  const { coordinator, calls, config } = setup({ platform: 'win32', listDistros: async () => ({ names: ['Ubuntu'] }), cloneRepo: async (_r, options) => options.dest },
    { config: { repoSources: ['ghq'], ignoredRepoSources: ['wsl:Ubuntu'] } });
  await coordinator.openUrlDialog();
  const sent = { url: 'ssh://git@example.com:2222/team/app.git', place: 1, root: null };
  const view = await coordinator.dialogRequests.check(sent);
  assert.equal(view.root, wslHome('Ubuntu'));
  assert.equal(view.check.linux, '/home/me/ghq/example.com/team/app');
  assert.deepEqual(await coordinator.dialogRequests.start(sent), {});
  assert.deepEqual(calls.filter((call) => call[0] === 'runAt').map((call) => call.slice(2)), [
    ['mkdir', ['-p', '--', '/home/me/ghq']],
    ['git', ['config', '--global', '--add', 'ghq.root', '/home/me/ghq']],
  ]);
  // A distribution not chosen (here declined before) is chosen, so that its scan lists the
  // clone, rather than the clone going into config.repos.
  const added = calls.find((call) => call[0] === 'add');
  assert.equal(added[2], 'wsl:Ubuntu');
  assert.equal(added[3].owner.owner, 'team');
  assert.deepEqual([config.repoSources, config.ignoredRepoSources, config.repos], [['ghq', 'wsl:Ubuntu'], [], []]);
});

test('a URL clone that fails says so behind the dialog, without GitHub hints for another host', async () => {
  const error = Object.assign(new Error('clone failed'), { stderr: 'fatal: Authentication failed\n' });
  const messages = [];
  const { coordinator, cloning } = setup({
    ghqRootsAt: async () => chosen(path.join(root, 'src')),
    cloneRepo: async () => { throw error; },
    messageBox: async (options) => { messages.push(options); return { response: 0 }; },
  });
  await coordinator.openUrlDialog();
  assert.deepEqual(await coordinator.dialogRequests.start({ url: lab }), { failed: true });
  assert.equal(messages[0].message, 'Could not clone g/sub/p.');
  assert.equal(messages[0].detail, 'fatal: Authentication failed');
  assert.equal(cloning.size, 0);
});

test('the URL dialog\'s requests answer only while it is in front, and roots that cannot be read say so', async () => {
  const { coordinator, dialogs } = setup({ ghqRootsAt: async () => { throw new Error('git failed'); } });
  await coordinator.openUrlDialog();
  assert.deepEqual(await coordinator.dialogRequests.check({ url: lab }), { slug: 'g/sub/p', error: "Could not read ghq.root from git's settings." });
  assert.deepEqual(await coordinator.dialogRequests.start({ url: lab }), { error: "Could not read ghq.root from git's settings." });
  dialogs.close();
  const closed = { error: 'The dialog that asks where to clone is closed' };
  assert.deepEqual(await coordinator.dialogRequests.check({ url: lab }), closed);
  assert.deepEqual(await coordinator.dialogRequests.start({ url: lab }), closed);
});

// ---- What is marked as being cloned, and when the side bar is told ------------------------------

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const listing = ['add', 'cloned', 'refresh', 'push idle'];
const src = path.join(root, 'src');
const srcDest = path.join(src, 'github.com', 'octo', 'hello');
const failedClone = async () => { throw new Error('clone failed'); };

test('a clone from the menu marks the repository until it is listed or has failed', async () => {
  const cases = [
    ['ghq', { hasGhq: async () => true }, ['push cloning', 'push cloning', ...listing]],
    ['git under a chosen root', { ghqRootsAt: async () => chosen(src) }, ['push cloning', 'push cloning', ...listing]],
    ['a repository already there', { ghqRootsAt: async () => chosen(src), exists: () => true }, ['push cloning', ...listing]],
    ['another folder there', { ghqRootsAt: async () => chosen(src), exists: (p) => p === srcDest }, ['push cloning', 'push idle', 'message']],
    ['no root chosen', {}, ['push cloning', 'push idle', 'open']],
    ['roots that cannot be read', { ghqRootsAt: async () => { throw new Error('git failed'); } }, ['push cloning', 'log', 'message', 'push idle']],
    ['a failed clone', { hasGhq: async () => true, cloneRepo: failedClone }, ['push cloning', 'push cloning', 'push idle', 'log', 'message']],
  ];
  for (const [name, overrides, expected] of cases) {
    const { coordinator, calls, cloning } = setup(overrides);
    await coordinator.startClone(repo, { distro: null });
    await settle();
    assert.deepEqual(steps(calls), expected, name);
    assert.equal(cloning.size, 0, name);
  }
});

test('the root dialog answers once its clone has started, with the repository still marked', async () => {
  const clone = deferred();
  const { coordinator, calls } = setup({ platform: process.platform, cloneRepo: () => clone.promise });
  await coordinator.openCloneDialog(repo, null);
  calls.length = 0;
  assert.deepEqual(await coordinator.dialogRequests.start(ghqHome), {});
  assert.deepEqual(steps(calls), ['push cloning', 'mkdir', 'runAt', 'log', 'push cloning']);
  assert.equal(coordinator.isCloning(repo), true);
  clone.resolve(srcDest);
  await settle();
  assert.deepEqual(steps(calls).slice(5), listing);
  assert.equal(coordinator.isCloning(repo), false);
});

test('the URL dialog answers once its clone has ended, with the repository marked until its location is saved', async () => {
  const clone = deferred();
  const answers = [];
  let fail = true;
  const { coordinator, calls, cloning } = setup({
    hasGhq: async () => true,
    cloneRepo: () => clone.promise,
    saveConfig: () => { calls.push(['save']); if (fail) throw new Error('read-only'); },
    messageBox: () => { calls.push(['message']); const answer = deferred(); answers.push(answer); return answer.promise; },
  }, { config: { repoSources: [] } });
  await coordinator.openUrlDialog();
  calls.length = 0;
  let answered = null;
  const start = coordinator.dialogRequests.start({ url: lab }).then((answer) => { answered = answer; });
  await settle();
  assert.equal(answered, null);
  assert.deepEqual(steps(calls), ['push cloning', 'push cloning']);
  clone.resolve(path.join(ghqHome, 'gitlab.com', 'g', 'sub', 'p'));
  await start;
  assert.deepEqual(answered, {});
  assert.deepEqual(steps(calls).slice(2), ['save', 'message']);
  // A retry that fails too asks again, and the mark stays.
  answers[0].resolve({ response: 1 });
  await settle();
  assert.deepEqual(steps(calls).slice(4), ['save', 'message']);
  assert.equal(cloning.size, 1);
  fail = false;
  answers[1].resolve({ response: 1 });
  await settle();
  assert.deepEqual(steps(calls).slice(6), ['save', ...listing]);
  assert.equal(cloning.size, 0);
});

test('a clone that ends in either dialog without a repository is no longer marked when it answers', async () => {
  const unsaved = { runAt: async () => { throw new Error('git failed'); } };
  const taken = { ghqRootsAt: async () => chosen(src), exists: () => true, isFolder: () => true };
  const byUrl = async (overrides, sent = { url: lab }) => {
    const run = setup({ platform: process.platform, ...overrides });
    await run.coordinator.openUrlDialog();
    run.calls.length = 0;
    return { ...run, answer: await run.coordinator.dialogRequests.start(sent) };
  };
  const failed = await byUrl({ hasGhq: async () => true, cloneRepo: failedClone });
  assert.deepEqual(failed.answer, { failed: true });
  assert.deepEqual(steps(failed.calls), ['push cloning', 'push cloning', 'push idle', 'log', 'message']);
  const occupied = await byUrl({ ...taken, exists: (p) => path.basename(p) !== '.git' });
  assert.deepEqual(occupied.answer, { failed: true });
  assert.deepEqual(steps(occupied.calls), ['push cloning', 'push idle', 'message']);
  const there = await byUrl(taken);
  assert.deepEqual(there.answer, {});
  await settle();
  assert.deepEqual(steps(there.calls), ['push cloning', ...listing]);
  const url = await byUrl(unsaved, { url: lab, place: 0, root: ghqHome });
  const dialog = setup({ platform: process.platform, ...unsaved });
  await dialog.coordinator.openCloneDialog(repo, null);
  dialog.calls.length = 0;
  const answer = await dialog.coordinator.dialogRequests.start(ghqHome);
  for (const run of [url, { ...dialog, answer }]) {
    assert.deepEqual(run.answer, { error: 'Could not save ghq.root: git failed' });
    assert.deepEqual(steps(run.calls), ['push cloning', 'mkdir', 'push idle']);
  }
});

test('a repository being cloned starts no second clone from the menu or a dialog, and stays marked', async () => {
  const clone = deferred();
  let clones = 0;
  const { coordinator, calls, dialogs, cloning } = setup({
    platform: process.platform, hasGhq: async () => true, cloneRepo: () => { clones += 1; return clone.promise; },
  });
  await coordinator.startClone(repo, { distro: null });
  await settle();
  calls.length = 0;
  const busy = { error: 'This repository is being cloned' };
  await coordinator.startClone(repo, { distro: null });
  await coordinator.openCloneDialog(repo, null);
  assert.deepEqual(await coordinator.dialogRequests.start(ghqHome), busy);
  dialogs.close();
  await coordinator.openUrlDialog();
  // The same repository, by another spelling of its address.
  assert.deepEqual(await coordinator.dialogRequests.start({ url: 'git@github.com:Octo/Hello.git' }), busy);
  assert.deepEqual(steps(calls), ['open', 'open']);
  assert.deepEqual([...cloning], [repoKey(repo.url)]);
  clone.resolve(srcDest);
  await settle();
  assert.equal(clones, 1);
  assert.equal(cloning.size, 0);
});
