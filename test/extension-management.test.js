const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createExtensionManagement } = require('../src/code-server/extension-management');
const { createMissingExtensions } = require('../src/code-server/missing-extensions');
const { AGENTS } = require('../src/agents/agents');
const { ExtensionImports, readFolder, readVsix } = require('../src/code-server/extension-imports');
const { UpdateCoordinator } = require('../src/code-server/update-coordinator');
const { tempDir } = require('./support');

const candidate = (version = '2.0.0') => ({ id: 'openai.chatgpt', name: 'Codex', version,
  kind: 'vscode', location: 'desktop/codex', targetPlatform: 'win32-x64', engine: '^1.100.0',
  dependencies: [], manifest: { publisher: 'openai', name: 'chatgpt', version } });

function setup(overrides = {}) {
  const calls = [];
  const scheduled = [];
  const records = [];
  // Whether the update coordinator was busy at each prune.
  const prunes = [];
  const config = { agents: ['claude', 'codex'], resolvedExtensions: ['Anthropic.claude-code', 'OpenAI.chatgpt'],
    resolvedExtensionsDir: 'extensions', codeServerVersion: '4.141.0' };
  const importer = {
    records: () => records, localUpdates: () => [],
    stage: (item, target) => { calls.push(['stage', item.version, target]); return { ...item, file: `snapshot/${item.version}.vsix`, source: { kind: item.kind, location: item.location } }; },
    package: (record) => record.file,
    matchesInstalled: async () => true,
    commit: (target, next, previous) => calls.push(['commit', target, next, previous]),
    prune: () => { prunes.push(coordinator.busy); return ['snapshot/old']; },
  };
  const coordinator = new UpdateCoordinator({
    tabs: () => new Map(), changed: () => {}, busyError: () => 'busy', startingError: () => 'starting',
    risks: async () => ({ busy: [] }), sleep: async () => {}, log: (text) => calls.push(['log', text]),
    resumeDetail: () => '',
  });
  const servers = {
    installExtension: async (file) => calls.push(['install', file]),
    uninstallExtension: async (id) => calls.push(['uninstall', id]),
  };
  let nextKey = 0;
  const service = createExtensionManagement({
    config, extensionImports: importer, updateCoordinator: coordinator, getServers: () => servers,
    localTarget: () => 'win32-x64', platform: 'win32', newKey: () => `key-${++nextKey}`,
    helperExtensions: () => ['helper.vsix'], vscodeVersion: () => '1.140.0',
    discoverDesktop: () => [], localExtensions: () => [],
    probeInstance: async (ids) => calls.push(['probe', ids]),
    refreshResolvedExtensions: () => calls.push(['refresh']),
    setUpdate: (state) => { calls.push(['report', state]); coordinator.report(state); },
    startUpdate: async () => calls.push(['follow-up']), schedule: (fn) => scheduled.push(fn),
    ...overrides,
  });
  return { service, calls, scheduled, records, importer, coordinator, config, servers, prunes };
}

test('a broken local row leaves healthy extensions and imports available', async (t) => {
  const root = tempDir(t);
  const write = (file, data) => fs.writeFileSync(path.join(root, file), JSON.stringify(data));
  const names = ['broken', 'healthy'];
  write('extensions.json', names.map((name) => ({
    identifier: { id: 'acme.' + name }, relativeLocation: name, version: '1.0.0',
  })));
  fs.mkdirSync(path.join(root, 'healthy'));
  write('healthy/package.json', { name: 'healthy', publisher: 'acme', version: '1.0.0' });
  const { service, config, scheduled, calls } = setup({ localExtensions: undefined });
  config.resolvedExtensionsDir = root;
  config.resolvedExtensions = ['acme.healthy'];
  const rows = service.extensionState().rows;
  assert.equal(rows.find((row) => row.id === 'acme.healthy').broken, false);
  assert.equal(rows.find((row) => row.id === 'acme.broken').broken, true);
  assert.equal(service.extensionState('linux-x64').rows.some((row) => row.broken), false);
  await service.queueExtensionImports([service.rememberCandidate(candidate()).key]);
  await scheduled.shift()();
  assert.ok(calls.some(([op]) => op === 'commit'));
});

function repairSetup(t, source = 'vsix', overrides = {}, id = 'anthropic.claude-code') {
  const root = tempDir(t);
  const context = setup({ localExtensions: undefined, ...overrides });
  context.config.resolvedExtensionsDir = root;
  const [publisher, name] = id.split('.');
  const version = '2.1.346';
  const location = path.join(root, 'claude');
  fs.writeFileSync(path.join(root, 'extensions.json'), JSON.stringify([
    { identifier: { id }, version, relativeLocation: 'claude', metadata: { source } },
  ]));
  const restore = () => {
    fs.mkdirSync(location);
    fs.writeFileSync(path.join(location, 'package.json'), JSON.stringify({ publisher, name, version }));
  };
  context.servers.installExtension = async (spec) => { context.calls.push(['install', spec]); restore(); };
  const row = (target) => context.service.extensionState(target).rows.find((item) => item.id === id);
  const repair = () => context.service.repairExtension(id, 'win32-x64', version);
  return { ...context, row, repair, restore, id, version };
}

test('repair uses the verified current snapshot without rotating the source or previous version', async (t) => {
  const { row, repair, records, scheduled, coordinator, calls, id, version, importer } = repairSetup(t);
  const record = { id, version, name: 'Claude Code', file: 'saved.vsix', source: { kind: 'vscode' }, previous: { version: '1.0.0' } };
  records.push(structuredClone(record));
  importer.package = (snapshot) => { calls.push(['verify', snapshot.file]); return snapshot.file; };
  assert.equal(row().repairable, true);
  assert.equal(row('linux-x64').repairable, false);
  assert.deepEqual(await repair(), { queued: true });
  await assert.rejects(repair(), /Another update/);
  await scheduled.shift()();
  assert.equal(coordinator.state.status, 'done');
  assert.deepEqual(calls, [['verify', 'saved.vsix'], ['install', 'saved.vsix'], ['probe', [id]]]);
  assert.deepEqual(records, [record]);
  assert.equal(row().repairable, false);
  await assert.rejects(repair(), /extension changed/);
});

test('a failed startup recheck after the probe keeps the repair from reporting success', async (t) => {
  const { repair, scheduled, calls, coordinator } = repairSetup(t, 'gallery', {
    afterRepair: async () => { throw new Error('another extension is unavailable'); },
  });
  await repair();
  await scheduled.shift()();
  assert.ok(calls.some(([op]) => op === 'probe'));
  assert.equal(coordinator.state.status, 'failed');
  assert.match(coordinator.state.detail, /another extension/);
});

test('repair pins a configured gallery release and rejects stale or non-local requests', async (t) => {
  const { service, row, repair, scheduled, calls, id, version } = repairSetup(t, 'gallery');
  assert.equal(row().repairable, true);
  await assert.rejects(service.repairExtension(id, 'linux-x64', version), /Invalid extension selection/);
  await assert.rejects(service.repairExtension('../bad', 'win32-x64', version), /Invalid extension selection/);
  await assert.rejects(service.repairExtension(id, 'win32-x64', '9.0.0'), /extension changed/);
  await repair();
  await scheduled.shift()();
  assert.deepEqual(calls, [['install', id + '@' + version], ['probe', [id]]]);
});

test('repair never substitutes a gallery download for a missing or damaged snapshot', async (t) => {
  const { row, repair, records, scheduled, importer, coordinator, calls, id, version } = repairSetup(t);
  assert.equal(row().repairable, false);
  await assert.rejects(repair(), /extension changed/);
  records.push({ id, version, file: 'missing.vsix', source: { kind: 'openvsx' } });
  importer.package = () => { throw new Error('snapshot has changed'); };
  await repair();
  await scheduled.shift()();
  assert.equal(coordinator.state.status, 'failed');
  assert.match(coordinator.state.detail, /snapshot has changed/);
  assert.ok(!calls.some(([op]) => op === 'install'));
});

test('a repair canceled while waiting cannot be applied later as an update', async (t) => {
  const { repair, scheduled, calls, coordinator } = repairSetup(t, 'gallery');
  coordinator.deps.risks = async () => ({ busy: ['tab'] });
  coordinator.deps.waitDetail = () => 'waiting';
  coordinator.deps.sleep = async () => coordinator.cancel();
  await repair();
  await scheduled.shift()();
  assert.equal(coordinator.state.status, 'none');
  assert.deepEqual(calls, []);
});

test('repair checks the folder again after waiting and verifies installation before probing', async (t) => {
  for (const alreadyFixed of [true, false]) {
    const { repair, restore, scheduled, calls, coordinator, servers } = repairSetup(t, 'gallery');
    servers.installExtension = async () => calls.push(['install']);
    await repair();
    if (alreadyFixed) restore();
    await scheduled.shift()();
    assert.equal(coordinator.state.status, 'failed');
    assert.match(coordinator.state.detail, alreadyFixed ? /extension changed/ : /Could not verify/);
    assert.equal(calls.some(([op]) => op === 'install'), !alreadyFixed);
    assert.equal(calls.some(([op]) => op === 'probe'), false);
  }
});

test('candidate keys and invalid selections cannot begin an import transaction', async () => {
  const { service, coordinator, scheduled, calls } = setup();
  for (const keys of [null, Array(101).fill('key')]) await assert.rejects(service.queueExtensionImports(keys), /Invalid extension selection/);
  await assert.rejects(service.queueExtensionImports(['expired']), /Refresh the extension list/);
  await assert.rejects(service.queueExtensionImports([]), /Select at least one/);
  for (let i = 0; i < 2001; i++) service.rememberCandidate(candidate());
  service.extensionState();
  await assert.rejects(service.queueExtensionImports(['key-1']), /Refresh the extension list/);
  assert.equal(coordinator.busy, false);
  assert.equal(scheduled.length, 0);
  assert.deepEqual(calls, []);
});

test('busy ownership and compatibility failures leave snapshots and installation alone', async () => {
  const { service, coordinator, calls } = setup();
  const { key } = service.rememberCandidate({ ...candidate(), targetPlatform: 'linux-x64' });
  await assert.rejects(service.queueExtensionImports([key]), /targets linux-x64/);
  coordinator.begin([], 'busy');
  await assert.rejects(service.queueExtensionImports([key]), /Another update is in progress/);
  assert.deepEqual(calls, []);
});

test('a staging size failure occurs before update ownership and leaves the existing installation usable', async () => {
  const { service, importer, coordinator, scheduled, calls } = setup({ localExtensions: () => [candidate('1.0.0')] });
  importer.stage = () => { throw new Error('The extension is too large.'); };
  const { key } = service.rememberCandidate(candidate());
  await assert.rejects(service.queueExtensionImports([key]), /The extension is too large/);
  assert.equal(coordinator.busy, false);
  assert.equal(coordinator.state.status, 'none');
  assert.equal(scheduled.length, 0);
  assert.deepEqual(calls, []);
});

test('a second import cannot start while a large folder is still being packed', async () => {
  const { service, importer, scheduled, coordinator } = setup();
  const stage = importer.stage;
  let finish;
  importer.stage = (item, target) => new Promise((resolve) => { finish = () => resolve(stage(item, target)); });
  const first = service.queueExtensionImports([service.rememberCandidate(candidate()).key]);
  await assert.rejects(service.queueExtensionImports([service.rememberCandidate(candidate()).key]), /Another update is in progress/);
  assert.equal(coordinator.busy, true);
  assert.equal(coordinator.canStart({}), true);
  assert.throws(() => coordinator.begin([], 'gallery'), /busy/);
  finish();
  assert.deepEqual(await first, { queued: true });
  assert.equal(scheduled.length, 1);
});

test('a later batch that fails before starting leaves its own error on the card', async () => {
  const { service, scheduled, coordinator } = setup({ startUpdate: async () => { throw new Error('release changed'); } });
  const items = [{ kind: 'openvsx', id: 'a.b' }];
  await service.queueExtensionImports([service.rememberCandidate(candidate()).key], 'win32-x64', items);
  await scheduled.shift()();
  assert.deepEqual(coordinator.state, { status: 'failed', items, detail: 'release changed', completed: [
    { kind: 'import', id: 'openai.chatgpt', name: 'Codex', from: '', to: '2.0.0', target: 'win32-x64' },
  ] });
  assert.equal(coordinator.busy, false);
});

