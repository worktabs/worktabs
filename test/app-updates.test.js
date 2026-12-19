const assert = require('node:assert/strict');
const test = require('node:test');
const { codeServerProgress, createAppUpdates } = require('../src/code-server/app-updates');

const update = { kind: 'extension', id: 'a.b', from: '1.0.0', to: '1.1.0' };

function setup({ found = { updates: [], errors: [] }, local = [], tabs = [], codexActive = null, records = [], openVsx = null, codeServerDir = '/cs', target = 'local', agents = ['claude', 'codex'], conversations = {}, installed = [], ensure = undefined } = {}) {
  const calls = [];
  const logged = [];
  const config = { agents, codeServerVersion: '4.0.0', resolvedExtensions: [], resolvedExtensionsDir: '/ext' };
  const updates = createAppUpdates({
    config, saveConfig: () => {}, dataDir: '/data', tabs: new Map(tabs.map((tab) => [tab.id, tab])),
    servers: () => ({ codeServerDir }), wslServers: new Map(), openVsx,
    // `records`: this target's, or a function of the target.
    extensionImports: { localUpdates: () => [...local], records: (each = target) => (typeof records === 'function' ? records(each) : each === target ? records : []), prune: () => [],
      stageChecked: async () => { throw new Error('offline'); } },
    pause: () => {}, start: () => {}, stopRisks: async (tab) => tab.risks || [],
    callHelper: async () => (codexActive === null ? false : { active: codexActive }),
    helperExtensions: () => [], refreshResolvedExtensions: () => {}, probe: async () => {},
    messageBox: (options) => calls.push(options), changed: () => {}, log: (line) => logged.push(line),
    find: async (options) => {
      if (typeof found === 'function') return found(options);
      if (found instanceof Error) throw found;
      return found;
    },
    localExtensions: () => installed, target: () => target, conversations: (id) => conversations[id] || [], ensure,
  });
  return { updates, calls, logged, config };
}

function testServer(t) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const codeServerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-cs-'));
  t.after(() => fs.rmSync(codeServerDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(codeServerDir, 'lib', 'vscode'), { recursive: true });
  fs.writeFileSync(path.join(codeServerDir, 'lib', 'vscode', 'package.json'), JSON.stringify({ version: '1.145.2' }));
  return codeServerDir;
}

test('newer Open VSX releases of snapshots join the gallery updates, and are applied through the snapshot batch first', async (t) => {
  const codeServerDir = testServer(t);
  const latest = { kind: 'openvsx', id: 'openai.chatgpt', name: 'Codex', version: '26.1106.51428', targetPlatform: 'win32-x64', bundled: [] };
  const openVsx = { latestRelease: async () => latest, releaseOf: async () => null, download: async () => {} };
  const records = [{ id: 'openai.chatgpt', name: 'Codex', version: '26.1021.22027', source: { kind: 'openvsx' } }];
  const { updates, logged } = setup({ found: { updates: [update], errors: [] }, records, openVsx, codeServerDir, target: 'win32-x64' });
  await updates.checkForUpdates();
  const fromOpenVsx = { kind: 'openvsx', id: 'openai.chatgpt', name: 'Codex', from: '26.1021.22027', to: '26.1106.51428', target: 'win32-x64' };
  assert.deepEqual(updates.coordinator.state, { status: 'available', items: [update, fromOpenVsx] });
  assert.deepEqual(logged, ['check: a.b 1.0.0 -> 1.1.0, openai.chatgpt 26.1021.22027 -> 26.1106.51428']);
  await updates.startUpdate();
  assert.equal(updates.coordinator.state.status, 'preparing');
  assert.deepEqual(updates.coordinator.state.items.map((item) => `${item.id} ${item.to}`), ['openai.chatgpt 26.1106.51428']);
  // The download fails (the fake store is offline), so the gallery update does not follow.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(updates.coordinator.state.status, 'failed');
  assert.match(updates.coordinator.state.detail, /offline\. The previous versions stay\./);

  // Snapshots prepared for WSL are checked too, and each target is applied in a batch of its own.
  const both = setup({ codeServerDir, target: 'win32-x64', openVsx,
    records: (each) => (['win32-x64', 'linux-x64'].includes(each) ? records : []) });
  await both.updates.checkForUpdates();
  assert.deepEqual(both.updates.coordinator.state.items.map((item) => `${item.id} ${item.target}`), ['openai.chatgpt win32-x64', 'openai.chatgpt linux-x64']);
  await both.updates.startUpdate();
  assert.deepEqual(both.updates.coordinator.state.items.map((item) => `${item.id} ${item.target}`), ['openai.chatgpt win32-x64']);
});

