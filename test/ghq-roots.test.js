const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { REPOS_SCRIPT, SCAN_DEPTH, SETTINGS_SCRIPT, parseSettingsOutput, readGhqSettings, readWslGhqSettings, reposUnder, resolveGhqRoots, scanRoots, wslRoots } = require('../src/repos/ghq-roots');
const { ghqRepos } = require('../src/repos/repo-catalog');
const { makeRepo, tempDir } = require('./support');

const none = { envRoot: '', configRoots: [], urlRoots: [] };

test('resolveGhqRoots defaults to ~/ghq when nothing names a root', () => {
  assert.deepEqual(resolveGhqRoots({ ...none, home: '/home/me' }, 'linux'), { roots: ['/home/me/ghq'], primary: '/home/me/ghq', urlRoots: [], forUrl: '/home/me/ghq', configured: false });
  assert.equal(resolveGhqRoots({ ...none, home: 'C:\\Users\\me' }, 'win32').primary, 'C:\\Users\\me\\ghq');
});

test('resolveGhqRoots takes the last ghq.root as primary, as ghq does', () => {
  const roots = resolveGhqRoots({ ...none, configRoots: ['/src', '~/ghq', '/src/'], home: '/home/me' }, 'linux');
  assert.deepEqual(roots.roots, ['/src', '/home/me/ghq']);
  assert.equal(roots.primary, '/src');
  assert.deepEqual(resolveGhqRoots({ ...none, configRoots: ['/', 'D:\\'], home: '/home/me' }, 'linux').roots, ['/']);
  assert.deepEqual(resolveGhqRoots({ ...none, configRoots: ['D:\\'], home: 'C:\\Users\\me' }, 'win32').roots, ['D:\\']);
  assert.equal(roots.configured, true);
});

test('resolveGhqRoots lets GHQ_ROOT replace ghq.root, its first entry primary', () => {
  const roots = resolveGhqRoots({ envRoot: 'D:\\code;C:\\repos', configRoots: ['C:\\other'], urlRoots: [], home: 'C:\\Users\\me' }, 'win32');
  assert.deepEqual(roots.roots, ['D:\\code', 'C:\\repos']);
  assert.equal(roots.configured, true);
  assert.deepEqual(resolveGhqRoots({ ...none, envRoot: '/a:/b', home: '/home/me' }, 'darwin').roots, ['/a', '/b']);
});

test('resolveGhqRoots normalizes git paths on Windows and drops relative ones', () => {
  const roots = resolveGhqRoots({ ...none, configRoots: ['C:/Repos', 'relative/root', 'c:\\repos'], home: 'C:\\Users\\me' }, 'win32');
  assert.deepEqual(roots.roots, ['c:\\repos']);
  const relativeOnly = resolveGhqRoots({ ...none, configRoots: ['relative'], home: '/home/me' }, 'linux');
  assert.deepEqual(relativeOnly, { roots: ['/home/me/ghq'], primary: '/home/me/ghq', urlRoots: [], forUrl: '/home/me/ghq', configured: false });
});

test('resolveGhqRoots lists the per-URL roots that are not roots already', () => {
  const roots = resolveGhqRoots({ ...none, configRoots: ['/src'], urlRoots: ['/work', '/src', '~/oss'], home: '/home/me' }, 'linux');
  assert.deepEqual(roots.urlRoots, ['/work', '/home/me/oss']);
});

test('resolveGhqRoots clones into the root git picks for the address, unless GHQ_ROOT is set', () => {
  const home = '/home/me';
  const matched = resolveGhqRoots({ ...none, configRoots: ['/src'], urlRoots: ['/work'], urlMatch: '/work', home }, 'linux');
  assert.equal(matched.forUrl, '/work');
  assert.equal(matched.primary, '/src');
  // Only a per-URL root for this address: chosen, so nothing is asked.
  const urlOnly = resolveGhqRoots({ ...none, urlRoots: ['/work'], urlMatch: '/work', home }, 'linux');
  assert.deepEqual([urlOnly.forUrl, urlOnly.primary, urlOnly.configured], ['/work', '/home/me/ghq', true]);
  const env = resolveGhqRoots({ ...none, envRoot: '/env', urlMatch: '/work', home }, 'linux');
  assert.equal(env.forUrl, '/env');
});