test('a failed packing releases the import for the next attempt', async () => {
  const { service, importer, coordinator } = setup();
  const stage = importer.stage;
  importer.stage = async () => { throw new Error('The extension archive is too large.'); };
  await assert.rejects(service.queueExtensionImports([service.rememberCandidate(candidate()).key]), /too large/);
  importer.stage = stage;
  assert.deepEqual(await service.queueExtensionImports([service.rememberCandidate(candidate()).key]), { queued: true });
  assert.equal(coordinator.busy, true);
});

test('local imports stage the existing install, probe before committing, then run gallery follow-up', async () => {
  const { service, calls, scheduled, coordinator } = setup({ localExtensions: () => [candidate('1.0.0')] });
  const { key } = service.rememberCandidate(candidate());
  const gallery = [{ kind: 'extension', id: 'anthropic.claude-code', from: '1', to: '2' }];
  assert.deepEqual(await service.queueExtensionImports([key], 'win32-x64', gallery), { queued: true });
  assert.equal(coordinator.busy, true);
  assert.deepEqual(calls.map(([kind]) => kind), ['stage', 'stage']);
  await scheduled.shift()();
  assert.deepEqual(calls.map(([kind]) => kind), ['stage', 'stage', 'install', 'probe', 'commit', 'refresh', 'report', 'follow-up']);
  const committed = calls.find(([kind]) => kind === 'commit');
  assert.equal(committed[3][0].version, '1.0.0');
  assert.equal(coordinator.busy, false);
  assert.deepEqual(coordinator.state.items, gallery);
});

// A Codex import while tab 'busy' runs Claude work, which the coordinator may leave running. The
// extensions folder is a real one, and installing works as in code-server: the new version takes
// the place of every listed version of the extension, the one it replaces is marked obsolete, and
// its own mark goes (code-server 4.145.2 did all of this when tried).
function codexBatch(t, overrides = {}) {
  const dir = tempDir(t);
  const obsolete = path.join(dir, '.obsolete');
  const readObsolete = () => (fs.existsSync(obsolete) ? JSON.parse(fs.readFileSync(obsolete, 'utf8')) : {});
  const listed = () => JSON.parse(fs.readFileSync(path.join(dir, 'extensions.json'), 'utf8')).map((entry) => entry.version);
  const activate = (version) => {
    fs.mkdirSync(path.join(dir, `openai.chatgpt-${version}`), { recursive: true });
    fs.writeFileSync(path.join(dir, 'extensions.json'),
      JSON.stringify([{ identifier: { id: 'openai.chatgpt' }, version, relativeLocation: `openai.chatgpt-${version}` }]));
  };
  activate('1.0.0');
  const context = setup({ localExtensions: () => [candidate('1.0.0')], ...overrides });
  const { coordinator, calls, config, servers } = context;
  config.resolvedExtensionsDir = dir;
  servers.installExtension = async (file) => {
    calls.push(['install', file]);
    const [active] = listed();
    const version = file === 'snapshot/old.vsix' ? '1.0.0' : '2.0.0';
    const marks = { ...readObsolete(), [`openai.chatgpt-${active}-win32-x64`]: true };
    delete marks[`openai.chatgpt-${version}-win32-x64`];
    fs.writeFileSync(obsolete, JSON.stringify(marks));
    activate(version);
  };
  const tab = { id: 'busy', name: 'Busy', server: 'running' };
  let busy = true;
  Object.assign(coordinator.deps, {
    tabs: () => new Map([[tab.id, tab]]),
    risks: async (scope) => {
      calls.push(['risks', scope?.agent || 'all']);
      return scope ? { busy: [], deferrable: [tab] } : { busy: busy ? [tab.name] : [], busyTabs: busy ? [tab] : [] };
    },
    sleep: async () => { busy = false; },
    pause: (each) => { calls.push(['pause', each.id]); each.server = 'stopped'; },
    start: async (each) => { calls.push(['start', each.id]); each.server = 'running'; },
    restartDetail: () => 'restart', settleDetail: () => 'settle',
  });
  return { ...context, readObsolete, listed };
}

test('a Codex batch leaves a tab busy with other work on the old version, kept on disk until it restarts', async (t) => {
  let atProbe;
  const context = codexBatch(t, { probeInstance: async () => {
    context.calls.push(['probe']);
    atProbe = { listed: context.listed(), obsolete: context.readObsolete() };
  } });
  const { service, calls, scheduled, coordinator, readObsolete, listed } = context;
  const { key } = service.rememberCandidate(candidate());
  await service.queueExtensionImports([key], 'win32-x64');
  await scheduled.shift()();
  assert.deepEqual(calls.filter(([kind]) => ['risks', 'pause', 'install', 'probe', 'start'].includes(kind)).map((call) => call.join(' ')),
    ['risks codex', 'install snapshot/2.0.0.vsix', 'probe', 'risks all', 'risks all', 'pause busy', 'start busy']);
  // The probe's code-server runs 2.0.0 and deletes nothing. Once the tab has restarted, 1.0.0 goes.
  assert.deepEqual(atProbe, { listed: ['2.0.0', '1.0.0'], obsolete: {} });
  assert.deepEqual(listed(), ['2.0.0']);
  assert.deepEqual(readObsolete(), { 'openai.chatgpt-1.0.0-win32-x64': true });
  assert.equal(coordinator.state.status, 'done');
});

test('a Codex batch that goes back stops the busy tab first, and does not mark the version it goes back to', async (t) => {
  const context = codexBatch(t, { probeInstance: async () => { throw new Error('probe failed'); } });
  const { service, records, calls, scheduled, coordinator, readObsolete, listed } = context;
  records.push({ ...candidate('1.0.0'), file: 'snapshot/old.vsix', source: { kind: 'vscode' } });
  const { key } = service.rememberCandidate(candidate());
  await service.queueExtensionImports([key], 'win32-x64');
  await scheduled.shift()();
  assert.deepEqual(calls.filter(([kind]) => ['pause', 'install', 'start'].includes(kind)).map((call) => call.join(' ')),
    ['install snapshot/2.0.0.vsix', 'pause busy', 'install snapshot/old.vsix', 'start busy']);
  assert.equal(coordinator.state.status, 'failed');
  assert.deepEqual(listed(), ['1.0.0']);
  assert.deepEqual(readObsolete(), { 'openai.chatgpt-2.0.0-win32-x64': true });
});

test('a Codex batch that goes back to an older version waits for every busy tab', async (t) => {
  const context = codexBatch(t, { localExtensions: () => [candidate('3.0.0')] });
  const { service, calls, scheduled } = context;
  const { key } = service.rememberCandidate(candidate());
  await service.queueExtensionImports([key], 'win32-x64');
  await scheduled.shift()();
  assert.deepEqual(calls.filter(([kind]) => kind === 'risks').map((call) => call.join(' ')), ['risks all']);
});

test('a failed local probe restores the previous snapshot and never starts a gallery follow-up', async () => {
  const { service, records, calls, scheduled, coordinator } = setup({
    probeInstance: async () => { throw new Error('probe failed'); },
  });
  records.push({ ...candidate('1.0.0'), file: 'snapshot/old.vsix', source: { kind: 'vscode' } });
  const { key } = service.rememberCandidate(candidate());
  await service.queueExtensionImports([key], 'win32-x64', [{ kind: 'extension' }]);
  await scheduled.shift()();
  assert.deepEqual(calls.filter(([kind]) => kind === 'install'), [['install', 'snapshot/2.0.0.vsix'], ['install', 'snapshot/old.vsix']]);
  assert.equal(coordinator.state.status, 'failed');
  assert.equal(coordinator.state.detail, 'probe failed. The previous versions stay.');
  assert.equal(calls.some(([kind]) => ['commit', 'refresh', 'follow-up'].includes(kind)), false);
});

test('unused snapshots are pruned once a batch ends or its staging fails, never during a batch', async () => {
  for (const probeInstance of [async () => {}, async () => { throw new Error('probe failed'); }]) {
    const lines = [];
    const { service, scheduled, prunes } = setup({ probeInstance, log: (line) => lines.push(line) });
    await service.queueExtensionImports([service.rememberCandidate(candidate()).key]);
    service.pruneSnapshots();
    assert.deepEqual(prunes, []);
    await scheduled.shift()();
    assert.deepEqual(prunes, [false]);
    assert.deepEqual(lines, ['removed 1 unused snapshot(s)']);
  }
  const { service, importer, prunes } = setup();
  importer.stage = async () => { throw new Error('The extension archive is too large.'); };
  await assert.rejects(service.queueExtensionImports([service.rememberCandidate(candidate()).key]), /too large/);
  assert.deepEqual(prunes, [false]);
});

test('a failed restoration after a failed probe does not claim that the previous versions stay', async () => {
  const { service, records, scheduled, coordinator, servers } = setup({
    probeInstance: async () => { throw new Error('probe failed'); },
  });
  servers.installExtension = async (file) => { if (file === 'snapshot/old.vsix') throw new Error('cannot reinstall'); };
  records.push({ ...candidate('1.0.0'), file: 'snapshot/old.vsix', source: { kind: 'vscode' } });
  await service.queueExtensionImports([service.rememberCandidate(candidate()).key]);
  await scheduled.shift()();
  assert.equal(coordinator.state.status, 'failed');
  assert.match(coordinator.state.detail, /^probe failed\. Restoration failed: cannot reinstall$/);
});

test('Linux imports commit prepared snapshots without installing or probing the local server', async () => {
  const { service, calls, scheduled, coordinator } = setup();
  const { key } = service.rememberCandidate({ ...candidate(), targetPlatform: 'linux-x64' });
  await service.queueExtensionImports([key], 'linux-x64');
  await scheduled.shift()();
  assert.deepEqual(calls.map(([kind]) => kind), ['stage', 'commit', 'refresh']);
  assert.equal(coordinator.state.status, 'done');
  assert.match(coordinator.state.detail, /matching WSL tabs/);
});

test('Linux staging runs after commit and leaves a failed install available for retry', async () => {
  const manager = { distro: 'Ubuntu', stageSnapshots: async (target, notify) => {
    calls.push(['staging', target]);
    notify({ phase: 'install', index: 0, queue: ['acme.snapshot'] });
    assert.match(coordinator.state.detail, /acme.snapshot/);
    throw new Error('offline');
  } };
  const { service, calls, scheduled, coordinator } = setup({ wslServers: new Map([['ubuntu', manager]]),
    log: (text) => { if (text.includes('offline')) calls.push(['retry']); } });
  const { key } = service.rememberCandidate({ ...candidate(), targetPlatform: 'linux-x64' });
  await service.queueExtensionImports([key], 'linux-x64');
  await scheduled.shift()();
  assert.deepEqual(calls.map(([kind]) => kind), ['stage', 'commit', 'staging', 'retry', 'refresh']);
  assert.equal(calls[2][1], 'linux-x64');
  assert.equal(coordinator.state.status, 'done');
});

test('rollback preserves snapshot source and takes the same staging and update path', async () => {
  const old = { ...candidate('1.0.0'), file: 'snapshot/old.vsix', source: { kind: 'vscode', root: 'desktop' } };
  const { service, records, importer, scheduled } = setup({ readVsix: () => ({ ...candidate('1.0.0'), kind: 'vsix' }) });
  records.push({ ...candidate(), file: 'snapshot/new.vsix', source: { kind: 'vscode' }, previous: old });
  let staged;
  const stage = importer.stage;
  importer.stage = (item, target) => { staged = item; return stage(item, target); };
  assert.deepEqual(await service.rollbackExtension('openai.chatgpt', 'win32-x64'), { queued: true });
  assert.deepEqual(staged.snapshotSource, old.source);
  assert.equal(scheduled.length, 1);
  await assert.rejects(service.rollbackExtension('missing', 'win32-x64'), /No previous version/);
});

test('rollback stops if an update changed the restore point during verification', async () => {
  const { service, records, importer, scheduled } = setup({ readVsix: async () => candidate('1.0.0') });
  const previous = { ...candidate('1.0.0'), file: 'snapshot/old.vsix', source: { kind: 'vscode' } };
  records.push({ ...candidate(), previous });
  importer.package = async () => {
    records[0].previous = { ...previous, file: 'snapshot/replaced.vsix' };
    return previous.file;
  };
  await assert.rejects(service.rollbackExtension(previous.id, 'win32-x64'), /extension changed/);
  assert.equal(scheduled.length, 0);
});

