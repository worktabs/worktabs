// Which tabs an excluded path keeps out, however the path is spelled.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');
const { expandGrants, exclusionTargets } = require('../src/mcp/access');
const { createExcludedFolders, folderKey, realFolder } = require('../src/mcp/excluded-folders');
const { repositoryOf, repoRoot } = require('../src/repos/worktrees');
const { wslDistro } = require('../src/wsl/wsl');

/** A tab as main.js fills it in once Git answered. */
async function tabAt(folder) {
  const [{ repo, outside }, root] = await Promise.all([repositoryOf(folder), repoRoot(folder)]);
  return { id: folder, folder, repo, root, outsideGit: outside };
}

/** The folders a client sees of the open `tabs` with these exclusions. */
async function shown(exclude, tabs, excluded = createExcludedFolders()) {
  const open = new Map(tabs.map(tab => [tab.id, tab]));
  await excluded.settle(exclude, tabs, 30000);
  return expandGrants({ clients: [{ access: { preset: 'view', exclude } }] }, open, excluded).clients[0].workspaces.map(scope => scope.folder);
}

const worktree = (repo, folder, branch) => {
  git(repo, 'worktree', 'add', '-q', '-b', branch, folder);
  return folder;
};
const link = (target, at) => {
  fs.symlinkSync(target, at, 'junction');
  return at;
};
const wsl = (distro, folder) => `\\\\wsl.localhost\\${distro}${folder.replaceAll('/', '\\')}`;

test('an excluded repository keeps its worktrees out, however its path is spelled', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const repo = makeRepo(home, 'app');
  const alias = link(home, path.join(dir, 'alias'));
  const linked = worktree(repo, path.join(home, 'app-fix'), 'fix');
  const other = makeRepo(home, 'other');
  const tabs = await Promise.all([linked, path.join(alias, 'app-fix'), repo, other].map(tabAt));
  const spellings = [repo, repo + path.sep, path.join(alias, 'app')];
  if (process.platform === 'win32') {
    const drive = repo[0] === repo[0].toLowerCase() ? repo[0].toUpperCase() : repo[0].toLowerCase();
    spellings.push(drive + repo.slice(1), repo.toUpperCase(), repo.replaceAll('\\', '/'),
      repo + '.', repo + '. .', repo + '.\\', home + '.\\app', path.join(alias, 'app') + '.');
  }
  for (const spelling of spellings) assert.deepEqual(await shown([spelling], tabs), [other], spelling);
});

test('an excluded repository keeps its worktrees out when its Git folder lies elsewhere', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  const separate = makeRepo(dir, 'separate');
  git(separate, 'init', '-q', '--separate-git-dir', path.join(dir, 'gitdir'));
  const bare = path.join(dir, 'bare');
  git(dir, 'clone', '-q', '--bare', separate, path.join(bare, '.bare'));
  fs.writeFileSync(path.join(bare, '.git'), 'gitdir: ./.bare\n');
  const outer = makeRepo(dir, 'outer');
  git(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', separate.replaceAll('\\', '/'), 'part');
  const part = path.join(outer, 'part');
  for (const repo of [separate, bare, part]) {
    const linked = worktree(repo, path.join(dir, path.basename(repo) + '-fix'), 'fix-' + path.basename(repo));
    assert.deepEqual(await shown([repo], [await tabAt(linked), await tabAt(outer)]), [outer], repo);
  }
});

test('an excluded worktree or subfolder leaves the rest of its repository visible', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  const repo = makeRepo(dir);
  const linked = worktree(repo, path.join(dir, 'repo-fix'), 'fix');
  const inside = path.join(repo, 'inside');
  fs.mkdirSync(inside);
  const tabs = await Promise.all([repo, linked, inside].map(tabAt));
  assert.deepEqual(await shown([linked], tabs), [repo, inside].sort());
  assert.deepEqual(await shown([inside], tabs), [repo, linked].sort());
  // The worktree is the same one through a link.
  const alias = await tabAt(path.join(link(dir, path.join(dir, 'alias')), 'repo-fix'));
  assert.deepEqual(await shown([linked], [alias, tabs[0]]), [repo]);
});

