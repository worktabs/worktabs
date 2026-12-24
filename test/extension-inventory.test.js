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
  assert.deepEqual(windows.targets, ['win32-x64', 'linux-x64', 'linux-arm64']);
  assert.deepEqual(windows.wslTargets, ['linux-arm64']);
  const linux = inventory.extensionState(windows.wslTargets[0]);
  assert.equal(extensionCandidates.size, 2);
  assert.equal(extensionCandidates.get(windows.rows[0].desktop.key), candidate);
  assert.equal(extensionCandidates.get(linux.rows[0].desktop.key), candidate);
});

test('WSL choices prefer known manager architectures, then include any other saved Linux packages', () => {
  const x64 = 'linux-x64';
  const arm = 'linux-arm64';
  const managers = [
    { host: 'example', arch: 'arm64', target: arm },
    { shuttingDown: true, arch: 'amd64', target: x64 },
    { get target() { throw new Error('unresolved architecture'); } },
  ];
  const saved = new Set();
  const read = (platform = 'win32') => createExtensionInventory({
    platform, wslServers: managers, rememberCandidate: (item) => item, localTarget: () => platform === 'win32' ? 'win32-x64' : 'darwin-arm64',
    config: { resolvedExtensions: [] }, extensionCandidates: new Map(),
    extensionImports: { records: (target) => saved.has(target) ? [{ id: 'acme.tool' }] : [], localUpdates: () => [] },
    updateCoordinator: { state: { status: 'none' } }, releasesByTarget: new Map(),
    getServers: () => ({}), checkError: () => '', discoverDesktop: () => [], localExtensions: () => [],
  }).extensionState();
  assert.deepEqual(read().wslTargets, []);
  saved.add(x64);
  managers.push({ arch: 'arm64', target: arm }, { arch: 'arm64', target: arm });
  assert.deepEqual(read().wslTargets, [arm, x64]);
  saved.add(arm);
  managers.length = 0;
  assert.deepEqual(read().wslTargets, [x64, arm]);
  saved.delete(x64);
  managers.push({ arch: 'amd64', target: x64 });
  assert.deepEqual(read().wslTargets, [x64, arm]);
  assert.deepEqual(read('darwin').targets, ['darwin-arm64']);
  assert.deepEqual(read('darwin').wslTargets, []);
});