function resolveSpecs(service) {
  return Promise.all(service.extensionSpecs().map((spec) => typeof spec === 'string' ? spec : spec.resolve()));
}

test('listing the selected snapshots leaves verification to the installer', async () => {
  const { service, importer, records } = setup();
  records.push({ ...candidate(), file: 'snapshot/codex.vsix', source: { kind: 'vscode' } });
  let checks = 0;
  importer.package = async (record) => { checks++; return record.file; };
  const [spec] = service.extensionSpecs();
  assert.equal(spec.id, records[0].id);
  assert.equal(spec.version, records[0].version);
  assert.equal(checks, 0);
  assert.equal(await spec.resolve(), records[0].file);
  assert.equal(checks, 1);
});

test('extension specs retain imported sources and the helper without agent gallery fallbacks', async () => {
  const { service, records, config } = setup();
  records.push({ ...candidate(), file: 'snapshot/codex.vsix', source: { kind: 'vscode' } });
  assert.deepEqual(await resolveSpecs(service), ['snapshot/codex.vsix', 'helper.vsix']);
  config.agents = ['claude'];
  assert.deepEqual(await resolveSpecs(service), ['helper.vsix']);
});

test('the rest of an agent extension pack is left out with it, whether imported on its own or bundled from Open VSX', async () => {
  const { service, records, config } = setup();
  records.push(
    { ...candidate(), file: 'snapshot/codex.vsix', source: { kind: 'vscode' } },
    { id: 'openai.codex-audio', name: 'Codex Audio', version: '2.0.0', file: 'snapshot/audio.vsix', source: { kind: 'vscode' } },
    { id: 'acme.member', name: 'Member', version: '1.0.0', file: 'snapshot/member.vsix', source: { kind: 'openvsx' } },
    { id: 'acme.tool', name: 'Tool', version: '1.0.0', file: 'snapshot/tool.vsix', source: { kind: 'vscode' } },
  );
  records[0].bundled = ['acme.member'];
  assert.deepEqual(await resolveSpecs(service), ['snapshot/codex.vsix', 'snapshot/member.vsix', 'snapshot/tool.vsix', 'helper.vsix']);
  config.agents = ['claude'];
  assert.deepEqual(await resolveSpecs(service), ['snapshot/tool.vsix', 'helper.vsix']);
});

test('updates are offered only for what the tabs install', () => {
  const { service, records, config } = setup();
  records.push({ ...candidate(), file: 'snapshot/codex.vsix', source: { kind: 'vscode' } });
  const items = [
    { kind: 'import', id: 'openai.chatgpt', target: 'win32-x64' },
    { kind: 'import', id: 'openai.codex-audio', target: 'win32-x64' },
    { kind: 'openvsx', id: 'openai.chatgpt', target: 'linux-x64' },
    { kind: 'import', id: 'acme.tool', target: 'win32-x64' },
    { kind: 'extension', id: 'anthropic.claude-code' },
    { kind: 'code-server', id: 'code-server' },
  ];
  assert.deepEqual(items.filter(service.offered), items.filter((item) => item.id !== 'openai.codex-audio'));
  config.agents = ['claude'];
  assert.deepEqual(items.filter(service.offered).map((item) => item.id), ['acme.tool', 'anthropic.claude-code', 'code-server']);
  config.agents = ['codex'];
  assert.deepEqual(items.filter(service.offered).map((item) => item.id), ['openai.chatgpt', 'openai.chatgpt', 'acme.tool', 'code-server']);
});

test('extension state distinguishes active local installs, prepared snapshots, and source read errors', () => {
  const { service, records } = setup({
    localExtensions: () => [candidate('1.0.0')],
    discoverDesktop: () => [candidate(), candidate(), { error: 'source unavailable' }],
    checkError: () => 'update check failed',
  });
  const local = service.extensionState();
  assert.equal(local.candidates.length, 1);
  assert.equal(local.rows.find((item) => item.id === 'openai.chatgpt').active, 'existing');
  assert.deepEqual(local.errors, ['source unavailable', 'update check failed']);
  records.push({ ...candidate(), file: 'snapshot/codex.vsix', source: { kind: 'vscode' } });
  const linux = service.extensionState('linux-x64');
  assert.equal(linux.rows.find((item) => item.id === 'openai.chatgpt').prepared, true);
  assert.deepEqual(linux.targets, ['win32-x64', 'linux-x64', 'linux-arm64']);
});

// ---- Open VSX releases as snapshots (#54)

const release = (id, version, bundled = []) => ({ kind: 'openvsx', id, name: id, version, targetPlatform: 'win32-x64',
  download: `https://cdn.example/${id}-${version}.vsix`, sha256: `https://cdn.example/${id}-${version}.sha256`, bundled, page: `https://open-vsx.org/extension/${id.replace('.', '/')}` });

function fakeOpenVsx({ latest = {}, versions = {}, fail = null } = {}) {
  const asked = [];
  return {
    asked,
    latestRelease: async (id) => { asked.push(['latest', id]); if (fail === id) throw new Error(`${id}: HTTP 503`); return latest[id] || null; },
    releaseOf: async (id, version) => { asked.push(['of', id, version]); return versions[`${id}@${version}`] || null; },
    download: async (item, _file, { onProgress }) => {
      asked.push(['download', item.id, item.version]);
      if (fail === `download ${item.id}`) throw new Error('connection reset');
      onProgress(100, 381);
    },
  };
}

// A store whose stage downloads Open VSX releases through the given download, as the real one does.
function openVsxSetup(options = {}) {
  const lines = [];
  let clock = 0;
  const context = setup({
    validateBatch: () => {}, now: () => (clock += 5000), log: (line) => lines.push(line), ...options,
  });
  // The fake clock starts in 1970: tests of the minimum release age set their own.
  context.config.minimumReleaseAge = { default: 0 };
  context.importer.stage = async (item, _target, { download } = {}) => {
    if (item.kind === 'openvsx') await download(item, `snapshot/${item.id}-${item.version}.vsix`);
    context.calls.push(['stage', item.id, item.version]);
    return { id: item.id, name: item.name, version: item.version, targetPlatform: item.targetPlatform, file: `snapshot/${item.id}-${item.version}.vsix`,
      source: item.snapshotSource || { kind: item.kind }, ...(item.bundled?.length ? { bundled: item.bundled } : {}) };
  };
  context.importer.stageChecked = async (...args) => {
    const record = await context.importer.stage(...args);
    return { record, checked: args[0] };
  };
  const details = [];
  const report = context.coordinator.report.bind(context.coordinator);
  context.coordinator.report = (state) => { if (state.detail) details.push(state.detail); report(state); };
  return { ...context, details, lines };
}

test('switching to Open VSX and importing the installed version keep its folder', async () => {
  for (const source of ['openvsx', 'vscode']) {
    const openVsx = fakeOpenVsx({ latest: { 'openai.chatgpt': release('openai.chatgpt', '2.0.0') } });
    const { service, calls, scheduled, coordinator } = openVsxSetup({ openVsx, localExtensions: () => [candidate()] });
    if (source === 'openvsx') await service.useOpenVsx('openai.chatgpt');
    else await service.queueExtensionImports([service.rememberCandidate(candidate()).key]);
    await scheduled.shift()();
    assert.equal(coordinator.state.status, 'done');
    assert.deepEqual(calls.filter(([op]) => ['install', 'uninstall'].includes(op)), []);
    assert.deepEqual(calls.find(([op]) => op === 'probe')[1], ['openai.chatgpt']);
    assert.equal(calls.find(([op]) => op === 'commit')[2][0].source.kind, source);
  }
});

test('a different build of the same version is still installed', async () => {
  const { service, calls, scheduled, importer } = setup({ localExtensions: () => [candidate()] });
  importer.matchesInstalled = async () => false;
  await service.queueExtensionImports([service.rememberCandidate(candidate()).key]);
  await scheduled.shift()();
  assert.deepEqual(calls.filter(([op]) => op === 'install'), [['install', 'snapshot/2.0.0.vsix']]);
});

test('a failed mixed batch leaves the unchanged extension alone during rollback', async () => {
  const { service, calls, scheduled, coordinator } = setup({
    localExtensions: () => [candidate()],
    probeInstance: async () => { throw new Error('probe failed'); },
  });
  const extra = { ...candidate('3.0.0'), id: 'acme.extra' };
  await service.queueExtensionImports([candidate(), extra].map((item) => service.rememberCandidate(item).key));
  await scheduled.shift()();
  assert.equal(coordinator.state.status, 'failed');
  assert.deepEqual(calls.filter(([op]) => ['install', 'uninstall', 'commit'].includes(op)),
    [['install', 'snapshot/3.0.0.vsix'], ['uninstall', 'acme.extra']]);
});

test('Open VSX releases come with their pack members at the same version, download in the preparation, and keep an import as the previous version', async () => {
  const openVsx = fakeOpenVsx({
    latest: { 'openai.chatgpt': release('openai.chatgpt', '26.1106.51428', ['acme.audio']) },
    versions: { 'acme.audio@26.1106.51428': release('acme.audio', '26.1106.51428') },
  });
  const { service, calls, scheduled, records, coordinator, details, prunes } = openVsxSetup({ openVsx });
  const imported = { id: 'openai.chatgpt', name: 'Codex', version: '26.1021.22027', file: 'snapshot/imported.vsix', source: { kind: 'vscode' } };
  records.push(imported);
  assert.deepEqual(await service.useOpenVsx('OpenAI.chatgpt'), { queued: true });
  // Looked up before the update began, so that a missing release reaches the dialog.
  assert.deepEqual(coordinator.state.items.map((item) => `${item.id} ${item.to}`), ['acme.audio 26.1106.51428', 'openai.chatgpt 26.1106.51428']);
  assert.equal(calls.length, 0);
  await scheduled.shift()();
  assert.deepEqual(openVsx.asked, [
    ['latest', 'openai.chatgpt'], ['of', 'acme.audio', '26.1106.51428'],
    ['download', 'acme.audio', '26.1106.51428'], ['download', 'openai.chatgpt', '26.1106.51428'],
  ]);
  assert.ok(details.includes('Downloading openai.chatgpt 26.1106.51428 from Open VSX… 100 / 381 MB'));
  assert.deepEqual(calls.filter(([kind]) => kind === 'install').map(([, file]) => file), ['snapshot/acme.audio-26.1106.51428.vsix', 'snapshot/openai.chatgpt-26.1106.51428.vsix']);
  const [, target, next, previous] = calls.find(([kind]) => kind === 'commit');
  assert.equal(target, 'win32-x64');
  assert.deepEqual(next.map((record) => [record.id, record.source.kind, record.bundled]), [['acme.audio', 'openvsx', undefined], ['openai.chatgpt', 'openvsx', ['acme.audio']]]);
  assert.deepEqual(previous, [imported]);
  assert.equal(coordinator.state.status, 'done');
  assert.deepEqual(prunes, [false]);
});

test('a pack member missing at the pack version comes at its newest release, and one missing altogether stops before the update', async () => {
  const pack = release('acme.pack', '2.0.0', ['acme.member']);
  const later = openVsxSetup({ openVsx: fakeOpenVsx({ latest: { 'acme.pack': pack, 'acme.member': release('acme.member', '1.5.0') } }) });
  await later.service.useOpenVsx(['acme.pack']);
  assert.deepEqual(later.coordinator.state.items.map((item) => `${item.id} ${item.to}`), ['acme.member 1.5.0', 'acme.pack 2.0.0']);
  for (const latest of [{ 'acme.pack': pack }, {}]) {
    const { service, coordinator, scheduled } = openVsxSetup({ openVsx: fakeOpenVsx({ latest }) });
    await assert.rejects(service.useOpenVsx(['acme.pack']), /Open VSX has no release of acme\.(member, which acme\.pack includes|pack for win32-x64)/);
    assert.equal(coordinator.busy, false);
    assert.equal(scheduled.length, 0);
  }
  const { service } = openVsxSetup({ openVsx: fakeOpenVsx() });
  for (const ids of [[], ['../evil'], 'not an id', Array(21).fill('acme.pack')]) await assert.rejects(service.useOpenVsx(ids), /Invalid extension selection/);
  await assert.rejects(service.useOpenVsx(['acme.pack'], 'plan9-x64'), /Unsupported extension target/);
  await assert.rejects(setup().service.useOpenVsx(['acme.pack']), /not available/);
});

