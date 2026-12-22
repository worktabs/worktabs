const assert = require('node:assert/strict');
const test = require('node:test');
const claude = require('../.claude-plugin/marketplace.json');
const codex = require('../.agents/plugins/marketplace.json');

test('both clients load the same pinned pstack source', () => {
  // The upstream plugin version can stay the same across incompatible playbook changes.
  function source(catalog) {
    const entry = catalog.plugins.find((plugin) => plugin.name === 'pstack');
    assert.match(entry.source.sha, /^[a-f0-9]{40}$/);
    return { ...entry.source, path: entry.source.path.replace(/^\.\//, '') };
  }

  assert.equal(claude.name, codex.name);
  assert.deepEqual(source(claude), source(codex));
});