test('an excluded folder outside Git stays out when it is opened through a link', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  const [notes, plain] = ['notes', 'plain'].map(name => path.join(dir, name));
  for (const folder of [notes, plain]) fs.mkdirSync(folder);
  const alias = link(notes, path.join(dir, 'alias'));
  const tabs = [alias, notes, plain].map(folder => ({ id: folder, folder, repo: null, root: null, outsideGit: true }));
  assert.deepEqual(await shown([notes], tabs), [plain]);
  assert.deepEqual(await shown([alias], tabs), [plain]);
  // Nor is it shown before it is looked up, or when Git failed to say that it is outside Git.
  const excluded = createExcludedFolders();
  await excluded.settle([notes], []);
  assert.equal(excluded.excludes('c', [notes], tabs)(tabs[2]), true);
  await excluded.settle([notes], tabs);
  const failed = { ...tabs[2], outsideGit: false };
  assert.deepEqual([tabs[2], failed].map(excluded.excludes('c', [notes], tabs)), [false, true]);
});

test('a link that is gone, or not there yet, still names the excluded repository', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  const repo = makeRepo(dir);
  git(repo, 'init', '-q', '--separate-git-dir', path.join(dir, 'gitdir'));
  const tabs = [await tabAt(worktree(repo, path.join(dir, 'repo-fix'), 'fix'))];
  const alias = path.join(dir, 'alias');
  let time = 0;
  const excluded = createExcludedFolders({ now: () => time });
  // Nothing is there, so nothing else can be meant.
  assert.deepEqual(await shown([alias], tabs, excluded), [tabs[0].folder]);
  link(repo, alias);
  time += 60 * 1000;
  assert.deepEqual(await shown([alias], tabs, excluded), []);
  fs.unlinkSync(alias);
  time += 60 * 1000;
  assert.deepEqual(await shown([alias], tabs, excluded), []);
});

test('tabs stay out while an excluded path cannot be looked up, and come back once it can', async () => {
  const [secret, api] = ['secret', 'api'].map(name => path.resolve('work', name));
  const tabs = [{ id: 'a', folder: api, repo: api, root: api }];
  for (const broken of ['real', 'repository']) {
    let fails = true;
    let time = 0;
    let calls = 0;
    const lookup = value => async folder => {
      if (folder === secret) calls++;
      if (fails) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return value;
    };
    const excluded = createExcludedFolders({ real: async folder => folder, repository: async () => null, [broken]: lookup(broken === 'real' ? secret : null), now: () => time });
    assert.deepEqual(await shown([secret], tabs, excluded), [], broken);
    fails = false;
    assert.deepEqual(await shown([secret], tabs, excluded), [], 'not asked again at once');
    time += 10 * 1000;
    assert.deepEqual(await shown([secret], tabs, excluded), [api]);
    // Known once, a later failure changes nothing.
    fails = true;
    time += 60 * 1000;
    assert.deepEqual(await shown([secret], tabs, excluded), [api]);
    // A link can change while the app runs, and a repository can turn up.
    assert.equal(calls, 3);
  }
});

test('a new exclusion that is not looked up yet hides every tab, but leaves work in progress for a while', async () => {
  const [secret, api, late] = ['secret', 'api', 'late'].map(name => path.resolve('work', name));
  const tab = folder => ({ id: folder, folder, repo: folder, root: folder });
  const [alias, stuck] = ['alias', 'stuck'].map(name => path.resolve('work', name));
  let time = 0;
  let answer;
  const real = folder => folder === stuck ? new Promise(() => {}) : new Promise(resolve => { answer = () => resolve(secret); });
  const excluded = createExcludedFolders({ real, repository: async () => null, now: () => time });
  const seen = (client, exclude, tabs, inProgress = true) =>
    tabs.filter(item => !excluded.excludes(client, exclude, tabs, inProgress)(item)).map(item => item.folder);
  const open = [secret, api].map(tab);
  assert.deepEqual(seen('a', [], open, false), [secret, api]);
  assert.deepEqual(seen('a', [alias], open, false), []);
  // Not what it never saw: a tab opened since, or all of them for another client.
  assert.deepEqual(seen('a', [alias], [...open, tab(late)]), [secret, api]);
  assert.deepEqual(seen('b', [alias], open), []);
  const access = { preset: 'view', exclude: [alias] };
  assert.deepEqual(expandGrants({ clients: [{ id: 'a', access }, { id: 'b', access }] }, new Map(open.map(item => [item.id, item])), excluded, true)
    .clients.map(client => client.workspaces.length), [2, 0]);
  answer();
  await excluded.settle([alias], open);
  assert.deepEqual(seen('a', [alias], open), [api]);
  assert.deepEqual(seen('b', [alias], open), [api]);
  // What was out stays out, and a path that names the tab as it is needs no lookup.
  assert.deepEqual(seen('a', [stuck], open), [api]);
  assert.deepEqual(seen('a', [stuck, api], open), []);
  assert.deepEqual(seen('b', [stuck], open), [api]);
  // Nor does a wait for it last.
  await excluded.settle([stuck], open, 10);
  time += 30 * 1000;
  assert.deepEqual(seen('b', [stuck], open), []);
});