test('a download that fails in the preparation changes nothing and leaves no snapshot behind', async () => {
  const openVsx = fakeOpenVsx({ latest: { 'openai.chatgpt': release('openai.chatgpt', '26.1106.51428') }, fail: 'download openai.chatgpt' });
  const { service, calls, scheduled, coordinator, prunes } = openVsxSetup({ openVsx });
  await service.useOpenVsx(['openai.chatgpt']);
  await scheduled.shift()();
  assert.equal(coordinator.state.status, 'failed');
  assert.equal(coordinator.state.retryTarget, undefined);
  assert.equal(coordinator.state.detail, 'connection reset. The previous versions stay.');
  assert.equal(calls.some(([kind]) => ['install', 'commit'].includes(kind)), false);
  assert.deepEqual(prunes, [false]);
});

test('updates are looked up on Open VSX for the records taken from there, without their pack members', async () => {
  const openVsx = fakeOpenVsx({ latest: { 'openai.chatgpt': release('openai.chatgpt', '26.1106.51428'), 'acme.same': release('acme.same', '1.0.0') }, fail: 'acme.down' });
  const { service, records } = openVsxSetup({ openVsx });
  records.push(
    { id: 'openai.chatgpt', name: 'Codex', version: '26.1021.22027', source: { kind: 'openvsx' }, bundled: ['openai.codex-audio'] },
    { id: 'openai.codex-audio', name: 'Codex Audio', version: '26.1021.22027', source: { kind: 'openvsx' } },
    { id: 'acme.same', name: 'Same', version: '1.0.0', source: { kind: 'openvsx' } },
    { id: 'acme.down', name: 'Down', version: '1.0.0', source: { kind: 'openvsx' } },
    { id: 'acme.desktop', name: 'Desktop', version: '1.0.0', source: { kind: 'vscode' } },
  );
  const { updates, errors } = await service.openVsxUpdates();
  assert.deepEqual(updates, [{ kind: 'openvsx', id: 'openai.chatgpt', name: 'Codex', from: '26.1021.22027', to: '26.1106.51428', target: 'win32-x64' }]);
  assert.deepEqual(errors, ['acme.down: HTTP 503']);
  assert.deepEqual(openVsx.asked.map(([, id]) => id), ['openai.chatgpt', 'acme.same', 'acme.down']);
  assert.deepEqual(await setup().service.openVsxUpdates(), { updates: [], errors: [] });
});

test('Open VSX is not asked about the snapshots of an agent that agents leaves out', async () => {
  const openVsx = fakeOpenVsx({ latest: { 'openai.chatgpt': release('openai.chatgpt', '26.1106.51428'), 'acme.same': release('acme.same', '1.1.0') } });
  const { service, records, config } = openVsxSetup({ openVsx });
  config.agents = ['claude'];
  records.push(
    { id: 'openai.chatgpt', name: 'Codex', version: '26.1021.22027', source: { kind: 'openvsx' }, bundled: ['openai.codex-audio'] },
    { id: 'openai.codex-audio', name: 'Codex Audio', version: '26.1021.22027', source: { kind: 'openvsx' } },
    { id: 'acme.same', name: 'Same', version: '1.0.0', source: { kind: 'openvsx' } },
  );
  const { updates } = await service.openVsxUpdates();
  assert.deepEqual(updates.map((item) => `${item.id} ${item.to}`), ['acme.same 1.1.0']);
  assert.deepEqual(openVsx.asked.map(([, id]) => id), ['acme.same']);
});

for (const kind of ['openvsx', 'vscode']) test(`restoring Codex from ${kind} skips Audio and preserves its recorded source`, async () => {
  const { service, records, scheduled, calls } = openVsxSetup({
    openVsx: fakeOpenVsx(),
    readVsix: (file) => ({ ...candidate(file.includes('audio') ? '1.0.0' : '2.0.0'), id: file.includes('audio') ? 'openai.codex-audio' : 'openai.chatgpt', kind: 'vsix', location: file }),
  });
  records.push(
    { id: 'openai.chatgpt', version: '3.0.0', file: 'snapshot/codex-3.vsix', source: { kind },
      ...(kind === 'openvsx' ? { bundled: ['openai.codex-audio'] } : {}),
      previous: { id: 'openai.chatgpt', version: '2.0.0', file: 'snapshot/codex-2.vsix', source: { kind: 'vscode', location: 'desktop' } } },
    { id: 'openai.codex-audio', version: '3.0.0', file: 'snapshot/audio-3.vsix', source: { kind },
      previous: { id: 'openai.codex-audio', version: '1.0.0', file: 'snapshot/audio-1.vsix', source: { kind: 'openvsx' } } },
  );
  await assert.rejects(service.rollbackExtension('openai.codex-audio', 'win32-x64'), /comes with/);
  assert.deepEqual(await service.rollbackExtension('openai.chatgpt', 'win32-x64'), { queued: true });
  await scheduled.shift()();
  const [, , next] = calls.find(([kind]) => kind === 'commit');
  assert.deepEqual(next.map((record) => [record.id, record.version, record.source.kind]), [['openai.chatgpt', '2.0.0', 'vscode']]);
});

test('settings can open before the VS Code engine version is readable', () => {
  const { service } = setup({ discoverDesktop: () => [candidate()], vscodeVersion: () => { throw new Error('not ready'); } });
  const data = service.extensionState();
  assert.deepEqual(data.errors, ['not ready']);
  assert.equal(data.rows.find((row) => row.id === 'openai.chatgpt').desktop, null);
});

test('compare the newest compatible VS Code build and use its precise import key', async () => {
  const desktop = [
    candidate('2.0.0'),
    { ...candidate('3.0.0'), location: 'desktop/other', targetPlatform: 'linux-x64' },
    { ...candidate('3.0.0'), location: 'insiders/codex' },
    { ...candidate('4.0.0'), location: 'future/codex', engine: '^2.0.0' },
  ];
  const { service, records, scheduled, calls } = setup({ discoverDesktop: () => desktop });
  records.push({ ...candidate('1.0.0'), file: 'snapshot/one.vsix', source: { kind: 'vscode' }, previous: { version: '0.8.0', source: { kind: 'openvsx' } } });
  const row = (target) => service.extensionState(target).rows.find((item) => item.id === 'openai.chatgpt');
  const local = row();
  assert.equal(local.desktop.location, 'insiders/codex');
  assert.equal(local.active, 'vscode');
  assert.equal(local.desktopNewer, true);
  assert.equal(local.previous, '0.8.0');
  assert.equal(local.previousSource, 'openvsx');
  assert.equal(row('linux-x64').desktop.location, 'desktop/other');
  assert.equal(row('linux-arm64').desktop, null);
  await service.queueExtensionImports([local.desktop.key]);
  await scheduled.shift()();
  assert.equal(calls.find(([kind]) => kind === 'commit')[2][0].source.location, 'insiders/codex');
});

test('a snapshot of an existing install does not claim to be a VS Code import', () => {
  const { service, records } = setup();
  records.push({ ...candidate(), source: { kind: 'vscode', root: 'desktop' },
    previous: { version: '1.0.0', source: { kind: 'vscode', root: null } } });
  const row = service.extensionState().rows.find((item) => item.id === 'openai.chatgpt');
  assert.equal(row.active, 'vscode');
  assert.equal(row.previousSource, 'existing');
});

test('an explicit comparison caches Open VSX per target without changing the update source', async () => {
  const id = 'openai.chatgpt';
  const latest = { [id]: release(id, '2.0.0') };
  const openVsx = fakeOpenVsx({ latest });
  const { service, records, scheduled } = openVsxSetup({ openVsx });
  records.push({ ...candidate(), source: { kind: 'vscode' }, previous: { version: '1.0.0' } });
  const row = (target) => service.extensionState(target).rows.find((item) => item.id === id);
  assert.equal(row().release, undefined);
  await service.openVsxUpdates();
  assert.deepEqual(openVsx.asked, []);
  assert.deepEqual(await service.openVsxUpdates('win32-x64', true), { updates: [], errors: [] });
  assert.equal(row().release, '2.0.0');
  assert.equal(row().canTake, true);
  assert.equal(row('linux-x64').release, undefined);
  assert.deepEqual(openVsx.asked, [['latest', 'anthropic.claude-code'], ['latest', id]]);
  latest[id] = release(id, '3.0.0');
  await service.openVsxUpdates('linux-x64', true);
  assert.equal(row('linux-x64').release, '3.0.0');
  assert.equal(row().release, '2.0.0');
  await assert.rejects(service.useOpenVsx([id], 'win32-x64', [], '2.0.0'), /release changed/);
  await assert.rejects(service.rollbackExtension(id, 'win32-x64', '0.1.0'), /extension changed/);
  assert.equal(scheduled.length, 0);
  delete latest[id];
  await service.openVsxUpdates('win32-x64', true);
  assert.equal(row().release, null);
  assert.equal(row().canTake, false);
});

test('the gallery keeps its update route and prepared snapshots offer newer releases', async () => {
  const id = 'openai.chatgpt';
  const { service, records, coordinator, config } = setup({
    localExtensions: () => [{ ...candidate(), id: 'acme.tool' }],
    openVsx: fakeOpenVsx({ latest: { [id]: release(id, '3.0.0') } }),
  });
  config.resolvedExtensions.unshift('acme.tool');
  coordinator.report({ status: 'available', items: [{ kind: 'extension', id: 'Acme.tool', to: '2.2.0' }] });
  const gallery = service.extensionState().rows[0];
  assert.deepEqual([gallery.active, gallery.release, gallery.releaseNewer, gallery.canTake], ['openvsx', '2.2.0', true, false]);
  records.push({ ...candidate(), source: { kind: 'openvsx' } });
  await service.openVsxUpdates('linux-x64');
  const wsl = service.extensionState('linux-x64').rows.find((item) => item.id === id);
  assert.deepEqual([wsl.prepared, wsl.release, wsl.releaseNewer, wsl.canTake], [true, '3.0.0', true, true]);
});

test('a pack member follows its pack: it has no actions of its own, and neither restoring nor taking it alone is allowed', async () => {
  const { service, records } = setup({ openVsx: fakeOpenVsx() });
  records.push(
    { id: 'openai.chatgpt', name: 'Codex', version: '2', source: { kind: 'openvsx' }, bundled: ['openai.codex-audio'], previous: { id: 'openai.chatgpt', version: '1', source: { kind: 'openvsx' } } },
    { id: 'openai.codex-audio', name: 'Codex Audio', version: '2', source: { kind: 'openvsx' }, previous: { id: 'openai.codex-audio', version: '1', source: { kind: 'openvsx' } } },
  );
  for (const target of ['win32-x64', 'linux-x64']) {
    const audio = service.extensionState(target).rows.find((row) => row.id === 'openai.codex-audio');
    assert.deepEqual(audio.pack, { id: 'openai.chatgpt', name: 'Codex', version: '2' });
    assert.deepEqual([audio.previous, audio.canTake, audio.desktop], ['', false, null]);
  }
  await assert.rejects(service.rollbackExtension('openai.codex-audio', 'win32-x64'), /Codex Audio comes with Codex\. Restore Codex instead/);
  await assert.rejects(service.useOpenVsx(['openai.codex-audio']), /The extension changed/);
});

