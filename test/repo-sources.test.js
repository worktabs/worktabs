const assert = require('node:assert/strict');
const test = require('node:test');
const { applyLocationChanges, applySourceChoices, checkedLocationChanges, checkedSourceChoices, chooseSource, migrateRepoSources, migrateWslSource, newDistros, saveSourceChoice, sourcesView } = require('../src/repos/repo-sources');

const repo = (...sources) => ({ path: 'x', name: 'x', owner: 'o', git: true, sources });

test('migrateWslSource names the distributions the last list had repositories from', () => {
  const cached = [repo('wsl:Ubuntu-24.04'), repo('ghq'), repo('config'), repo('wsl:ubuntu-24.04', 'wsl:Debian'), repo('ssh:box')];
  assert.deepEqual(migrateWslSource(['ghq', 'wsl', 'ssh:box'], cached), ['ghq', 'ssh:box', 'wsl:Ubuntu-24.04', 'wsl:Debian']);
  // Named already: not twice. "WSL" in any case is the old "every distribution".
  assert.deepEqual(migrateWslSource(['WSL', 'wsl:debian'], cached), ['wsl:debian', 'wsl:Ubuntu-24.04']);
});

test('migrateWslSource leaves sources without "wsl" alone, and names nothing without repos.json', () => {
  assert.equal(migrateWslSource(['ghq'], [repo('wsl:Ubuntu')]), null);
  assert.equal(migrateWslSource(['ghq', 'wsl:Ubuntu'], [repo('wsl:Debian')]), null);
  assert.deepEqual(migrateWslSource(['ghq', 'wsl'], null), ['ghq']);
  // Run again on its own answer: nothing left to do.
  assert.equal(migrateWslSource(migrateWslSource(['ghq', 'wsl'], [repo('wsl:Ubuntu')]), [repo('wsl:Ubuntu')]), null);
});

test('newDistros leaves out the distributions read or declined, in any case', () => {
  assert.deepEqual(newDistros(['Ubuntu-24.04', 'Debian', 'Alpine'], ['ghq', 'wsl:ubuntu-24.04'], ['WSL:Alpine']), ['Debian']);
  assert.deepEqual(newDistros([], ['ghq'], []), []);
});

test('chooseSource moves a distribution between read and declined', () => {
  const config = { repoSources: ['ghq'], ignoredRepoSources: ['wsl:Debian'] };
  assert.deepEqual(chooseSource(config, 'wsl:Ubuntu', true), { repoSources: ['ghq', 'wsl:Ubuntu'], ignoredRepoSources: ['wsl:Debian'] });
  assert.deepEqual(chooseSource(config, 'wsl:debian', true), { repoSources: ['ghq', 'wsl:debian'], ignoredRepoSources: [] });
  assert.deepEqual(chooseSource({ repoSources: ['ghq', 'wsl:Ubuntu'], ignoredRepoSources: [] }, 'wsl:Ubuntu', false), { repoSources: ['ghq'], ignoredRepoSources: ['wsl:Ubuntu'] });
  // Already read: kept where it is.
  assert.deepEqual(chooseSource({ repoSources: ['wsl:Ubuntu', 'ghq'], ignoredRepoSources: [] }, 'wsl:UBUNTU', true).repoSources, ['wsl:Ubuntu', 'ghq']);
});

test('migrateRepoSources saves the migrated sources once, on Windows only', () => {
  const saves = [];
  const saveConfig = (config, keys) => saves.push([config.repoSources, keys]);
  const config = { repoSources: ['ghq', 'wsl'] };
  migrateRepoSources({ config, saveConfig, cached: [repo('wsl:Ubuntu')], platform: 'darwin' });
  assert.deepEqual([config.repoSources, saves], [['ghq', 'wsl'], []]);
  migrateRepoSources({ config, saveConfig, cached: [repo('wsl:Ubuntu')], platform: 'win32' });
  migrateRepoSources({ config, saveConfig, cached: [repo('wsl:Ubuntu')], platform: 'win32' });
  assert.deepEqual(config.repoSources, ['ghq', 'wsl:Ubuntu']);
  assert.deepEqual(saves, [[['ghq', 'wsl:Ubuntu'], ['repoSources']]]);
});