test('a lookup that fails again and again does not extend how long work goes on', async () => {
  const [secret, api] = ['secret', 'api'].map(name => path.resolve('work', name));
  const tabs = [{ id: 'a', folder: api, repo: api, root: api }];
  let time = 0;
  let calls = 0;
  const excluded = createExcludedFolders({ now: () => time, real: async () => {
    calls++;
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  } });
  assert.deepEqual(await shown([], tabs, excluded), [api]);
  const goesOn = async () => {
    await excluded.settle([secret], tabs);
    return !excluded.excludes(undefined, [secret], tabs, true)(tabs[0]);
  };
  for (time of [0, 10_000, 20_000, 29_999]) assert.equal(await goesOn(), true, String(time));
  time = 30_000;
  assert.equal(await goesOn(), false);
  assert.equal(calls, 4);
});

test('a lookup that does not end is waited for once', async () => {
  let time = 0;
  const excluded = createExcludedFolders({ now: () => time, real: () => new Promise(() => {}) });
  const wait = async () => {
    const waited = excluded.settle(['/stuck'], [], 30).then(() => 'ended');
    return Promise.race([waited, new Promise(resolve => setImmediate(resolve, 'waits'))]);
  };
  assert.equal(await wait(), 'waits');
  time = 30;
  assert.equal(await wait(), 'ended');
});

test('Git is asked again where it found no repository, and where a link leads elsewhere', async () => {
  const [alias, first, second, api] = ['alias', 'first', 'second', 'api'].map(name => path.resolve('work', name));
  const tabs = [first, second, api].map(folder => ({ id: folder, folder: folder + '-fix', repo: folder + '.git', root: folder + '-fix' }));
  let time = 0;
  let target = first;
  let repo = null;
  let calls = 0;
  const excluded = createExcludedFolders({ now: () => time, real: async () => target, repository: async () => {
    calls++;
    return repo;
  } });
  const seen = async () => (await shown([alias], tabs, excluded)).map(folder => path.basename(folder));
  assert.deepEqual(await seen(), ['api-fix', 'first-fix', 'second-fix']);
  repo = first + '.git';
  time += 60 * 1000;
  assert.deepEqual(await seen(), ['api-fix', 'second-fix']);
  time += 60 * 1000;
  await seen();
  assert.equal(calls, 2);
  [target, repo] = [second, second + '.git'];
  time += 60 * 1000;
  assert.deepEqual(await seen(), ['api-fix']);
});

test('a drive that refuses, or a Git that does not run, is not an answer', async t => {
  const [secret, api] = ['secret', 'api'].map(name => path.join(fs.realpathSync.native(tempDir(t)), name));
  for (const folder of [secret, api]) fs.mkdirSync(folder);
  const tabs = [{ id: 'a', folder: api, repo: api, root: api }];
  assert.deepEqual(await shown([secret], tabs), [api]);
  const refused = t.mock.method(fs.promises, 'realpath', async () => { throw Object.assign(new Error('refused'), { code: 'EPERM' }); });
  assert.deepEqual(await shown([secret], tabs), []);
  refused.mock.restore();
  const { PATH } = process.env;
  process.env.PATH = '';
  try {
    assert.deepEqual(await shown([secret], tabs), []);
  } finally {
    process.env.PATH = PATH;
  }
});

test('a path in WSL is looked up only while Git has answered in its distribution', async () => {
  const asked = [];
  const real = async folder => {
    asked.push(folder);
    return folder.endsWith('alias') ? wsl('Ubuntu', '/data/app') : folder;
  };
  const excluded = createExcludedFolders({ real, repository: async () => null });
  const alias = wsl('Ubuntu', '/home/me/alias');
  const local = { id: 'l', folder: path.resolve('api'), repo: path.resolve('api') };
  const waiting = { id: 'w', folder: wsl('Ubuntu', '/data/app-fix'), repo: null, outsideGit: false };
  const debian = { id: 'd', folder: wsl('Debian', '/data/app-fix'), repo: wsl('Debian', '/data/app') };
  const seen = (tabs) => {
    const out = excluded.excludes('c', [alias], tabs);
    return tabs.filter(tab => !out(tab)).map(tab => tab.id);
  };
  assert.deepEqual(seen([local, waiting, debian]), ['l', 'd']);
  // A destination of a closed tab, whose distribution may be stopped.
  assert.equal(excluded.excludes('c', [alias], [local])({ folder: waiting.folder, repo: wsl('Ubuntu', '/data/app') }), true);
  assert.deepEqual(asked, []);
  // The name of a distribution has no letter case.
  assert.equal(excluded.excludes('c', [wsl('ubuntu', '/home/me/alias')], [local])({ folder: waiting.folder, repo: wsl('Ubuntu', '/data/app') }), true);
  const open = [local, debian, { ...waiting, repo: wsl('ubuntu', '/data/app') },
    { id: 'o', folder: wsl('Ubuntu', '/data/App'), repo: wsl('Ubuntu', '/data/App') }];
  assert.deepEqual(seen(open), ['l', 'd']);
  await excluded.settle([alias], open);
  // Folders in Linux whose names differ in case alone are two folders.
  assert.deepEqual(seen(open), ['l', 'd', 'o']);
  assert.deepEqual(asked, [alias]);
});