// Real packages and registry, with a local file standing in for the Open VSX download.
async function migration(t, id) {
  const root = tempDir(t);
  const target = 'win32-x64';
  const store = new ExtensionImports(path.join(root, 'state'));
  const [publisher, name] = id.split('.');
  function folder(version) {
    const dir = path.join(root, version);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ publisher, name, version, engines: { vscode: '^1.90.0' } }));
    fs.writeFileSync(path.join(dir, 'index.js'), version);
    return readFolder(dir, target);
  }
  const old = folder('1.0.0');
  const next = folder('2.0.0');
  const archive = await new ExtensionImports(path.join(root, 'remote')).stage(next, target);
  const downloads = [];
  const installed = [];
  const openVsx = fakeOpenVsx({ latest: { [id]: release(id, next.version) } });
  openVsx.download = async (item, file) => {
    downloads.push(item.version);
    await fs.promises.copyFile(archive.file, file);
  };
  let active = { ...old, installSource: 'gallery' };
  let failChat = false;
  const context = setup({
    extensionImports: store, openVsx, localExtensions: () => [active],
    probeInstance: async (ids) => {
      assert.deepEqual(ids, [id]);
      if (failChat) throw new Error('chat did not start');
    },
  });
  context.servers.installExtension = async (file) => {
    const item = await readVsix(file);
    installed.push(item.version);
    active = item.version === old.version ? old : next;
  };
  context.config.agents = Object.keys(AGENTS);
  context.config.resolvedExtensions = Object.values(AGENTS).map(agent => agent.extension);
  const apply = async () => {
    await context.service.useOpenVsx([id], target, [], next.version);
    await runScheduled(context.scheduled);
  };
  return { ...context, store, target, old, next, installed, downloads, apply, breakChat: () => { failChat = true; } };
}

for (const { id: agent, extension, label } of Object.values(AGENTS)) {
  const id = extension.toLowerCase();

  test(`${label}: repair reuses the saved Open VSX file and preserves the fallback`, async (t) => {
    const { version, repair, records, calls, scheduled, coordinator, config } = repairSetup(t, 'vsix', {}, id);
    config.agents = [agent];
    const current = { id, version, file: 'saved.vsix', source: { kind: 'openvsx' }, previous: { version: '1.0.0' } };
    records.push(structuredClone(current));
    await repair();
    await runScheduled(scheduled);
    assert.equal(coordinator.state.status, 'done');
    assert.deepEqual(calls, [['install', 'saved.vsix'], ['probe', [id]]]);
    assert.deepEqual(records, [current]);
  });

  test(`${label}: concurrent starts share one install per target, and disabled agents do nothing`, async () => {
    for (const target of ['win32-x64', 'linux-arm64']) {
      const openVsx = fakeOpenVsx();
      const lookups = [];
      openVsx.latestRelease = async (name, platform, engine) => {
        lookups.push([name, platform, engine]);
        return { ...release(name, '2.0.0'), targetPlatform: platform };
      };
      const { service, config, calls, scheduled } = codexSetup({ setup: { openVsx } });
      config.agents = [agent === 'codex' ? 'claude' : 'codex'];
      await service.ensureAgent(agent, target);
      assert.deepEqual(lookups, []);
      config.agents = [agent];
      const both = Promise.all([service.ensureAgent(agent, target), service.ensureAgent(agent, target)]);
      if (agent === 'antigravity' && target === 'linux-arm64') {
        await both;
        assert.deepEqual(lookups, []);
        assert.deepEqual(scheduled, []);
        continue;
      }
      await runScheduled(scheduled);
      await both;
      await service.ensureAgent(agent, target);
      assert.deepEqual(lookups, [[id, target, '1.140.0']]);
      assert.deepEqual(openVsx.asked, [['download', id, '2.0.0']]);
      assert.equal(calls.some(([op]) => op === 'probe'), target === 'win32-x64');
      assert.equal(calls.some(([op]) => op === 'install'), target === 'win32-x64');
      assert.equal(calls.find(([op]) => op === 'commit')[1], target);
    }
  });

  test(`${label}: a gallery upgrade keeps a distinct offline restore across a same-version source switch`, async (t) => {
    const { service, store, target, next, installed, downloads, apply, scheduled } = await migration(t, id);
    const row = () => service.extensionState().rows.find((item) => item.id === id);
    const { updates } = await service.openVsxUpdates();
    assert.deepEqual(updates.map((item) => [item.kind, item.id, item.from, item.to]), [['openvsx', id, '1.0.0', '2.0.0']]);
    assert.deepEqual([row().active, row().release, row().canTake], ['openvsx', '2.0.0', true]);
    await apply();
    assert.deepEqual([row().version, row().previous, row().previousSource], ['2.0.0', '1.0.0', 'openvsx']);
    const saved = store.records(target)[0].previous;
    await service.queueExtensionImports([service.rememberCandidate({ ...next, root: path.dirname(next.location) }).key], target);
    await runScheduled(scheduled);
    assert.equal(row().active, 'vscode');
    assert.deepEqual(store.records(target)[0].previous, saved);
    await service.rollbackExtension(id, target, '1.0.0');
    await runScheduled(scheduled);
    assert.deepEqual(installed, ['2.0.0', '1.0.0']);
    assert.deepEqual(downloads, ['2.0.0']);
    assert.deepEqual([row().active, row().version, row().previousSource], ['openvsx', '1.0.0', 'vscode']);
  });

  test(`${label}: an unreadable gallery install stops migration before replacement`, async (t) => {
    const { old, target, installed, store, apply, coordinator } = await migration(t, id);
    fs.unlinkSync(path.join(old.location, 'package.json'));
    await apply();
    assert.equal(coordinator.state.status, 'failed');
    assert.deepEqual(installed, []);
    assert.deepEqual(store.records(target), []);
  });

  test(`${label}: a failed chat restores the local gallery copy without fetching it`, async (t) => {
    const { installed, downloads, target, store, apply, coordinator, breakChat } = await migration(t, id);
    breakChat();
    await apply();
    assert.equal(coordinator.state.status, 'failed');
    assert.match(coordinator.state.detail, /chat did not start/);
    assert.deepEqual(installed, ['2.0.0', '1.0.0']);
    assert.deepEqual(downloads, ['2.0.0']);
    const [restored] = store.records(target);
    assert.deepEqual([restored.version, restored.source.kind, restored.previous], ['1.0.0', 'openvsx', null]);
    assert.equal((await readVsix(await store.package(restored))).version, '1.0.0');
  });

  test(`${label}: an import stays locked while the other agent updates`, async () => {
    const other = agent === 'codex' ? 'anthropic.claude-code' : 'openai.chatgpt';
    for (const kind of ['vsix', 'vscode']) {
      const openVsx = fakeOpenVsx({ latest: { [other]: release(other, '2.0.0') } });
      const { service, records, config } = setup({ openVsx, localExtensions: () => [id, other].map((key) =>
        ({ ...candidate('1.0.0'), id: key, installSource: 'gallery' })) });
      config.agents = Object.keys(AGENTS);
      records.push({ id, version: '1.0.0', source: { kind } });
      await service.ensureAgent(agent);
      const { updates } = await service.openVsxUpdates();
      assert.deepEqual(openVsx.asked, [['latest', other]]);
      assert.deepEqual(updates.map((item) => item.id), [other]);
      assert.equal(service.extensionState().rows.find((item) => item.id === id).active, kind);
    }
  });
}

test('Antigravity appears in local updates only, even with a prior Linux snapshot', async () => {
  const id = 'google.google-antigravity';
  const openVsx = fakeOpenVsx();
  const { config, records, service } = setup({ openVsx });
  config.agents = ['antigravity'];
  config.resolvedExtensions = [id];
  assert.equal(service.extensionState().rows[0].name, 'Antigravity');
  await service.ensureAgent('antigravity', 'linux-x64');
  records.push({ id, version: '1.0.0', source: { kind: 'openvsx' } });
  assert.deepEqual(service.extensionState('linux-x64').rows, []);
  assert.deepEqual(service.extensionSpecs('linux-x64'), ['helper.vsix']);
  await service.openVsxUpdates('linux-x64', true);
  assert.deepEqual(openVsx.asked, []);
});

// ---- Codex from Open VSX by default (#50)

// A store whose commits become records, so that ensureCodex sees what it took.
function codexSetup(options = {}) {
  const codex = release('openai.chatgpt', '26.1106.51428', ['openai.codex-audio']);
  const openVsx = fakeOpenVsx({ latest: { 'openai.chatgpt': codex }, versions: { 'openai.codex-audio@26.1106.51428': release('openai.codex-audio', '26.1106.51428') }, ...options.openVsx });
  const context = openVsxSetup({ openVsx, sleep: async () => {}, ...options.setup });
  context.importer.commit = (target, next, previous) => {
    context.calls.push(['commit', target, next, previous]);
    for (const record of next) {
      const at = context.records.findIndex((entry) => entry.id === record.id);
      if (at >= 0) context.records.splice(at, 1);
      context.records.push({ ...record, target });
    }
  };
  return { ...context, openVsx };
}

// Runs the batch the service scheduled, once it has.
async function runScheduled(scheduled) {
  for (let i = 0; i < 50 && !scheduled.length; i++) await new Promise((resolve) => setImmediate(resolve));
  await scheduled.shift()();
}

test('Codex is taken from Open VSX only when it is enabled and the target has none, and callers share one take', async () => {
  const { service, scheduled, calls, openVsx, config, records } = codexSetup();
  config.agents = ['claude'];
  await service.ensureAgent('codex');
  assert.equal(openVsx.asked.length, 0);
  config.agents = ['claude', 'codex'];
  const first = service.ensureAgent('codex');
  const second = service.ensureAgent('codex');
  await runScheduled(scheduled);
  await Promise.all([first, second]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'commit').map(([, target, next]) => [target, next.map((record) => record.id)]), [['win32-x64', ['openai.chatgpt']]]);
  assert.equal(scheduled.length, 0);
  assert.equal(service.hasAgent('codex', 'win32-x64'), true);
  assert.ok(!openVsx.asked.some(([, id]) => id === 'openai.codex-audio'));
  assert.ok(!records.find((record) => record.id === 'openai.chatgpt').bundled?.includes('openai.codex-audio'));
  await service.ensureAgent('codex');
  assert.equal(openVsx.asked.filter(([kind]) => kind === 'latest').length, 1);
  // An imported Codex keeps its source; one installed before snapshots keeps running as it is.
  records.splice(0);
  records.push({ id: 'openai.chatgpt', version: '1', source: { kind: 'vscode' } });
  await service.ensureAgent('codex');
  const legacy = codexSetup({ setup: { localExtensions: () => [{ id: 'openai.chatgpt', version: '1' }] } });
  await legacy.service.ensureAgent('codex');
  assert.equal(legacy.openVsx.asked.length, 0);
});

test('a failed take says why, a later call tries again, and updates on offer stay on offer after a take', async () => {
  const failing = codexSetup({ openVsx: { fail: 'download openai.chatgpt' } });
  const attempt = failing.service.ensureAgent('codex');
  await runScheduled(failing.scheduled);
  await assert.rejects(attempt, /connection reset\. The previous versions stay\./);
  const retry = failing.service.ensureAgent('codex');
  await runScheduled(failing.scheduled);
  await assert.rejects(retry, /connection reset/);
  assert.equal(failing.openVsx.asked.filter(([kind]) => kind === 'latest').length, 2);

  const { service, scheduled, coordinator } = codexSetup();
  const offered = [{ kind: 'extension', id: 'anthropic.claude-code', from: '1', to: '2' }];
  coordinator.report({ status: 'available', items: offered });
  const take = service.ensureAgent('codex');
  await runScheduled(scheduled);
  await take;
  assert.deepEqual(coordinator.state, { status: 'available', items: offered });
});

test('Codex for a WSL target is prepared without waiting for the tabs here, and another update is waited for', async () => {
  let reads = 0;
  const { service, scheduled, calls, coordinator } = codexSetup();
  coordinator.deps.risks = async () => { if (++reads > 20) throw new Error('waited for the tabs'); return { busy: ['busy tab'] }; };
  const take = service.ensureAgent('codex', 'linux-x64');
  await runScheduled(scheduled);
  await take;
  assert.equal(reads, 0);
  assert.equal(calls.some(([kind]) => ['install', 'probe'].includes(kind)), false);
  assert.deepEqual(calls.filter(([kind]) => kind === 'commit').map(([, target]) => target), ['linux-x64']);

  const waiting = codexSetup({ setup: { sleep: () => new Promise((resolve) => setImmediate(resolve)) } });
  waiting.coordinator.report({ status: 'applying', items: [] });
  const later = waiting.service.ensureAgent('codex');
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.openVsx.asked.length, 0);
  waiting.coordinator.report({ status: 'done', items: [] });
  await runScheduled(waiting.scheduled);
  await later;
  assert.equal(waiting.service.hasAgent('codex', 'win32-x64'), true);
});