test('only unrelated extensions stay on the gallery path during an agent migration', async (t) => {
  const installed = ['anthropic.claude-code', 'openai.chatgpt', 'a.b'].map((id) =>
    ({ id, name: id, version: '1.0.0', installSource: 'gallery' }));
  const queried = [];
  const openVsx = { latestRelease: async (id) => {
    queried.push(id);
    return { id, version: '2.0.0', bundled: [] };
  } };
  const { updates, config } = setup({
    installed, target: 'win32-x64', codeServerDir: testServer(t), openVsx,
    found: ({ extensions, lockedExtensions }) => {
      assert.deepEqual(extensions.filter((id) => !lockedExtensions.includes(id)), ['a.b']);
      return { updates: [update], errors: [] };
    },
  });
  config.resolvedExtensions = [...installed.map((item) => item.id), 'openai.codex-audio'];
  await updates.checkForUpdates();
  assert.deepEqual(queried, ['anthropic.claude-code', 'openai.chatgpt']);
  assert.deepEqual(updates.coordinator.state.items.map((item) => item.kind), ['extension', 'openvsx', 'openvsx']);
  config.agents = ['claude'];
  await updates.startUpdate();
  assert.deepEqual(queried.slice(2), ['anthropic.claude-code']);
  assert.deepEqual(updates.coordinator.state.items.map((item) => item.id), ['anthropic.claude-code']);
});

test('an offered migration cannot overwrite a later import or install an unseen release', async (t) => {
  const id = 'anthropic.claude-code';
  const records = [];
  const latest = { id, version: '2.0.0', bundled: [] };
  const { updates } = setup({ target: 'win32-x64', records, codeServerDir: testServer(t),
    installed: [{ id, version: '1.0.0', installSource: 'gallery' }], openVsx: { latestRelease: async () => latest } });
  await updates.checkForUpdates();
  latest.version = '3.0.0';
  const offer = updates.coordinator.state;
  await updates.applyOfferedUpdate();
  assert.equal(updates.coordinator.state.status, 'failed');
  assert.match(updates.coordinator.state.detail, /release changed/);
  assert.deepEqual(updates.coordinator.state.items, offer.items);
  updates.dismissUpdate();
  assert.equal(updates.coordinator.state.status, 'none');
  updates.setUpdate(offer);
  latest.version = '2.0.0';
  records.push({ id, version: '1.0.0', source: { kind: 'vsix' } });
  await assert.rejects(updates.startUpdate(), /extension changed/);
  assert.equal(updates.coordinator.busy, false);
});

test('a manual comparison includes the selected WSL target before its first snapshot', async (t) => {
  const codeServerDir = testServer(t);
  const asked = [];
  const openVsx = { latestRelease: async (id, target) => { asked.push([id, target]); return { version: '2.0.0' }; } };
  const { updates, config } = setup({ target: 'win32-x64', codeServerDir, openVsx });
  config.resolvedExtensions = ['openai.chatgpt'];
  await updates.checkForUpdates();
  assert.deepEqual(asked, []);
  await updates.checkForUpdates({ compareTarget: 'linux-arm64' });
  assert.deepEqual(asked, [['openai.chatgpt', 'linux-arm64']]);
  assert.notEqual(updates.coordinator.state.status, 'available');
});

test('updates found are offered; none found says so only when asked from the menu', async () => {
  const offered = setup({ found: { updates: [update], errors: [] } });
  await offered.updates.checkForUpdates();
  assert.deepEqual(offered.updates.coordinator.state, { status: 'available', items: [update] });
  assert.deepEqual(offered.logged, ['check: a.b 1.0.0 -> 1.1.0']);
  const quiet = setup();
  await quiet.updates.checkForUpdates();
  assert.deepEqual(quiet.calls, []);
  await quiet.updates.checkForUpdates({ manual: true });
  assert.deepEqual(quiet.calls, [{ type: 'info', message: 'No updates found in the configured sources.' }]);
});

test('a check that fails says why, and the Extensions pane hears it too', async () => {
  const { updates, calls, logged } = setup({ found: new Error('rate limited') });
  await updates.checkForUpdates({ manual: true });
  assert.equal(calls[0].type, 'error');
  assert.match(calls[0].message, /rate limited/);
  assert.equal(logged[0], 'check failed: rate limited');
});

