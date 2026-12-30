const assert = require('node:assert/strict');
const test = require('node:test');
const { codeServerProgress, createAppUpdates } = require('../src/code-server/app-updates');

const update = { kind: 'extension', id: 'a.b', from: '1.0.0', to: '1.1.0' };

function setup({ found = { updates: [], errors: [] }, local = [], tabs = [], codexActive = null, records = [], openVsx = null, codeServerDir = '/cs', target = 'local', agents = ['claude', 'codex'], conversations = {}, installed = [], store = {}, ensure = undefined, stopRisks = async (tab) => tab.risks || [] } = {}) {
  const calls = [];
  const logged = [];
  const config = { agents, codeServerVersion: '4.0.0', resolvedExtensions: [], resolvedExtensionsDir: '/ext' };
  const updates = createAppUpdates({
    config, saveConfig: () => {}, dataDir: '/data', tabs: new Map(tabs.map((tab) => [tab.id, tab])),
    servers: () => ({ codeServerDir, installExtension: async () => {} }), wslServers: new Map(), openVsx,
    // `records`: this target's, or a function of the target.
    extensionImports: { localUpdates: () => [...local], records: (each = target) => (typeof records === 'function' ? records(each) : each === target ? records : []), prune: () => [],
      stageChecked: async () => { throw new Error('offline'); }, ...store },
    pause: () => {}, start: () => {}, stopRisks,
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
  assert.deepEqual(logged, ['check: a.b 1.0.0 -> 1.1.0, openai.chatgpt (win32-x64) 26.1021.22027 -> 26.1106.51428']);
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

test('only the failed Open VSX target is retried, preserving completed targets and excluding pending work', async (t) => {
  const win = 'win32-x64';
  const linux = 'linux-x64';
  const id = 'anthropic.claude-code';
  const entry = (version) => ({ id, version, name: 'Claude', source: { kind: 'openvsx' } });
  const records = new Map([[win, [entry('2.1.354')]], [linux, [entry('2.1.353')]]]);
  const downloads = [];
  const commits = [];
  let offline = true;
  const openVsx = { latestRelease: async (_id, target) => ({
    ...entry('2.1.355'), targetPlatform: target, bundled: [], manifest: {}, dependencies: [], engine: '*',
  }) };
  const store = {
    package: (record) => record.version,
    stageChecked: async (record, target) => {
      downloads.push(target);
      if (target === linux && offline) throw new Error('net::ERR_QUIC_PROTOCOL_ERROR');
      return { record, checked: record };
    },
    commit: (target, next) => { commits.push(target); records.set(target, next); },
  };
  const { updates, logged } = setup({ codeServerDir: testServer(t), openVsx, target: win, store,
    records: (target) => records.get(target) || [], installed: records.get(win), found: { updates: [update], errors: [] } });
  const coordinator = updates.coordinator;
  await updates.checkForUpdates();
  await updates.applyOfferedUpdate();
  await t.waitFor(() => assert.equal(coordinator.state.status, 'failed'));
  const { items, completed, retryTarget } = coordinator.state;
  assert.deepEqual(items.map((item) => item.target), [linux]);
  assert.equal(retryTarget, linux);
  assert.deepEqual(completed, [{ kind: 'import', id, name: 'Claude', target: win, from: '2.1.354', to: '2.1.355' }]);
  assert.ok(logged.includes('linux-x64: net::ERR_QUIC_PROTOCOL_ERROR'));
  assert.deepEqual(commits, [win]);
  offline = false;
  assert.deepEqual(await updates.retryUpdate(), { queued: true });
  await assert.rejects(updates.retryUpdate(), /extension changed/);
  await t.waitFor(() => assert.equal(coordinator.state.status, 'done'));
  assert.deepEqual(coordinator.state.completed, completed);
  assert.deepEqual(coordinator.state.items.map((item) => item.target), [linux]);
  assert.deepEqual(downloads, [win, linux, linux]);
  assert.deepEqual(commits, [win, linux]);
  await assert.rejects(updates.retryUpdate(), /extension changed/);
});

test('a failed Open VSX lookup cannot retry over a changed source, version or selection', async (t) => {
  const id = 'anthropic.claude-code';
  const target = 'linux-x64';
  const record = { id, name: 'Claude', version: '1.0.0', source: { kind: 'openvsx' } };
  let release = '2.0.0';
  const openVsx = { latestRelease: async () => {
    if (!release) throw new Error('offline');
    return { id, version: release, bundled: [] };
  } };
  const { updates, config } = setup({ codeServerDir: testServer(t), target: 'win32-x64', openVsx,
    records: (each) => each === target ? [record] : [], found: { updates: [update], errors: [] } });
  await updates.checkForUpdates();
  release = '';
  await updates.applyOfferedUpdate();
  const failed = updates.coordinator.state;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryTarget, target);
  assert.deepEqual(failed.items.map((item) => item.id), [id]);
  release = '3.0.0';
  await assert.rejects(updates.retryUpdate(), /release changed/);
  assert.equal(updates.coordinator.state.retryTarget, undefined);
  updates.setUpdate(failed);
  release = '2.0.0';
  record.source.kind = 'vsix';
  await assert.rejects(updates.retryUpdate(), /extension changed/);
  assert.equal(updates.coordinator.state.retryTarget, undefined);
  updates.setUpdate(failed);
  record.source.kind = 'openvsx';
  record.version = '1.1.0';
  await assert.rejects(updates.retryUpdate(), /extension changed/);
  assert.equal(updates.coordinator.state.retryTarget, undefined);
  updates.setUpdate(failed);
  record.version = '1.0.0';
  config.agents = ['codex'];
  await assert.rejects(updates.retryUpdate(), /extension changed/);
  config.agents = ['claude'];
  updates.dismissUpdate();
  await assert.rejects(updates.retryUpdate(), /extension changed/);
  assert.equal(updates.coordinator.busy, false);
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
  await updates.checkForUpdates({ compareTargets: ['linux-arm64'] });
  assert.deepEqual(asked.splice(0), [['openai.chatgpt', 'linux-arm64']]);
  await updates.checkForUpdates({ compareTargets: ['win32-x64', 'linux-x64'] });
  assert.deepEqual(asked, [['openai.chatgpt', 'win32-x64'], ['openai.chatgpt', 'linux-x64']]);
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
  assert.deepEqual(left.logged, ['check: acme.tool (local) 1.0.0 -> 1.1.0']);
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
  assert.deepEqual(await updates.coordinator.deps.risks(), { busy: ['busy', 'unseen'], busyTabs: [tabs[0], tabs[2]], deferrable: [], unobserved: ['unseen'] });
  // Each reason, and only the tabs that it is about.
  const { waitDetail } = updates.coordinator.deps;
  const wait = 'Wait for work to finish and save changes before applying updates.';
  const close = 'Close the tabs where Worktabs cannot see whether Codex is working: unseen';
  assert.equal(waitDetail(['busy', 'unseen'], ['unseen']), `${wait}\n${close}`);
  assert.equal(waitDetail(['busy'], []), wait);
  assert.equal(waitDetail(['unseen'], ['unseen']), close);
  const answered = setup({ tabs: tabs.slice(1), codexActive: false });
  assert.deepEqual(await answered.updates.coordinator.deps.risks(), { busy: [], busyTabs: [], deferrable: [], unobserved: [] });
});

test('a tab where Restricted Mode keeps Codex off holds up no switch, unless it has unsaved files', async () => {
  // Its helper cannot be asked, as for a tab whose helper does not answer.
  const tab = { id: 'a', name: 'untrusted', server: 'running', codexObserved: false, codexOff: true };
  const { updates } = setup({ tabs: [tab] });
  const { risks } = updates.coordinator.deps;
  const quiet = { busy: [], busyTabs: [], deferrable: [], unobserved: [] };
  assert.deepEqual(await risks(), quiet);
  assert.deepEqual(await risks({ agent: 'codex' }), quiet);
  tab.risks = ['1 file is not saved.'];
  assert.deepEqual((await risks()).busy, ['untrusted']);
  assert.deepEqual((await risks()).unobserved, []);
  // Trusted since: the helper has registered.
  Object.assign(tab, { codexOff: false, risks: [] });
  assert.deepEqual((await risks()).unobserved, ['untrusted']);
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
    a: [{ agent: 'claude', state: 'working' }, { agent: 'codex', state: 'idle' }],
    b: [{ agent: 'codex', state: 'waiting' }],
  };
  const { updates } = setup({ tabs, conversations });
  const codex = await updates.coordinator.deps.risks({ agent: 'codex' });
  assert.deepEqual(codex.busy, ['codex', 'unseen', 'starting']);
  assert.deepEqual(codex.deferrable.map((tab) => tab.name), ['claude', 'edits']);
  assert.deepEqual(codex.unobserved, ['unseen']);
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

test('a tab that comes up while the check waits for another tab has not been checked yet (#767)', async () => {
  const tabs = ['new', 'slow'].map((id) => ({ id, name: id, server: 'running', codexObserved: true }));
  const stopRisks = async (tab) => {
    if (tab.id === 'slow') tabs[0].server = 'running';
    return [];
  };
  const { updates } = setup({ tabs, stopRisks });
  for (const server of ['starting', 'stopped']) {
    tabs[0].server = server;
    assert.deepEqual((await updates.updateRisks()).busy, ['new']);
    // Not deferrable either: its Codex may be one that cannot be observed, which an update waits for.
    tabs[0].server = server;
    const codex = await updates.updateRisks({ agent: 'codex' });
    assert.deepEqual([codex.busy, codex.deferrable], [['new'], []]);
  }
  assert.deepEqual((await updates.updateRisks()).busy, []);
});

test('a turn that starts while the check waits for another tab holds the update up (#767)', async () => {
  const tabs = ['claude', 'codex', 'slow'].map((id) => ({ id, name: id, server: 'running', codexObserved: true }));
  const conversations = {};
  const stopRisks = async (tab) => {
    if (tab.id === 'slow') {
      conversations.claude = [{ agent: 'claude', state: 'working' }];
      conversations.codex = [{ agent: 'codex', state: 'waiting' }];
    }
    return [];
  };
  const check = (options) => {
    for (const id of Object.keys(conversations)) delete conversations[id];
    return setup({ tabs, conversations, stopRisks }).updates.updateRisks(options);
  };
  assert.deepEqual((await check()).busy, ['claude', 'codex']);
  const codex = await check({ agent: 'codex' });
  assert.deepEqual(codex.busy, ['codex']);
  assert.deepEqual(codex.deferrable.map((tab) => tab.name), ['claude']);
});