test('a WSL start does not wait for Codex while another update runs, which may wait for that start', async () => {
  const { service, scheduled, coordinator, openVsx } = codexSetup({ setup: { sleep: () => new Promise((resolve) => setImmediate(resolve)) } });
  coordinator.report({ status: 'applying', items: [] });
  // Resolves at once; the take runs after the other update. A second WSL start of the same
  // target does not join that waiting take either.
  await service.ensureAgent('codex', 'linux-x64', { whenIdle: true });
  await service.ensureAgent('codex', 'linux-x64', { whenIdle: true });
  assert.equal(service.hasAgent('codex', 'linux-x64'), false);
  assert.equal(openVsx.asked.length, 0);
  coordinator.report({ status: 'done', items: [] });
  await runScheduled(scheduled);
  for (let i = 0; i < 5 && !service.hasAgent('codex', 'linux-x64'); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.hasAgent('codex', 'linux-x64'), true);
  // When nothing else runs, the start waits for the take, which does not wait for tabs.
  const idle = codexSetup();
  const take = idle.service.ensureAgent('codex', 'linux-arm64', { whenIdle: true });
  await runScheduled(idle.scheduled);
  await take;
  assert.equal(idle.service.hasAgent('codex', 'linux-arm64'), true);
});

test('existing Audio snapshots are never installed or checked for updates on local and WSL targets', async () => {
  const { service, records, openVsx, config } = codexSetup();
  config.resolvedExtensions.push('OpenAI.codex-audio');
  records.push({ id: 'openai.codex-audio', version: '1.0.0', source: { kind: 'openvsx' }, file: 'missing-audio.vsix' });
  for (const target of ['win32-x64', 'linux-x64']) {
    assert.ok(!service.extensionSpecs(target).some((spec) => typeof spec === 'object' && spec.id === 'openai.codex-audio'));
    assert.deepEqual(await service.openVsxUpdates(target, true), { updates: [], errors: [] });
    for (const kind of ['import', 'openvsx', 'extension']) assert.equal(service.offered({ kind, id: 'OpenAI.codex-audio', target }), false);
  }
  assert.ok(!openVsx.asked.some(([, id]) => id === 'openai.codex-audio'));
});

test('Open VSX lookups take each extension\'s minimum release age, and say when none is old enough', async () => {
  const asked = [];
  const latest = { 'openai.chatgpt': { ...release('openai.chatgpt', '26.1209.41427'), heldBack: '26.1215.40051' } };
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (id, _target, _vscode, days) => { asked.push([id, days]); return latest[id] || null; } };
  const { service, records, config, lines } = openVsxSetup({ openVsx });
  config.minimumReleaseAge = { default: 7, 'openai.chatgpt': 2, 'acme.now': 0 };
  records.push(
    { id: 'openai.chatgpt', name: 'Codex', version: '26.1204.51411', source: { kind: 'openvsx' } },
    { id: 'acme.tool', name: 'Tool', version: '1.0.0', source: { kind: 'openvsx' } },
  );
  const { updates, errors } = await service.openVsxUpdates();
  assert.deepEqual(updates.map((item) => `${item.id} ${item.from} -> ${item.to}`), ['openai.chatgpt 26.1204.51411 -> 26.1209.41427']);
  assert.deepEqual(errors, []);
  assert.deepEqual(asked.sort(), [['acme.tool', 7], ['openai.chatgpt', 2]]);
  assert.ok(lines.includes('openai.chatgpt 26.1215.40051 for win32-x64 is not 2 days old yet; 26.1209.41427 is the newest that is'));
  // Installing names the age when no release is old enough; with no age, the message stays as before.
  await assert.rejects(service.useOpenVsx(['acme.tool']), /Open VSX has no release of acme\.tool for win32-x64 that runs on VS Code 1\.140\.0 and is at least 7 days old \(minimumReleaseAge\)\./);
  await assert.rejects(service.useOpenVsx(['acme.now']), /Open VSX has no release of acme\.now for win32-x64 that runs on VS Code 1\.140\.0\.$/);
});

test('a missing gallery extension is pinned to the newest release past its minimum age', async () => {
  const asked = [];
  const latest = { 'ms-ceintl.vscode-language-pack-ja': release('ms-ceintl.vscode-language-pack-ja', '1.140.3') };
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (id, target, vscode, days) => { asked.push([id, target, vscode, days]); return latest[id] || null; } };
  const { service, config, lines } = openVsxSetup({ openVsx });
  config.minimumReleaseAge = { default: 7, 'acme.now': 0 };
  assert.equal(await service.galleryInstallSpec('MS-CEINTL.vscode-language-pack-ja'), 'MS-CEINTL.vscode-language-pack-ja@1.140.3');
  assert.deepEqual(asked, [['ms-ceintl.vscode-language-pack-ja', 'win32-x64', '1.140.0', 7]]);
  // With no minimum, files, and specs already pinned, code-server installs them as they are.
  asked.length = 0;
  for (const spec of ['acme.now', 'acme.tool@1.0.0', 'C:\\vsix\\acme.tool-1.0.0.vsix']) assert.equal(await service.galleryInstallSpec(spec), spec);
  assert.equal(asked.length, 0);
  // None old enough yet, and none at all, are left out and told apart in the log and in Settings.
  const waiting = { version: '1.0.0', published: '2026-12-17T00:00:00.000Z', eligibleAt: Date.parse('2026-12-24T00:00:00Z') };
  openVsx.latestRelease = async (id, _target, _vscode, _days, onWaiting) => {
    if (id === 'acme.young') onWaiting(waiting);
    return null;
  };
  config.resolvedExtensions = ['acme.young', 'acme.gone'];
  assert.equal(await service.galleryInstallSpec('acme.young', 'linux-x64'), null);
  assert.equal(await service.galleryInstallSpec('acme.gone'), null);
  assert.deepEqual(lines.filter((line) => / not installed: /.test(line)), [
    'acme.young for linux-x64 not installed: Open VSX has no compatible release 7 days old yet (minimumReleaseAge)',
    'acme.gone for win32-x64 not installed: Open VSX has no compatible release of it at any age',
  ]);
  const missing = (target) => Object.fromEntries(service.extensionState(target).rows.map((row) => [row.id, row.missing]));
  assert.deepEqual(missing('linux-x64'), { 'acme.young': { reason: 'held', days: 7, ...waiting }, 'acme.gone': null });
  assert.deepEqual(missing('win32-x64'), { 'acme.young': null, 'acme.gone': { reason: 'unavailable', vscode: '1.140.0' } });
  // Installed by a later start or a WSL sync, the reason goes.
  openVsx.latestRelease = async (id) => release(id, '1.0.0');
  assert.equal(await service.galleryInstallSpec('acme.gone'), 'acme.gone@1.0.0');
  service.galleryInstalled('ACME.young', 'linux-x64');
  assert.deepEqual(missing('linux-x64'), { 'acme.young': null, 'acme.gone': null });
  assert.equal(missing('win32-x64')['acme.gone'], null);
  // A failed lookup fails the install, as code-server's own would.
  const failing = openVsxSetup({ openVsx: fakeOpenVsx({ fail: 'acme.down' }) });
  failing.config.minimumReleaseAge = { default: 7 };
  await assert.rejects(failing.service.galleryInstallSpec('acme.down'), /HTTP 503/);
});

test('a held-back extension installs this once through the gallery at the shown version, without saving anything', async () => {
  const NOW = Date.parse('2026-12-19T00:00:00Z');
  const waiting = { version: '3.6.1', published: '2026-12-17T00:00:00.000Z', eligibleAt: Date.parse('2026-12-24T00:00:00Z') };
  let newest = waiting;
  const asked = [];
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (id, target, _vscode, days, onWaiting) => {
    asked.push([id, target, days]);
    onWaiting?.(newest);
    return null;
  } };
  const installed = [];
  const { service, config, calls, servers } = openVsxSetup({ openVsx, now: () => NOW, localExtensions: () => installed });
  config.minimumReleaseAge = { default: 7 };
  config.resolvedExtensions = ['esbenp.prettier-vscode', 'acme.other'];
  const before = JSON.stringify(config);
  assert.equal(await service.galleryInstallSpec('esbenp.prettier-vscode'), null);

  // Bad IDs and targets, and an ID that is not configured or not held back, are refused.
  await assert.rejects(service.installHeldExtension('../evil', 'win32-x64', '3.6.1'), /Invalid extension selection/);
  await assert.rejects(service.installHeldExtension('esbenp.prettier-vscode', 'win32-x64', 'latest'), /Invalid extension selection/);
  await assert.rejects(service.installHeldExtension('esbenp.prettier-vscode', 'darwin-arm64', '3.6.1'), /Unsupported extension target/);
  await assert.rejects(service.installHeldExtension('acme.unlisted', 'win32-x64', '3.6.1'), /The extension changed/);
  await assert.rejects(service.installHeldExtension('acme.other', 'win32-x64', '3.6.1'), /The extension changed/);
  // A newer release since the list was read is refused, and the row then offers it.
  newest = { ...waiting, version: '3.6.2' };
  await assert.rejects(service.installHeldExtension('esbenp.prettier-vscode', 'win32-x64', '3.6.1'), /The extension changed/);
  assert.equal(calls.filter(([op]) => op === 'install').length, 0);
  assert.equal(service.extensionState().rows.find((row) => row.id === 'esbenp.prettier-vscode').missing.version, '3.6.2');
  newest = waiting;
  servers.installExtension = async (spec) => { calls.push(['install', spec]); installed.push({ id: 'esbenp.prettier-vscode', version: '3.6.1' }); };
  assert.deepEqual(await service.installHeldExtension('esbenp.prettier-vscode', 'win32-x64', '3.6.1'), { installed: true });
  // The gallery install a start makes once the release is old enough: the ID at that version.
  assert.deepEqual(calls.filter(([op]) => op === 'install'), [['install', 'esbenp.prettier-vscode@3.6.1']]);
  // The age is still asked for, and nothing is saved: the next lookup waits as before.
  assert.deepEqual(asked.at(-1), ['esbenp.prettier-vscode', 'win32-x64', 7]);
  assert.equal(JSON.stringify(config), before);
  assert.equal(service.extensionState().rows.find((row) => row.id === 'esbenp.prettier-vscode').missing, null);
  await assert.rejects(service.installHeldExtension('esbenp.prettier-vscode', 'win32-x64', '3.6.1'), /The extension changed/);
});

test('a held-back extension for a Linux target installs in the ready WSL distributions of that target, not on SSH hosts', async () => {
  const waiting = { version: '1.2.0', published: '2026-12-17T00:00:00.000Z', eligibleAt: null };
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (_id, _target, _vscode, _days, onWaiting) => { onWaiting?.(waiting); return null; } };
  const installs = [];
  const distro = (name, target, ready = true) => ({ distro: name, target, ready: () => ready, extensionInstalls: 0,
    installExtension: async (spec) => installs.push([name, spec]) });
  const wslServers = new Map();
  const { service, config } = openVsxSetup({ openVsx, wslServers });
  config.minimumReleaseAge = { default: 7 };
  config.resolvedExtensions = ['acme.tool'];
  assert.equal(await service.galleryInstallSpec('acme.tool', 'linux-x64'), null);
  await assert.rejects(service.installHeldExtension('acme.tool', 'linux-x64', '1.2.0'), /Open a WSL tab for linux-x64 first/);
  wslServers.set('Ubuntu', distro('Ubuntu', 'linux-x64'));
  wslServers.set('Arm', distro('Arm', 'linux-arm64'));
  wslServers.set('Stopped', distro('Stopped', 'linux-x64', false));
  wslServers.set('ssh:box', { ...distro('ssh:box', 'linux-x64'), host: 'box' });
  await service.installHeldExtension('acme.tool', 'linux-x64', '1.2.0');
  assert.deepEqual(installs, [['Ubuntu', 'acme.tool@1.2.0']]);
});