test('a path missing in WSL is looked up again only while the distribution runs anyway', async () => {
  let time = 0;
  let found = null;
  let calls = 0;
  const real = async () => {
    calls++;
    return found;
  };
  const excluded = createExcludedFolders({ real, repository: async folder => folder, now: () => time });
  const alias = wsl('Ubuntu', '/home/me/alias');
  const tab = { folder: wsl('Ubuntu', '/data/app'), repo: wsl('Ubuntu', '/data/app'), server: 'sleeping' };
  // Not through expandGrants: only Windows takes a WSL path as absolute.
  const out = async () => {
    await excluded.settle([alias], [tab]);
    return excluded.excludes('c', [alias], [tab])(tab);
  };
  assert.equal(await out(), false);
  found = tab.folder;
  time += 60 * 1000;
  assert.equal(await out(), false);
  assert.equal(calls, 1);
  tab.server = 'running';
  assert.equal(await out(), true);
  time += 60 * 60 * 1000;
  assert.equal(await out(), true);
  assert.equal(calls, 2);
});

test('names on macOS are compared without case and with either spelling of an accent', () => {
  assert.equal(folderKey('/Users/me/Caf\u00e9', 'darwin'), folderKey('/users/me/cafe\u0301', 'darwin'));
  assert.notEqual(folderKey(wsl('Ubuntu', '/A'), 'darwin'), folderKey(wsl('Ubuntu', '/a'), 'darwin'));
});

test('Settings lists a repository once, with every spelling of its path', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const repo = makeRepo(home, 'app');
  const alias = path.join(link(home, path.join(dir, 'alias')), 'app');
  const tab = await tabAt(worktree(repo, path.join(home, 'app-fix'), 'fix'));
  const targets = await exclusionTargets([{ path: alias, git: true }], new Map([['a', tab]]), [alias, repo], createExcludedFolders());
  assert.deepEqual(targets, [{ path: alias, name: 'app', kind: 'repository', open: 1, paths: [alias, repo] }]);
  const listed = async (known, exclude) => (await exclusionTargets(known, new Map([['a', tab]]), exclude, createExcludedFolders()))
    .map(({ kind, open, paths }) => [kind, open, paths]);
  assert.deepEqual(await listed([{ path: alias, git: true }], []), [['repository', 1, [alias, repo]]]);
  assert.deepEqual(await listed([], [alias]), [['repository', 1, [repo, alias]]]);
  // Its Git folder is the repository Git names for a tab.
  git(repo, 'init', '-q', '--separate-git-dir', path.join(dir, 'gitdir'));
  const moved = await tabAt(tab.folder);
  const [item, ...rest] = await exclusionTargets([{ path: repo, git: true }], new Map([['a', moved]]), [repo], createExcludedFolders());
  assert.deepEqual([item.path, item.open, item.paths, rest], [repo, 1, [repo, path.join(dir, 'gitdir')], []]);
});

test('a path in WSL is resolved by its distribution', async t => {
  const dir = fs.realpathSync.native(tempDir(t));
  fs.mkdirSync(path.join(dir, 'data'));
  const inside = process.platform === 'win32' ? '/home/me' : dir;
  if (process.platform !== 'win32') fs.symlinkSync(path.join(dir, 'data'), path.join(dir, 'alias'));
  t.mock.method(wslDistro('Nowhere'), 'exec', async (command, args) => process.platform === 'win32'
    ? args.at(-1).endsWith('alias') ? inside + '/data\n' : ''
    : execFileSync(command, args, { encoding: 'utf8' }));
  assert.equal(await realFolder(wsl('Nowhere', inside + '/alias')), wsl('Nowhere', inside + '/data'));
  assert.equal(await realFolder(wsl('Nowhere', inside + '/none')), null);
});