test('readGhqSettings reads git from the home folder and takes exit code 1 as unset', async () => {
  const calls = [];
  const run = async (command, args, timeout, options) => {
    calls.push({ command, args, cwd: options.cwd });
    if (args.includes('--get-all')) return 'C:/src\nC:/Users/me/ghq\n';
    if (args.includes('--get-urlmatch')) return 'C:/Users/me/ghq\n';
    throw Object.assign(new Error('unset'), { code: 1 });
  };
  const settings = await readGhqSettings({ url: 'https://github.com/o/r', run, env: { GHQ_ROOT: '' }, home: 'C:\\Users\\me' });
  assert.deepEqual(settings, { envRoot: '', configRoots: ['C:/src', 'C:/Users/me/ghq'], urlRoots: [], urlMatch: 'C:/Users/me/ghq', home: 'C:\\Users\\me' });
  assert.deepEqual(calls.find((call) => call.args.includes('--get-urlmatch')).args.slice(-2), ['ghq.root', 'https://github.com/o/r']);
  calls.length = 0;
  assert.equal((await readGhqSettings({ run, env: {}, home: 'C:\\Users\\me' })).urlMatch, '');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.command === 'git' && call.cwd === 'C:\\Users\\me' && call.args.includes('--path')));
});

test('readGhqSettings reads the per-URL roots and rejects when git fails otherwise', async () => {
  const run = async (command, args) => (args.includes('--get-regexp') ? 'ghq.https://github.com/acme.root /work\n' : '');
  assert.deepEqual((await readGhqSettings({ run, env: { GHQ_ROOT: '/env' }, home: '/home/me' })).urlRoots, ['/work']);
  assert.equal((await readGhqSettings({ run, env: { GHQ_ROOT: '/env' }, home: '/home/me' })).envRoot, '/env');
  const missing = async () => {
    throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
  };
  await assert.rejects(readGhqSettings({ run: missing, env: {}, home: '/home/me' }), /ENOENT/);
});

test('parseSettingsOutput ignores what start-up files print', () => {
  const out = 'Welcome!\nhome /home/me\nenv \nroot /src\nroot ~/ghq\nurl ghq.https://gitlab.example.com.root /gl\nmatch /gl\n';
  assert.deepEqual(parseSettingsOutput(out), { home: '/home/me', envRoot: '', configRoots: ['/src', '~/ghq'], urlRoots: ['/gl'], urlMatch: '/gl' });
});

test('readWslGhqSettings runs the script with the shell environment in the distribution', async () => {
  let seen;
  const distroOf = (name) => ({
    exec: async (command, args, options) => {
      seen = { name, command, args, options };
      return 'home /home/me\nenv /env/ghq\n';
    },
  });
  const settings = await readWslGhqSettings('Ubuntu', { url: 'https://github.com/o/r', distroOf });
  assert.equal(seen.name, 'Ubuntu');
  assert.equal(seen.command, 'sh');
  // The address goes in as $1, never into the script's text.
  assert.deepEqual(seen.args.slice(2), ['sh', 'https://github.com/o/r']);
  assert.equal(seen.options.shellEnv, true);
  assert.equal(settings.envRoot, '/env/ghq');
  const roots = wslRoots('Ubuntu', resolveGhqRoots(settings, 'linux'));
  assert.equal(roots.primary, '\\\\wsl.localhost\\Ubuntu\\env\\ghq');
  assert.equal(roots.forUrl, roots.primary);
  const homeless = (name) => ({ exec: async () => `oops ${name}\n` });
  await assert.rejects(readWslGhqSettings('Ubuntu', { distroOf: homeless }), /no home folder/);
});