test('only the top-level gallery extension is pinned, so a pack member Open VSX lacks does not block it', async () => {
  // ms-python.python's pack names Pylance, which Open VSX does not have; code-server installs the
  // pack and passes over the missing member, as it did before the minimum age.
  const asked = [];
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (id) => {
    asked.push(id);
    return id === 'ms-python.python' ? release('ms-python.python', '2025.6.1', ['ms-python.vscode-pylance', 'ms-python.debugpy']) : null;
  } };
  const { service, config } = openVsxSetup({ openVsx });
  config.minimumReleaseAge = { default: 7 };
  assert.equal(await service.galleryInstallSpec('ms-python.python'), 'ms-python.python@2025.6.1');
  assert.deepEqual(asked, ['ms-python.python']);
});

test('a pack member waits as long as its pack, also at the pack\'s own version', async () => {
  const NOW = Date.parse('2026-12-19T00:00:00Z');
  const ago = (days) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();
  const pack = { ...release('acme.pack', '2.0.0', ['acme.member']), published: ago(3) };
  const asked = [];
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (id, _target, _vscode, days) => {
    asked.push([id, days]);
    return id === 'acme.pack' ? pack : { ...release('acme.member', '1.9.0'), published: ago(5) };
  } };
  for (const [memberAge, expected] of [[2.5, '1.9.0'], [3, '2.0.0']]) {
    asked.length = 0;
    const { service, config, coordinator } = openVsxSetup({ openVsx: { ...openVsx,
      releaseOf: async (id, version) => ({ ...release(id, version), published: ago(memberAge) }) }, now: () => NOW });
    config.minimumReleaseAge = { default: 7, 'acme.pack': 3 };
    await service.useOpenVsx(['acme.pack']);
    assert.deepEqual(coordinator.state.items.map((item) => `${item.id} ${item.to}`), [`acme.member ${expected}`, 'acme.pack 2.0.0']);
    // The member is looked up with the pack's age, not its own default.
    assert.deepEqual(asked, expected === '1.9.0' ? [['acme.pack', 3], ['acme.member', 3]] : [['acme.pack', 3]]);
  }
});

test('a failed gallery install is recorded per target, listed for the side bar, and cleared by an install, a later lookup or the settings', async () => {
  let pushes = 0;
  const { service, config, lines, records } = openVsxSetup({ changed: () => pushes++ });
  config.resolvedExtensions = ['golang.go', 'acme.tool'];
  const message = service.galleryFailed('golang.go', 'win32-x64', '0.48.0',
    new Error("golang.go@0.48.0: EPERM: rename 'C:\\Users\\me\\x' https://u:p@open-vsx.org/api/x?token=1"));
  // Sanitized once: the record and the log have the same line.
  assert.equal(message, "golang.go@0.48.0: EPERM: rename '<path>' https://open-vsx.org/api/x");
  assert.equal(lines.at(-1), `golang.go for win32-x64 not installed: ${message}`);
  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('read ECONNRESET'));
  assert.ok(pushes >= 2);
  const missing = (target) => service.extensionState(target).rows.find((row) => row.id === 'golang.go')?.missing;
  assert.deepEqual(missing('win32-x64'), { reason: 'failed', version: '0.48.0', error: message });
  assert.equal(missing('linux-x64'), null);
  assert.deepEqual(service.failedInstalls(), [
    { id: 'golang.go', target: 'win32-x64', local: true }, { id: 'acme.tool', target: 'linux-x64', local: false }]);
  // × hides the card until the next failure.
  service.dismissFailedInstalls();
  assert.deepEqual(service.failedInstalls(), []);
  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('read ECONNRESET'));
  assert.equal(service.failedInstalls().length, 2);
  // Installed (a start, a WSL sync), the failure goes.
  service.galleryInstalled('GOLANG.GO', 'win32-x64');
  assert.equal(missing('win32-x64'), null);
  // A later lookup that finds it held back replaces the failure.
  const waiting = { version: '1.0.0', published: '2026-12-17T00:00:00.000Z', eligibleAt: null };
  service.galleryFailed('golang.go', 'win32-x64', null, new Error('x'));
  const latestRelease = async (_id, _target, _vscode, _days, onWaiting) => { onWaiting(waiting); return null; };
  const held = openVsxSetup({ openVsx: { ...fakeOpenVsx(), latestRelease } });
  held.config.minimumReleaseAge = { default: 7 };
  held.config.resolvedExtensions = ['golang.go'];
  held.service.galleryFailed('golang.go', 'win32-x64', null, new Error('x'));
  assert.equal(await held.service.galleryInstallSpec('golang.go'), null);
  assert.equal(held.service.extensionState().rows.find((row) => row.id === 'golang.go').missing.reason, 'held');
  assert.deepEqual(held.service.failedInstalls(), []);
  // An ID taken out of `extensions`, or imported as a snapshot since, is forgotten.
  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('x'));
  records.push({ id: 'acme.tool', version: '1.0.0', file: 'snapshot/acme.tool.vsix' });
  assert.deepEqual(service.failedInstalls().map((item) => item.id), ['golang.go']);
  records.length = 0;
  config.resolvedExtensions = ['golang.go'];
  assert.deepEqual(service.failedInstalls(), [{ id: 'golang.go', target: 'win32-x64', local: true }]);
  config.resolvedExtensions = [];
  assert.deepEqual(service.failedInstalls(), []);
  config.resolvedExtensions = ['golang.go', 'acme.tool'];
  assert.deepEqual(service.failedInstalls(), []);
});

test('a dismissed failure stays in Settings while the sidebar forgets removed and imported extensions', () => {
  const updates = [];
  const { service, config, importer } = openVsxSetup({ changed: () => updates.push(service.failedInstalls()) });
  const ids = ['acme.tool', 'acme.removed'];
  config.resolvedExtensions = ids;
  for (const id of ids) service.galleryFailed(id, 'win32-x64', null, new Error('offline'));
  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('offline'), 'Ubuntu');
  service.dismissFailedInstalls();
  assert.deepEqual(updates.at(-1), []);

  config.resolvedExtensions = ['acme.tool'];
  importer.records = (target) => target === 'win32-x64' ? [{ id: 'acme.tool' }] : [];
  assert.deepEqual(service.failedInstalls(), []);
  config.resolvedExtensions = ids;
  importer.records = () => [];
  service.galleryInstalled('acme.tool', 'linux-x64', 'Debian');
  assert.equal(updates.length, 5);
  assert.deepEqual(updates.at(-1), []);
  assert.deepEqual(service.extensionState('linux-x64').rows[0].missing.distros, ['Ubuntu']);

  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('offline'), 'Kali');
  assert.deepEqual(updates.at(-1), [{ id: 'acme.tool', target: 'linux-x64', local: false, distros: ['Ubuntu', 'Kali'] }]);
});

test('a failure of a removed or imported extension lasts until the side bar’s list is next read, and does not come back', async () => {
  let pushes = 0;
  const { service, config, importer } = openVsxSetup({ changed: () => pushes++ });
  /** @type {{ id: string }[]} */
  let imported = [];
  let lookups = 0;
  importer.records = () => { lookups++; return imported; };
  const reason = () => service.extensionState().rows.find((row) => row.id === 'acme.tool')?.missing?.reason ?? null;
  const removed = [() => { config.resolvedExtensions = []; }, () => { config.resolvedExtensions = ['Acme.Tool']; }];
  const snapshot = [() => { imported = [{ id: 'acme.tool' }]; }, () => { imported = []; }];
  for (const [leave, comeBack] of [removed, snapshot]) {
    config.resolvedExtensions = ['Acme.Tool'];
    service.galleryFailed('acme.tool', 'win32-x64', null, new Error('offline'));
    // Gone and back with no read between: still failed.
    leave();
    comeBack();
    assert.equal(reason(), 'failed');
    leave();
    pushes = 0;
    assert.deepEqual(service.failedInstalls(), []);
    comeBack();
    assert.equal(reason(), null);
    assert.deepEqual(service.failedInstalls(), []);
    await assert.rejects(service.retryExtension('acme.tool', 'win32-x64'), /The extension changed/);
    assert.equal(pushes, 0, 'reading the list announces no change');
  }

  // One lookup of the snapshots per target with a failure; one that cannot be read keeps its failures.
  config.resolvedExtensions = ['acme.tool', 'acme.other'];
  for (const id of ['acme.tool', 'acme.other']) service.galleryFailed(id, 'win32-x64', null, new Error('offline'));
  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('offline'), 'Ubuntu');
  lookups = 0;
  assert.equal(service.failedInstalls().length, 3);
  assert.equal(lookups, 2);
  importer.records = (/** @type {string} */ target) => { if (target === 'win32-x64') throw new Error('state.json'); return [{ id: 'acme.tool' }]; };
  assert.deepEqual(service.failedInstalls().map((item) => `${item.id} ${item.target}`), ['acme.tool win32-x64', 'acme.other win32-x64']);
});

test('listing the failed installs changes nothing; pruning drops the failures of removed and imported extensions alone', () => {
  let configured = ['acme.tool', 'acme.removed', 'acme.imported', 'acme.held', 'acme.none'];
  let lookups = 0, pushes = 0;
  const missing = createMissingExtensions({
    configuredExtensions: () => configured, records: () => { lookups++; return [{ id: 'acme.imported' }, { id: 'acme.held' }]; },
    localTarget: () => 'win32-x64', log: () => {}, changed: () => pushes++,
  });
  const reasons = () => ['acme.tool', 'acme.removed', 'acme.imported', 'acme.held', 'acme.none'].map((id) => missing.missingReason(id, 'win32-x64')?.reason ?? null);
  missing.rememberMissing('acme.held', 'win32-x64', { reason: 'held', days: 7, version: '1.0.0', published: '2026-12-17T00:00:00.000Z', eligibleAt: null });
  missing.rememberMissing('acme.none', 'win32-x64', { reason: 'unavailable', vscode: '1.140.0' });
  assert.deepEqual(missing.failedInstalls(), []);
  assert.equal(lookups, 0, 'no failure, no lookup');
  for (const id of ['acme.tool', 'acme.removed', 'acme.imported']) missing.galleryFailed(id, 'win32-x64', null, new Error('offline'));
  configured = ['acme.tool'];
  pushes = 0;
  const listed = [{ id: 'acme.tool', target: 'win32-x64', local: true }, { id: 'acme.removed', target: 'win32-x64', local: true }, { id: 'acme.imported', target: 'win32-x64', local: true }];
  assert.deepEqual([missing.listFailures(), missing.listFailures()], [listed, listed]);
  assert.deepEqual(reasons(), ['failed', 'failed', 'failed', 'held', 'unavailable']);
  assert.equal(lookups, 0);
  // A card closed with × still has its failures pruned.
  missing.dismissFailedInstalls();
  assert.deepEqual(missing.listFailures(), []);
  pushes = 0;
  missing.pruneFailures();
  assert.deepEqual(reasons(), ['failed', null, null, 'held', 'unavailable']);
  assert.deepEqual([lookups, pushes], [1, 0]);
  missing.galleryFailed('acme.tool', 'win32-x64', null, new Error('offline'));
  assert.deepEqual(missing.listFailures(), listed.slice(0, 1));
});

test('Retry replaces a failure with an unavailable release and rejects a stale retry', async () => {
  const { service, config } = openVsxSetup({ openVsx: fakeOpenVsx() });
  config.minimumReleaseAge = { default: 7 };
  config.resolvedExtensions = ['acme.tool'];
  service.galleryFailed('acme.tool', 'win32-x64', null, new Error('offline'));
  assert.deepEqual(await service.retryExtension('acme.tool', 'win32-x64'), { installed: false });
  assert.deepEqual(service.extensionState().rows[0].missing, { reason: 'unavailable', vscode: '1.140.0' });
  assert.deepEqual(service.failedInstalls(), []);
  await assert.rejects(service.retryExtension('acme.tool', 'win32-x64'), /The extension changed/);
});

