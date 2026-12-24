const assert = require('node:assert/strict');
const test = require('node:test');
const { createExtensionInventory } = require('../src/code-server/extension-inventory');

test('the second side of a comparison keeps the first inventory\'s import keys across cleanup', () => {
  const extensionCandidates = new Map(Array.from({ length: 2000 }, (_, key) => [key, {}]));
  let next = 2000;
  const candidate = { id: 'acme.tool', name: 'Tool', version: '1.0.0', kind: 'vscode', location: 'desktop', engine: '*', targetPlatform: 'universal' };
  const inventory = createExtensionInventory({
    platform: 'win32', localTarget: () => 'win32-x64',
    config: { resolvedExtensions: [candidate.id] }, extensionCandidates,
    extensionImports: {
      records: (target) => target === 'linux-arm64' ? [{ ...candidate, source: { kind: 'openvsx' } }] : [],
      localUpdates: () => [],
    },
    updateCoordinator: { state: { status: 'none' } }, releasesByTarget: new Map(),
    getServers: () => ({}), checkError: () => '', vscodeVersion: () => '1.100.0',
    discoverDesktop: () => [candidate], localExtensions: () => [],
    rememberCandidate: (item) => {
      const key = ++next;
      extensionCandidates.set(key, item);
      return { ...item, key };
    },
  });
  const windows = inventory.extensionState();
  assert.deepEqual(windows.targets, ['win32-x64', 'linux-arm64', 'linux-x64']);
  const linux = inventory.extensionState(windows.targets[1]);
  assert.equal(extensionCandidates.size, 2);
  assert.equal(extensionCandidates.get(windows.rows[0].desktop.key), candidate);
  assert.equal(extensionCandidates.get(linux.rows[0].desktop.key), candidate);
});
