const assert = require('node:assert/strict');
const test = require('node:test');
const { chooseSource, migrateRepoSources, migrateWslSource, newDistros, saveSourceChoice } = require('../src/repos/repo-sources');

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