test('Retry checks the extension and the target, and installs it again where a start would', async () => {
  const installed = [];
  const { service, config, calls, servers } = openVsxSetup({ localExtensions: () => installed });
  config.resolvedExtensions = ['golang.go', 'acme.other', 'Anthropic.claude-code'];
  const fail = (id, target = 'win32-x64') => service.galleryFailed(id, target, null, new Error('read ECONNRESET'));
  fail('golang.go');
  fail('anthropic.claude-code');
  await assert.rejects(service.retryExtension('../evil', 'win32-x64'), /Invalid extension selection/);
  await assert.rejects(service.retryExtension('golang.go', 'darwin-arm64'), /Unsupported extension target/);
  // Not configured, not failed, or an agent's: refused.
  await assert.rejects(service.retryExtension('acme.unlisted', 'win32-x64'), /The extension changed/);
  await assert.rejects(service.retryExtension('acme.other', 'win32-x64'), /The extension changed/);
  await assert.rejects(service.retryExtension('anthropic.claude-code', 'win32-x64'), /The extension changed/);
  // A new failure is recorded and resolves its error.
  servers.installExtension = async (spec) => { calls.push(['install', spec]); throw new Error(`${spec}: getaddrinfo ENOTFOUND /home/me`); };
  assert.deepEqual(await service.retryExtension('golang.go', 'win32-x64'), { error: 'golang.go: getaddrinfo ENOTFOUND <path>' });
  assert.equal(service.extensionState().rows.find((row) => row.id === 'golang.go').missing.error, 'golang.go: getaddrinfo ENOTFOUND <path>');
  // Success clears it.
  servers.installExtension = async (spec) => { calls.push(['install', spec]); installed.push({ id: 'golang.go', version: '0.48.0' }); };
  assert.deepEqual(await service.retryExtension('GOLANG.GO', 'win32-x64'), { installed: true });
  assert.deepEqual(calls.filter(([op]) => op === 'install').map(([, spec]) => spec), ['golang.go', 'golang.go']);
  assert.equal(service.extensionState().rows.find((row) => row.id === 'golang.go').missing, null);
  assert.deepEqual(service.failedInstalls().map((item) => item.id), ['anthropic.claude-code']);
  await assert.rejects(service.retryExtension('golang.go', 'win32-x64'), /The extension changed/);
});

test('Retry keeps the minimum release age: the extension may turn out held back, or its lookup fail again', async () => {
  const waiting = { version: '1.0.0', published: '2026-12-17T00:00:00.000Z', eligibleAt: null };
  let lookup = async (_id, _target, _vscode, _days, onWaiting) => { onWaiting(waiting); return null; };
  const { service, config, calls, servers } = openVsxSetup({ openVsx: { ...fakeOpenVsx(), latestRelease: (...args) => lookup(...args) } });
  config.minimumReleaseAge = { default: 7 };
  config.resolvedExtensions = ['golang.go'];
  service.galleryFailed('golang.go', 'win32-x64', null, new Error('x'));
  assert.deepEqual(await service.retryExtension('golang.go', 'win32-x64'), { installed: false });
  assert.equal(service.extensionState().rows[0].missing.reason, 'held');
  assert.equal(calls.filter(([op]) => op === 'install').length, 0);
  // Another install running refuses the retry, and the failure stays for the next one.
  service.galleryFailed('golang.go', 'win32-x64', null, new Error('x'));
  lookup = async (id) => release(id, '1.0.0');
  servers.extensionInstalls = 1;
  await assert.rejects(service.retryExtension('golang.go', 'win32-x64'), /Another update is in progress/);
  assert.equal(service.extensionState().rows[0].missing.reason, 'failed');
  servers.extensionInstalls = 0;
  lookup = async () => { throw new Error('Open VSX: HTTP 503'); };
  assert.deepEqual(await service.retryExtension('golang.go', 'win32-x64'), { error: 'Open VSX: HTTP 503' });
  assert.deepEqual(service.extensionState().rows[0].missing, { reason: 'failed', version: null, error: 'Open VSX: HTTP 503' });
});

test('Retry for a Linux target installs in the ready WSL distributions of that target, never on SSH hosts', async () => {
  const installs = [];
  const distro = (name, target, ready = true) => ({ distro: name, target, ready: () => ready, extensionInstalls: 0,
    installExtension: async (spec) => installs.push([name, spec]) });
  const wslServers = new Map();
  const { service, config } = openVsxSetup({ wslServers });
  config.resolvedExtensions = ['acme.tool'];
  service.galleryFailed('acme.tool', 'linux-x64', null, new Error('x'));
  await assert.rejects(service.retryExtension('acme.tool', 'linux-x64'), /Open a WSL tab for linux-x64 first/);
  wslServers.set('ssh:box', { ...distro('ssh:box', 'linux-x64'), host: 'box' });
  await assert.rejects(service.retryExtension('acme.tool', 'linux-x64'), /Open a WSL tab for linux-x64 first/);
  wslServers.set('Ubuntu', distro('Ubuntu', 'linux-x64'));
  wslServers.set('Arm', distro('Arm', 'linux-arm64'));
  wslServers.set('Stopped', distro('Stopped', 'linux-x64', false));
  assert.deepEqual(await service.retryExtension('acme.tool', 'linux-x64'), { installed: true });
  assert.deepEqual(installs, [['Ubuntu', 'acme.tool']]);
  assert.deepEqual(service.failedInstalls(), []);
});

test('Retry in WSL takes the version this computer has, as a WSL start does', async () => {
  const installs = [];
  const wslServers = new Map([['Ubuntu', { distro: 'Ubuntu', target: 'linux-x64', ready: () => true, extensionInstalls: 0,
    installExtension: async (spec) => installs.push(spec) }]]);
  const { service, config } = openVsxSetup({ wslServers, localExtensions: () => [{ id: 'acme.tool', version: '1.0.0' }],
    openVsx: { ...fakeOpenVsx(), latestRelease: async (id) => release(id, '2.0.0') } });
  config.minimumReleaseAge = { default: 7 };
  config.resolvedExtensions = ['acme.tool'];
  service.galleryFailed('acme.tool', 'linux-x64', '1.0.0', new Error('x'));
  assert.deepEqual(await service.retryExtension('acme.tool', 'linux-x64'), { installed: true });
  assert.deepEqual(installs, ['acme.tool@1.0.0']);
});

test('a WSL failure is kept per distribution: another one of the target installing it leaves it, and Retry goes only where it failed', async () => {
  const installs = [];
  const distro = (name) => ({ distro: name, target: 'linux-x64', ready: () => true, extensionInstalls: 0,
    installExtension: async (spec) => installs.push([name, spec]) });
  const wslServers = new Map([['Debian', distro('Debian')]]);
  const { service, config, lines } = openVsxSetup({ wslServers });
  config.resolvedExtensions = ['acme.tool'];
  service.galleryFailed('acme.tool', 'linux-x64', '1.0.0', new Error('read ECONNRESET'), 'Ubuntu');
  assert.equal(lines.at(-1), 'acme.tool for linux-x64 (Ubuntu) not installed: read ECONNRESET');
  const missing = () => service.extensionState('linux-x64').rows.find((row) => row.id === 'acme.tool').missing;
  // Debian installing it leaves Ubuntu's failure.
  service.galleryInstalled('acme.tool', 'linux-x64', 'Debian');
  assert.deepEqual(missing().distros, ['Ubuntu']);
  assert.deepEqual(service.failedInstalls(), [{ id: 'acme.tool', target: 'linux-x64', local: false, distros: ['Ubuntu'] }]);
  // Retry needs a tab of a distribution it failed in, and installs only there.
  await assert.rejects(service.retryExtension('acme.tool', 'linux-x64'), /Open a WSL tab for Ubuntu first/);
  service.galleryFailed('acme.tool', 'linux-x64', '1.0.0', new Error('read ECONNRESET'), 'Kali');
  wslServers.set('Ubuntu', distro('Ubuntu'));
  wslServers.get('Ubuntu').installExtension = async () => { throw new Error('acme.tool: EACCES'); };
  assert.deepEqual(await service.retryExtension('acme.tool', 'linux-x64'), { error: 'acme.tool: EACCES' });
  assert.deepEqual(installs, []);
  assert.deepEqual(missing().distros, ['Ubuntu', 'Kali']);
  wslServers.get('Ubuntu').installExtension = async (spec) => installs.push(['Ubuntu', spec]);
  assert.deepEqual(await service.retryExtension('acme.tool', 'linux-x64'), { installed: true });
  assert.deepEqual(installs, [['Ubuntu', 'acme.tool']]);
  assert.deepEqual(missing().distros, ['Kali']);
  // The last one installing it clears the failure.
  service.galleryInstalled('acme.tool', 'linux-x64', 'Kali');
  assert.equal(missing(), null);
  assert.deepEqual(service.failedInstalls(), []);
});

test('a release waiting for its age installs early only at the shown version and target, and the next one waits again (#414)', async () => {
  const day = 24 * 60 * 60 * 1000;
  const NOW = Date.parse('2026-12-19T00:00:00Z');
  // 1.1.0 is old enough; 1.2.0 (and later 1.3.0) still waits.
  let eligible = '1.1.0';
  let newest = '1.2.0';
  const waitingFor = (version) => ({ version, published: new Date(NOW - day).toISOString(), eligibleAt: NOW + 6 * day });
  const asked = [];
  const openVsx = { ...fakeOpenVsx(), latestRelease: async (id, target, _vscode, days, onWaiting) => {
    asked.push([id, target, days]);
    if (days === 0) return release(id, newest);
    onWaiting?.(waitingFor(newest));
    return eligible ? { ...release(id, eligible), heldBack: newest } : null;
  } };
  const { service, records, config, calls, scheduled } = openVsxSetup({ openVsx, now: () => NOW });
  config.minimumReleaseAge = { default: 7 };
  config.releaseAgeOverrides = {};
  records.push({ id: 'acme.tool', name: 'Tool', version: '1.0.0', source: { kind: 'openvsx' } });
  const before = JSON.stringify(config);
  const row = () => service.extensionState().rows.find((item) => item.id === 'acme.tool');
  assert.equal(row().waiting, null);

  const { updates } = await service.openVsxUpdates();
  // The eligible release is the ordinary update; the newer one is offered apart, with its dates.
  assert.deepEqual(updates.map((item) => item.to), ['1.1.0']);
  assert.deepEqual(row().waiting, waitingFor('1.2.0'));
  assert.deepEqual(row().age, { days: 7, own: false, fallback: 7 });

  // Another version, another target, or an extension not shown waiting is refused.
  await assert.rejects(service.installEarly('acme.tool', 'win32-x64', '1.1.0'), /The extension changed/);
  await assert.rejects(service.installEarly('acme.tool', 'linux-x64', '1.2.0'), /The extension changed/);
  await assert.rejects(service.installEarly('acme.other', 'win32-x64', '1.2.0'), /The extension changed/);
  await assert.rejects(service.installEarly('../evil', 'win32-x64', '1.2.0'), /Invalid extension selection/);
  await assert.rejects(service.installEarly('acme.tool', 'win32-x64', 'latest'), /Invalid extension selection/);
  // A release newer than the one shown makes the selection stale: it is not taken in its place.
  newest = '1.3.0';
  await assert.rejects(service.installEarly('acme.tool', 'win32-x64', '1.2.0'), /The Open VSX release changed/);
  // An import from VS Code since the check is never switched to Open VSX.
  newest = '1.2.0';
  records[0] = { ...records[0], source: { kind: 'vscode' } };
  await assert.rejects(service.installEarly('acme.tool', 'win32-x64', '1.2.0'), /The extension changed/);
  assert.equal(row().waiting, null);
  records[0] = { ...records[0], source: { kind: 'openvsx' } };
  assert.equal(calls.some(([op]) => op === 'commit'), false);

  asked.length = 0;
  assert.deepEqual(await service.installEarly('acme.tool', 'win32-x64', '1.2.0'), { queued: true });
  await scheduled.shift()();
  // Only this extension skipped the age, this once, and it went through the checked download.
  assert.deepEqual(asked, [['acme.tool', 'win32-x64', 0]]);
  assert.deepEqual(calls.find(([op]) => op === 'commit')[2].map((item) => `${item.id} ${item.version}`), ['acme.tool 1.2.0']);
  assert.equal(JSON.stringify(config), before);
  // The next release waits as before.
  records[0] = { ...records[0], version: '1.2.0' };
  newest = '1.3.0';
  eligible = '';
  asked.length = 0;
  assert.deepEqual((await service.openVsxUpdates()).updates, []);
  assert.deepEqual(asked, [['acme.tool', 'win32-x64', 7]]);
  // With no eligible update at all, the waiting release is still offered.
  assert.deepEqual(row().waiting, waitingFor('1.3.0'));
});