test('scanRoots finds repositories of any VCS in ghq layout and below subgroups', async (t) => {
  const root = tempDir(t);
  const owner = path.join(root, 'github.com', 'acme');
  fs.mkdirSync(owner, { recursive: true });
  const repo = makeRepo(owner, 'app');
  const group = path.join(root, 'gitlab.example.com', 'group', 'subgroup');
  fs.mkdirSync(path.join(group, 'tool', '.hg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'example.org', 'fossil', 'site'), { recursive: true });
  fs.writeFileSync(path.join(root, 'example.org', 'fossil', 'site', '.fslckout'), '');
  // Nested inside a repository: not looked at, as ghq stops there.
  fs.mkdirSync(path.join(repo, 'vendor', 'lib', '.git'), { recursive: true });
  // A linked worktree's .git is a file: not a repository of its own.
  fs.mkdirSync(path.join(owner, 'app-feat'));
  fs.writeFileSync(path.join(owner, 'app-feat', '.git'), 'gitdir: elsewhere\n');
  // A file named .git/ would need: a .svn file is not a checkout.
  fs.mkdirSync(path.join(owner, 'notes'));
  fs.writeFileSync(path.join(owner, 'notes', '.svn'), '');
  const found = await scanRoots([root, path.join(root, 'missing')]);
  assert.deepEqual(found, [
    { path: repo, git: true },
    { path: path.join(root, 'example.org', 'fossil', 'site'), git: false },
    { path: path.join(group, 'tool'), git: false },
  ].sort((a, b) => a.path.localeCompare(b.path, 'en', { sensitivity: 'base' })));
});

test('scanRoots stops at the depth limit and lists a repository under two roots once', async (t) => {
  const root = tempDir(t);
  const deep = path.join(root, ...Array.from({ length: SCAN_DEPTH }, (_, i) => `d${i}`));
  fs.mkdirSync(path.join(deep, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'd0', 'too', 'deep', 'for', 'the', 'scan', 'repo', '.git'), { recursive: true });
  const found = await scanRoots([root, root + path.sep]);
  assert.deepEqual(found.map((repo) => repo.path), [deep]);
  assert.deepEqual(await scanRoots([root], { depth: SCAN_DEPTH - 1 }), []);
});

test('scanRoots does not count the root itself as a repository', async (t) => {
  const root = makeRepo(tempDir(t), 'root');
  fs.mkdirSync(path.join(root, 'github.com', 'acme', 'app', '.git'), { recursive: true });
  assert.deepEqual((await scanRoots([root])).map((repo) => repo.path), [path.join(root, 'github.com', 'acme', 'app')]);
});

test('ghqRepos keeps ghq list where ghq is installed', async () => {
  const list = async () => `${path.resolve('/src/github.com/acme/app')}\n`;
  const found = await ghqRepos({ list, settings: assert.fail, scan: assert.fail });
  assert.deepEqual(found, { ghq: true, repos: [{ path: path.resolve('/src/github.com/acme/app') }] });
});

test('ghqRepos scans the roots ghq would use when ghq is not installed', async () => {
  const list = async () => {
    throw Object.assign(new Error('spawn ghq ENOENT'), { code: 'ENOENT' });
  };
  let scanned;
  const settings = async () => ({ envRoot: '', configRoots: ['/old', '/new'], urlRoots: ['/work'], home: '/home/me' });
  const scan = async (roots) => {
    scanned = roots;
    return [{ path: '/new/github.com/acme/app', git: true }];
  };
  const found = await ghqRepos({ list, settings, scan, platform: 'linux' });
  assert.deepEqual(scanned, ['/new', '/old', '/work']);
  assert.deepEqual(found, { ghq: false, repos: [{ path: '/new/github.com/acme/app', git: true }] });
  const failing = async () => {
    throw Object.assign(new Error('ghq broke'), { code: 2 });
  };
  await assert.rejects(ghqRepos({ list: failing, settings: assert.fail, scan: assert.fail }), /ghq broke/);
});

test('SETTINGS_SCRIPT reads the settings with sh and git alone', { skip: process.platform === 'win32' && 'sh is not on PATH on Windows' }, (t) => {
  const home = tempDir(t);
  const global = path.join(home, 'gitconfig');
  fs.writeFileSync(global, '[ghq]\n\troot = ~/old\n\troot = /srv/ghq\n[ghq "https://gitlab.example.com/"]\n\troot = /srv/gl\n');
  const out = execFileSync('sh', ['-c', SETTINGS_SCRIPT, 'sh', 'https://gitlab.example.com/g/r'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' },
  });
  assert.deepEqual(parseSettingsOutput(out), { home, envRoot: '', configRoots: [path.posix.join(home, 'old'), '/srv/ghq'], urlRoots: ['/srv/gl'], urlMatch: '/srv/gl' });
});

test('REPOS_SCRIPT is one line, as wsl.exe passes it', () => {
  assert.doesNotMatch(REPOS_SCRIPT, /[\r\n]/);
});

test('REPOS_SCRIPT scans ghq\'s roots with sh, find and git as scanRoots does', { skip: process.platform === 'win32' && 'sh is not on PATH on Windows' }, (t) => {
  const home = tempDir(t);
  const root = path.join(home, 'src');
  const owner = path.join(root, 'github.com', 'acme');
  const deep = path.join(root, ...Array.from({ length: SCAN_DEPTH }, (_, i) => `d${i}`));
  const urlRepo = path.join(home, 'work', 'x', 'y', 'z');
  const subgroup = path.join(root, 'gitlab.com', 'g', 'sub', 'tool');
  for (const folder of [
    path.join(owner, 'app', '.git'),
    // Inside a repository: not looked at.
    path.join(owner, 'app', 'vendor', 'lib', '.git'),
    path.join(owner, 'svn', '.svn'),
    path.join(subgroup, '.git'),
    path.join(owner, 'notes'),
    path.join(owner, 'app-feat'),
    path.join(owner, 'fossil'),
    path.join(deep, '.git'),
    // Below the depth limit.
    path.join(root, 'd0', 'a', 'b', 'c', 'd', 'e', 'deep', '.git'),
    path.join(urlRepo, '.git'),
  ]) fs.mkdirSync(folder, { recursive: true });
  // A .svn file is no checkout; a .git file is a linked worktree; .fslckout is a file.
  fs.writeFileSync(path.join(owner, 'notes', '.svn'), '');
  fs.writeFileSync(path.join(owner, 'app-feat', '.git'), 'gitdir: elsewhere\n');
  fs.writeFileSync(path.join(owner, 'fossil', '.fslckout'), '');
  const global = path.join(home, 'gitconfig');
  fs.writeFileSync(global, '[ghq]\n\troot = ~/src/\n[ghq "https://gitlab.example.com/"]\n\troot = ~/work\n');
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' };
  const scan = (extra = {}) => execFileSync('sh', ['-c', REPOS_SCRIPT], { encoding: 'utf8', env: { ...env, ...extra } }).split('\n').filter(Boolean).sort();
  const found = scan();
  if (found.includes('ghq')) return t.skip('ghq is installed here');
  assert.deepEqual(found, [`- ${path.join(owner, 'fossil')}`, `- ${path.join(owner, 'svn')}`, `g ${path.join(owner, 'app')}`, `g ${deep}`, `g ${subgroup}`, `g ${urlRepo}`].sort());
  // GHQ_ROOT replaces ghq.root; the per-URL roots stay.
  assert.deepEqual(scan({ GHQ_ROOT: `${path.join(root, 'gitlab.com')}:${path.join(home, 'missing')}` }), [`g ${subgroup}`, `g ${urlRepo}`].sort());
  // Without either, ~/ghq.
  fs.writeFileSync(global, '');
  fs.mkdirSync(path.join(home, 'ghq', 'github.com', 'me', 'dots', '.git'), { recursive: true });
  assert.deepEqual(scan(), [`g ${path.join(home, 'ghq', 'github.com', 'me', 'dots')}`]);
});

test('reposUnder counts each repository under its deepest root', () => {
  assert.deepEqual(reposUnder(['C:\\repos', 'C:\\repos\\work', 'D:\\ghq'], ['c:\\Repos\\github.com\\a\\b', 'C:\\repos\\work\\x\\y\\z', 'E:\\other', 'C:\\repos'], 'win32'), [1, 1, 0]);
  assert.deepEqual(reposUnder(['/home/me/ghq/'], ['/home/me/ghq/github.com/a/b', '/home/me/ghqx/a'], 'linux'), [1]);
});