test('newer imports join the gallery updates already offered, and dismissing clears them', async () => {
  const imported = { kind: 'import', id: 'c.d', from: '1', to: '2' };
  const { updates } = setup({ found: { updates: [update], errors: [] }, local: [imported] });
  await updates.checkForUpdates();
  updates.checkLocalExtensionUpdates();
  assert.deepEqual(updates.coordinator.state.items, [imported, update]);
  updates.dismissUpdate();
  assert.deepEqual(updates.coordinator.state, { status: 'none' });
});

test('newer imports of Codex and Codex Audio are not offered while agents leaves Codex out', async () => {
  const codex = { kind: 'import', id: 'openai.chatgpt', from: '26.1106.51428', to: '26.1111.21308', target: 'local' };
  const audio = { kind: 'import', id: 'openai.codex-audio', from: '26.1106.51428', to: '26.1111.21308', target: 'local' };
  const tool = { kind: 'import', id: 'acme.tool', from: '1.0.0', to: '1.1.0', target: 'local' };
  const left = setup({ agents: ['claude'], local: [codex, audio, tool] });
  await left.updates.checkForUpdates();
  assert.deepEqual(left.updates.coordinator.state, { status: 'available', items: [tool] });
  assert.deepEqual(left.logged, ['check: acme.tool 1.0.0 -> 1.1.0']);
  const quiet = setup({ agents: ['claude'], local: [codex, audio] });
  quiet.updates.checkLocalExtensionUpdates();
  assert.deepEqual(quiet.updates.coordinator.state, { status: 'none' });

  // Offered while Codex was enabled, and gone at the next local check once it is left out.
  const used = setup({ found: { updates: [update], errors: [] }, local: [codex, audio] });
  await used.updates.checkForUpdates();
  assert.deepEqual(used.updates.coordinator.state.items, [codex, update]);
  used.config.agents = ['claude'];
  used.updates.checkLocalExtensionUpdates();
  assert.deepEqual(used.updates.coordinator.state.items, [update]);
});

test('busy tabs, and Codex tabs that cannot be observed, hold up the switch', async () => {
  const tabs = [
    { id: 'a', name: 'busy', server: 'running', codexObserved: true, risks: ['A turn is in progress.'] },
    { id: 'b', name: 'quiet', server: 'running', codexObserved: true },
    { id: 'c', name: 'unseen', server: 'running', codexObserved: false },
    { id: 'd', name: 'stopped', server: 'suspended' },
  ];
  const { updates } = setup({ tabs });
  assert.deepEqual(await updates.coordinator.deps.risks(), { busy: ['busy', 'unseen'], busyTabs: [tabs[0], tabs[2]], deferrable: [], unobserved: true });
  const answered = setup({ tabs: tabs.slice(1), codexActive: false });
  assert.deepEqual(await answered.updates.coordinator.deps.risks(), { busy: [], busyTabs: [], deferrable: [], unobserved: false });
});

test('a switch of one agent\'s extensions waits only for that agent\'s turns and for unseen Codex', async () => {
  const tabs = [
    { id: 'a', name: 'claude', server: 'running', codexObserved: true, risks: ['Claude is working.'] },
    { id: 'b', name: 'codex', server: 'running', codexObserved: true, risks: ['Codex is waiting.'] },
    { id: 'c', name: 'unseen', server: 'running', codexObserved: false },
    { id: 'd', name: 'edits', server: 'running', codexObserved: true, risks: ['1 file is not saved.'] },
    { id: 'e', name: 'starting', server: 'starting' },
    { id: 'f', name: 'quiet', server: 'running', codexObserved: true },
  ];
  const conversations = {
    a: [{ state: 'working' }, { agent: 'codex', state: 'idle' }],
    b: [{ agent: 'codex', state: 'waiting' }],
  };
  const { updates } = setup({ tabs, conversations });
  const codex = await updates.coordinator.deps.risks({ agent: 'codex' });
  assert.deepEqual(codex.busy, ['codex', 'unseen', 'starting']);
  assert.deepEqual(codex.deferrable.map((tab) => tab.name), ['claude', 'edits']);
  assert.equal(codex.unobserved, true);
  const claude = await updates.coordinator.deps.risks({ agent: 'claude' });
  assert.deepEqual(claude.busy, ['claude', 'unseen', 'starting']);
  assert.deepEqual(claude.deferrable.map((tab) => tab.name), ['codex', 'edits']);
});

