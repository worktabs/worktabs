const assert = require('node:assert/strict');
const test = require('node:test');
const { changedLocations, changedSources, githubHostEntry } = require('../src/dialog/sources-choice');

test('changedSources sends only the rows that differ from what the page showed', () => {
  const initial = { ghq: true, wsl: { Ubuntu: true, Debian: false, Alma: false }, ssh: { box: true, lab: false } };
  assert.equal(changedSources(initial, structuredClone(initial)), null);
  assert.deepEqual(changedSources(initial, { ghq: true, wsl: { Ubuntu: false, Debian: false, Alma: false }, ssh: { box: true, lab: true } }), {
    wsl: { Ubuntu: false },
    ssh: { lab: true },
  });
  assert.deepEqual(changedSources(initial, { ...initial, ghq: false }), { ghq: false, wsl: {}, ssh: {} });
});

test('changedLocations sends the entries taken out, the checkbox and the hosts only when they changed', () => {
  const initial = { repos: ['C:\\a', 'ssh://box/home/me/b'], hiddenOwners: ['big-org', 'ghe.example.com/team'], uncloned: true, githubHosts: ['git.example.co.jp'] };
  const draft = () => ({ removedRepos: new Set(), shownOwners: new Set(), uncloned: null, githubHosts: null });
  assert.equal(changedLocations(initial, draft()), null);
  // Undone again, or set back as it was: nothing to save.
  assert.equal(changedLocations(initial, { ...draft(), uncloned: true, githubHosts: ['git.example.co.jp'] }), null);
  assert.deepEqual(changedLocations(initial, {
    removedRepos: new Set(['ssh://box/home/me/b', 'C:\\gone']),
    shownOwners: new Set(['big-org']),
    uncloned: false,
    githubHosts: ['git.example.co.jp', 'ghe.example.org'],
  }), { removeRepos: ['ssh://box/home/me/b'], showOwners: ['big-org'], unclonedRepos: false, githubHosts: ['git.example.co.jp', 'ghe.example.org'] });
  assert.deepEqual(changedLocations(initial, { ...draft(), githubHosts: [] }), { githubHosts: [] });
});

test('githubHostEntry takes a host name, trimmed and lowercase, once', () => {
  assert.deepEqual(githubHostEntry('  Git.Example.co.jp ', []), { host: 'git.example.co.jp' });
  assert.deepEqual(githubHostEntry('ghe', []), { host: 'ghe' });
  assert.deepEqual(githubHostEntry('   ', []), { error: 'empty' });
  for (const text of ['https://ghe.example.com', 'ghe.example.com/org', 'ghe..example.com', '-ghe.example.com', 'ghe example.com', 'ghe.example.com:8443']) {
    assert.deepEqual(githubHostEntry(text, []), { error: 'invalid' }, text);
  }
  assert.deepEqual(githubHostEntry('GHE.example.com', ['ghe.example.com']), { error: 'duplicate' });
  // An entry written by hand as a web address is the same host.
  assert.deepEqual(githubHostEntry('ghe.example.com', ['https://GHE.example.com/']), { error: 'duplicate' });
});
