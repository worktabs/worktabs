const assert = require('node:assert/strict');
const test = require('node:test');
const { changedSources } = require('../src/dialog/sources-choice');

test('changedSources sends only the rows that differ from what the page showed', () => {
  const initial = { ghq: true, wsl: { Ubuntu: true, Debian: false, Alma: false }, ssh: { box: true, lab: false } };
  assert.equal(changedSources(initial, structuredClone(initial)), null);
  assert.deepEqual(changedSources(initial, { ghq: true, wsl: { Ubuntu: false, Debian: false, Alma: false }, ssh: { box: true, lab: true } }), {
    wsl: { Ubuntu: false },
    ssh: { lab: true },
  });
  assert.deepEqual(changedSources(initial, { ...initial, ghq: false }), { ghq: false, wsl: {}, ssh: {} });
});