test('the download and the extracting of code-server are each reported at most once a second', () => {
  let at = 0;
  const shown = [];
  const { onProgress, onExtract } = codeServerProgress('4.1.0', (detail, part) => shown.push([detail, part]), () => at);
  at = 1000;
  onProgress(10, 100);
  at = 1500;
  onProgress(20, 100);
  at = 2000;
  onProgress(30, null);
  assert.deepEqual(shown, [['Downloading code-server 4.1.0… 10 / 100 MB', 0.1], ['Downloading code-server 4.1.0… 30 MB', null]]);

  // The extracting follows the end of the download at once.
  shown.length = 0;
  at = 5000;
  onProgress(50, 100);
  at = 5200;
  onProgress(100, 100);
  onExtract(0.5, 100);
  at = 5400;
  onExtract(20, 100);
  at = 6200;
  onExtract(40, 100);
  onExtract(100, 100);
  assert.deepEqual(shown, [
    ['Downloading code-server 4.1.0… 50 / 100 MB', 0.5], ['Downloading code-server 4.1.0… 100 / 100 MB', 1],
    ['Extracting code-server 4.1.0…', 0.005], ['Extracting code-server 4.1.0…', 0.4], ['Extracting code-server 4.1.0…', 1],
  ]);
});

test('the update card is given the part of the code-server download and of its extracting done', async () => {
  const codeServer = { kind: 'code-server', id: 'code-server', name: 'code-server', from: '4.0.0', to: '4.1.0' };
  const seen = [];
  const { updates } = setup({
    found: { updates: [codeServer], errors: [] },
    ensure: async ({ onProgress, onExtract }) => {
      onProgress(59, 236);
      seen.push(updates.coordinator.state);
      onExtract(118, 236);
      seen.push(updates.coordinator.state);
      throw new Error('Extracting failed: truncated');
    },
  });
  await updates.checkForUpdates();
  await updates.startUpdate();
  assert.deepEqual(seen.map(({ status, detail, progress }) => ({ status, detail, progress })), [
    { status: 'preparing', detail: 'Downloading code-server 4.1.0… 59 / 236 MB', progress: 0.25 },
    { status: 'preparing', detail: 'Extracting code-server 4.1.0…', progress: 0.5 },
  ]);
  assert.equal(updates.coordinator.state.status, 'failed');
  assert.equal(updates.coordinator.state.progress, undefined);
});

test('the check is given each minimum release age, and a code-server update is downloaded against the SHA-256 found', async () => {
  const codeServer = { kind: 'code-server', id: 'code-server', name: 'code-server', from: '4.0.0', to: '4.1.0', sha256: 'b'.repeat(64) };
  let ages;
  const ensured = [];
  const { updates, config } = setup({
    found: (options) => {
      ages = ['code-server', 'Anthropic.claude-code', 'acme.tool'].map((id) => options.releaseAge(id));
      return { updates: [codeServer], errors: [] };
    },
    ensure: async (options) => { ensured.push(options); throw new Error('offline'); },
  });
  config.minimumReleaseAge = { default: 7, 'anthropic.claude-code': 2, 'code-server': 14 };
  await updates.checkForUpdates();
  assert.deepEqual(ages, [14, 2, 7]);
  await updates.startUpdate();
  assert.equal(ensured[0].version, '4.1.0');
  assert.equal(ensured[0].sha256, 'b'.repeat(64));
});

test('changing the release ages drops what the old days offered, keeps imports, and drops a check still running (#414)', async () => {
  const codeServer = { kind: 'code-server', id: 'code-server', name: 'code-server', from: '4.0.0', to: '4.1.0' };
  const imported = { kind: 'import', id: 'acme.tool', name: 'Tool', from: '1.0.0', to: '1.1.0', target: 'local' };
  let finish;
  const { updates } = setup({ found: () => new Promise((resolve) => { finish = resolve; }), local: [imported] });
  updates.setUpdate({ status: 'available', items: [codeServer, update, imported] });
  updates.releaseAgesChanged();
  assert.deepEqual(updates.coordinator.state, { status: 'available', items: [imported] });
  updates.setUpdate({ status: 'available', items: [codeServer, update] });
  updates.releaseAgesChanged();
  assert.deepEqual(updates.coordinator.state, { status: 'none' });

  // A check that began with the old days offers nothing when it ends.
  const check = updates.checkForUpdates();
  await new Promise((resolve) => setImmediate(resolve));
  updates.releaseAgesChanged();
  finish({ updates: [codeServer], errors: [] });
  await check;
  assert.deepEqual(updates.coordinator.state, { status: 'none' });

  // A finished or failed update card stays.
  updates.setUpdate({ status: 'failed', items: [codeServer], detail: 'offline' });
  updates.releaseAgesChanged();
  assert.equal(updates.coordinator.state.status, 'failed');
});