test('migrateRepoSources applies for this run when the settings cannot be written', () => {
  const logs = [];
  const config = { repoSources: ['wsl'] };
  migrateRepoSources({ config, saveConfig: () => { throw new Error('read-only'); }, cached: [repo('wsl:Debian')], platform: 'win32', log: (line) => logs.push(line) });
  assert.deepEqual(config.repoSources, ['wsl:Debian']);
  assert.deepEqual(logs, ['repoSources: read-only']);
});

test('saveSourceChoice writes only the two keys, and changes nothing when the write fails', () => {
  const saved = [];
  const config = { repoSources: ['ghq'], ignoredRepoSources: [], repos: ['x'] };
  saveSourceChoice({ config, saveConfig: (next, keys) => saved.push([next.repoSources, next.ignoredRepoSources, keys]) }, 'wsl:Debian', false);
  assert.deepEqual(saved, [[['ghq'], ['wsl:Debian'], ['repoSources', 'ignoredRepoSources']]]);
  assert.deepEqual(config, { repoSources: ['ghq'], ignoredRepoSources: ['wsl:Debian'], repos: ['x'] });
  assert.throws(() => saveSourceChoice({ config, saveConfig: () => { throw new Error('read-only'); } }, 'wsl:Debian', true), /read-only/);
  assert.deepEqual(config, { repoSources: ['ghq'], ignoredRepoSources: ['wsl:Debian'], repos: ['x'] });
});


test('sourcesView lists installed, new, declined and missing distributions, with counts', () => {
  const view = sourcesView({
    repoSources: ['ghq', 'wsl:ubuntu-24.04', 'wsl:Ubuntu-22.04', 'ssh:old-box', 'ssh:bad host', 42, 'wsl'],
    ignoredRepoSources: ['wsl:Debian', 'wsl:Gone'],
    installed: ['Ubuntu-24.04', 'Debian', 'AlmaLinux-9'],
    sshHosts: ['build-linux', 'old-box', 'build-linux'],
    repos: [repo('ghq'), repo('ghq', 'config'), repo('wsl:Ubuntu-24.04'), repo('ssh:old-box')],
    platform: 'win32',
  });
  assert.deepEqual(view.local, { chosen: true, count: 2 });
  assert.deepEqual(view.wsl, {
    known: true,
    distros: [
      { name: 'Ubuntu-24.04', state: 'chosen', installed: true, count: 1 },
      { name: 'Debian', state: 'ignored', installed: true, count: 0 },
      { name: 'AlmaLinux-9', state: 'new', installed: true, count: 0 },
      { name: 'Ubuntu-22.04', state: 'chosen', installed: false, count: 0 },
    ],
  });
  assert.deepEqual(view.ssh, [
    { alias: 'build-linux', chosen: false, inConfig: true, count: 0 },
    { alias: 'old-box', chosen: true, inConfig: true, count: 1 },
  ]);
  assert.deepEqual(view.unknown, ['ssh:bad host', '42']);
});

test('sourcesView shows chosen distributions when wsl.exe failed, and no WSL off Windows', () => {
  const failed = sourcesView({ repoSources: ['wsl:Ubuntu'], installed: null, sshHosts: [], platform: 'win32' });
  assert.deepEqual(failed.wsl, { known: false, distros: [{ name: 'Ubuntu', state: 'chosen', installed: null, count: 0 }] });
  const mac = sourcesView({ repoSources: ['ghq', 'wsl', 'ssh:Box'], installed: null, sshHosts: [], platform: 'darwin' });
  assert.equal(mac.wsl, null);
  assert.deepEqual(mac.ssh, [{ alias: 'box', chosen: true, inConfig: false, count: 0 }]);
  assert.deepEqual(mac.unknown, []);
});

test('applySourceChoices changes only what was changed, and only names offered', () => {
  const config = { repoSources: ['typo', 'ghq', 'WSL:ubuntu', 'ssh:Box'], ignoredRepoSources: ['wsl:Debian'] };
  const offered = { distros: ['Ubuntu', 'Debian', 'Alma'], hosts: ['box', 'lab'] };
  assert.deepEqual(applySourceChoices(config, {}, offered), { repoSources: config.repoSources, ignoredRepoSources: config.ignoredRepoSources });
  assert.deepEqual(applySourceChoices(config, { ghq: false, wsl: { ubuntu: false, debian: true, Evil: true }, ssh: { box: false, lab: true, 'evil.example': true } }, offered), {
    repoSources: ['typo', 'wsl:Debian', 'ssh:lab'],
    ignoredRepoSources: ['WSL:ubuntu'],
  });
  // Turned on again: "ghq" first, a distribution kept as the settings spell it.
  assert.deepEqual(applySourceChoices({ repoSources: ['wsl:ubuntu'], ignoredRepoSources: [] }, { ghq: true, wsl: { Ubuntu: true } }, offered).repoSources, ['ghq', 'wsl:ubuntu']);
});

test('checkedSourceChoices keeps only yes or no by name', () => {
  assert.equal(checkedSourceChoices(null), null);
  assert.equal(checkedSourceChoices('ghq'), null);
  assert.deepEqual(checkedSourceChoices({ ghq: 'yes', wsl: { Ubuntu: true, Debian: 'no', '': true }, ssh: ['box'] }), { wsl: { Ubuntu: true }, ssh: {} });
  assert.deepEqual(checkedSourceChoices({ ghq: false, ssh: { box: false } }), { ghq: false, wsl: {}, ssh: { box: false } });
});

test('checkedLocationChanges keeps only lists of strings and a boolean, and null when nothing is left', () => {
  assert.equal(checkedLocationChanges(null), null);
  assert.equal(checkedLocationChanges('x'), null);
  assert.equal(checkedLocationChanges({ removeRepos: [], showOwners: 'big-org', unclonedRepos: 'no' }), null);
  assert.deepEqual(checkedLocationChanges({ removeRepos: ['C:\\a', 7, '', 'x'.repeat(5000)], showOwners: ['big-org', null], unclonedRepos: false, githubHosts: [] }),
    { removeRepos: ['C:\\a'], showOwners: ['big-org'], unclonedRepos: false, githubHosts: [] });
  assert.equal(checkedLocationChanges({ githubHosts: Array.from({ length: 2000 }, (_, i) => `h${i}`) }).githubHosts.length, 1024);
});

test('applyLocationChanges takes out the entries shown and returns only the keys that change', () => {
  const config = { repos: ['C:\\a', 'C:\\b', 42], hiddenGithubOwners: ['Big-Org', 'ghe.example.com/team'], unclonedRepos: true, githubHosts: ['https://GHE.example.com/', 'git.example.co.jp'] };
  assert.deepEqual(applyLocationChanges(config, { removeRepos: ['C:\\b', 'C:\\not-listed'] }), { repos: ['C:\\a', 42] });
  // An owner as "Hide this owner" wrote it, in any case.
  assert.deepEqual(applyLocationChanges(config, { showOwners: ['big-org'] }), { hiddenGithubOwners: ['ghe.example.com/team'] });
  assert.deepEqual(applyLocationChanges(config, { unclonedRepos: true, removeRepos: ['C:\\gone'] }), {});
  assert.deepEqual(applyLocationChanges(config, { unclonedRepos: false }), { unclonedRepos: false });
  assert.deepEqual(applyLocationChanges({ ...config, unclonedRepos: undefined }, { unclonedRepos: true }), {});
  // Hosts already listed keep their spelling; a new one is trimmed and lowercase; a second
  // spelling of one host is dropped.
  assert.deepEqual(applyLocationChanges(config, { githubHosts: ['https://GHE.example.com/', ' New.Example.com ', 'ghe.example.com'] }),
    { githubHosts: ['https://GHE.example.com/', 'new.example.com'] });
  assert.deepEqual(applyLocationChanges(config, { githubHosts: ['https://GHE.example.com/', 'git.example.co.jp'] }), {});
  assert.deepEqual(applyLocationChanges(config, { githubHosts: [] }), { githubHosts: [] });
  assert.throws(() => applyLocationChanges(config, { githubHosts: ['https://new.example.com'] }), /Not a host name: https:\/\/new.example.com/);
});
