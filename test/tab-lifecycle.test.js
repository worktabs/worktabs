const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPanelWidths } = require('../src/conversations/panel-widths');
const { createTabStore } = require('../src/tabs/tab-store');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { TabLifecycle } = require('../src/tabs/tab-lifecycle');
const { RepositoryService } = require('../src/repos/repository-service');
const { parseWslPath } = require('../src/wsl/wsl');
const { StartupGate } = require('../src/tabs/startup-gate');
const { AccountUsage, usageTrackers } = require('../src/agents/usage-accounts');
const { addSampleAgent } = require('./support/sample-agent');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const folder = (name) => path.resolve('test-repos', name);

function setup(overrides = {}) {
  const events = [];
  const starts = [];
  const sessions = new ConversationStore();
  const manager = {
    start: async (id, dir, port, options) => {
      starts.push({ id, dir, port, options });
      events.push(['start', id]);
      return { port: port || 4000 + starts.length, cookie: { name: id, value: 'cookie' } };
    },
    stop: (id) => events.push(['stop', id]),
    folderUrl: (port, dir) => `http://127.0.0.1:${port}/?folder=${encodeURIComponent(dir)}`,
  };
  const deps = {
    idOf: (dir) => dir.toLowerCase(),
    resolveFolder: path.resolve,
    describe: (dir, provider = 'claude') => ({ name: path.basename(dir), branch: null, provider }),
    mount: (tab) => events.push(['mount', tab.id]),
    unmount: (tab) => events.push(['unmount', tab.id]),
    lookupRepo: async () => ({ repo: folder('primary'), linkedWorktree: true }),
    lookupBranch: async () => 'feature',
    used: (tab) => events.push(['used', tab.id]),
    managerFor: () => manager,
    canStart: () => true,
    startOptions: (tab) => ({ shareSettings: tab.repo }),
    connect: async (tab) => events.push(['connect', tab.id]),
    navigate: (tab, url) => events.push(['navigate', tab.id, url]),
    placeholder: (tab, state, detail, progress) => events.push(['placeholder', tab.id, state, detail, ...(progress === undefined ? [] : [progress])]),
    exitError: (code) => `exit ${code}`,
    cleanup: (tab, options) => {
      events.push(['cleanup', tab.id, options.keepRows]);
      sessions.clearTab(tab.id, options);
    },
    activate: (tab) => events.push(['activate', tab.id]),
    confirm: async () => true,
    confirmTogether: async () => true,
    canClose: () => true,
    reload: (tab) => events.push(['reload', tab.id]),
    metadata: (tab) => ({ provider: tab.provider, conversations: sessions.history(tab.id) }),
    restoreMetadata: (tab, entry) => sessions.restoreHistory(tab.id, entry.conversations),
    clearStorage: (ports) => events.push(['clearStorage', ports]),
    save: () => events.push(['save']),
    changed: () => events.push(['changed']),
    ...overrides,
  };
  const lifecycle = new TabLifecycle(deps);
  const open = (name, options = {}) => {
    const id = lifecycle.open(folder(name), { activate: false, start: false, ...options });
    return lifecycle.tabs.get(id);
  };
  return { lifecycle, events, starts, manager, deps, open, sessions };
}

test('early tabs wait for shared preparation before selecting a server manager', async () => {
  const gate = new StartupGate();
  let managers = 0;
  const f = setup({ prepare: () => gate.wait() });
  f.deps.managerFor = () => { managers++; return f.manager; };
  const a = f.open('a', { start: true, activate: true });
  const first = f.lifecycle.start(a);
  const b = f.open('b', { start: true, activate: true });
  const second = f.lifecycle.start(b);
  await flush();
  assert.equal(managers, 0);
  assert.equal(f.starts.length, 0);
  assert.equal(a.server, 'starting');
  assert.equal(b.server, 'starting');
  // At the gate, nothing is launched yet: updates do not wait for these starts.
  assert.deepEqual([a.preparing, b.preparing], [true, true]);
  assert.equal(f.lifecycle.activeId, b.id);
  gate.complete();
  await Promise.all([first, second]);
  assert.equal(managers, 2);
  assert.equal(f.starts.length, 2);
  assert.deepEqual([a.preparing, b.preparing], [false, false]);
  assert.equal(a.server, 'running');
  assert.equal(b.server, 'running');
  assert.equal(f.lifecycle.activeId, b.id);
});

test('a start whose gate opens during an update switch leaves the start to the update, which starts it after', async () => {
  const { UpdateCoordinator } = require('../src/code-server/update-coordinator');
  const gate = new StartupGate();
  const f = setup({ prepare: () => gate.wait() });
  const tabs = new Map();
  const coordinator = new UpdateCoordinator({
    tabs: () => tabs, changed: () => {}, busyError: () => 'busy', startingError: () => 'a tab started',
    waitDetail: () => '', resumeDetail: () => '', risks: async () => ({ busy: [] }), sleep: async () => {},
    pause: () => {}, start: (tab) => f.lifecycle.start(tab), log: () => {},
  });
  f.deps.canStart = (tab) => coordinator.canStart(tab);
  const a = f.open('a', { start: true, activate: true });
  tabs.set(a.id, a);
  const pending = f.lifecycle.start(a);
  await flush();
  // The gate opens in the middle of the switch (as Codex's install does for a Codex tab).
  const done = await coordinator.execute(coordinator.begin([{ kind: 'import' }], 'preparing'), {
    applying: 'applying', failure: (error) => error.message,
    apply: async () => {
      gate.complete();
      await pending;
      assert.equal(f.starts.length, 0);
      assert.equal(a.server, 'stopped');
      return { status: 'done', detail: '' };
    },
  });
  assert.equal(done, true);
  assert.equal(f.starts.length, 1);
  assert.equal(a.server, 'running');
});

test('close and reopen cancel preparation waits without holding the replacement', async () => {
  const gate = new StartupGate();
  const { lifecycle, starts, events, open } = setup({ prepare: () => gate.wait() });
  const old = open('a', { start: true });
  const pending = lifecycle.start(old);
  await flush();
  await lifecycle.close(old.id, { force: true });
  await pending;
  assert.equal(starts.length, 0);
  assert.ok(!events.some(([name]) => name === 'stop'));
  const replacement = open('a', { start: true });
  const next = lifecycle.start(replacement);
  gate.complete();
  await next;
  assert.equal(starts.length, 1);
  assert.equal(replacement.server, 'running');
  assert.equal(events.filter(([name]) => name === 'navigate').length, 1);
});

test('restart during preparation launches only the replacement run', async () => {
  const gate = new StartupGate();
  const { lifecycle, starts, open } = setup({ prepare: () => gate.wait() });
  const tab = open('a', { start: true });
  const pending = lifecycle.start(tab);
  await flush();
  const next = lifecycle.restartNow(tab);
  await pending;
  assert.equal(starts.length, 0);
  gate.complete();
  await next;
  assert.equal(starts.length, 1);
  assert.equal(tab.server, 'running');
});

test('preparation failure marks waiting and later tabs as errors without starting servers', async () => {
  const gate = new StartupGate();
  const { lifecycle, starts, events, open } = setup({ prepare: () => gate.wait() });
  const a = open('a', { start: true });
  const pending = lifecycle.start(a);
  gate.fail(new Error('Could not install the extensions: offline'));
  await pending;
  const b = open('b', { start: true });
  await lifecycle.start(b);
  for (const tab of [a, b]) {
    assert.equal(tab.server, 'error');
    assert.match(tab.error, /Could not install the extensions: offline/);
  }
  assert.equal(starts.length, 0);
  assert.ok(!events.some(([name]) => name === 'stop'));
});

test('a gate that may pass next time leaves the tab stopped, and selecting it tries again', async () => {
  let attempts = 0;
  const { lifecycle, starts, open } = setup({ prepare: async () => {
    if (++attempts === 1) throw Object.assign(new Error('Could not install Codex from Open VSX: offline'), { retryable: true });
  } });
  const tab = open('a', { start: true });
  await lifecycle.start(tab);
  assert.equal(tab.server, 'stopped');
  assert.match(tab.error, /offline/);
  lifecycle.activate(tab.id);
  await lifecycle.starts.get(tab.id);
  assert.equal(attempts, 2);
  assert.equal(starts.length, 1);
  assert.equal(tab.server, 'running');
});

test('saved tabs, history and ports survive opening and closing tabs during preparation', async () => {
  const gate = new StartupGate();
  const { lifecycle, sessions, starts, open } = setup({ prepare: () => gate.wait() });
  const a = folder('a'), b = folder('b');
  lifecycle.restore({ tabs: [{ folder: a, port: 4200, provider: 'codex',
    conversations: [{ agent: 'codex', threadId: 'saved', archived: true }] }, { folder: b, port: 4201 }], active: a }, () => true);
  const early = open('early', { start: true, activate: true });
  assert.deepEqual(lifecycle.snapshot().tabs.map((tab) => tab.folder), [a, b, early.folder]);
  assert.equal(sessions.history(a.toLowerCase())[0].archived, true);
  await lifecycle.close(a.toLowerCase(), { force: true });
  const during = lifecycle.snapshot();
  assert.deepEqual(during.tabs.map((tab) => tab.folder), [b, early.folder]);
  assert.equal(during.tabs[0].port, 4201);
  assert.equal(during.ports[a], 4200);
  assert.equal(during.active, early.folder);
  assert.equal(sessions.history(a.toLowerCase()).length, 0);
  gate.complete();
  await lifecycle.start(early);
  assert.equal(starts.length, 1);
  assert.equal(lifecycle.tabs.get(b.toLowerCase()).server, 'sleeping');
  assert.deepEqual(starts[0].options.avoid, new Set([4200, 4201]));
});

test('opening the same folder preserves identity, order, and provider', async () => {
  const { lifecycle, events, open } = setup();
  const tab = open('a', { provider: 'codex' });
  assert.equal(open('a', { provider: 'claude' }), tab);
  assert.deepEqual(lifecycle.order, [tab.id]);
  assert.equal(events.filter(([name]) => name === 'mount').length, 1);
  assert.equal(tab.provider, 'codex');
  await tab.repoLookup;
  assert.equal(tab.linkedWorktree, true);
});

test('a WSL tab keeps its last group across a failed restore until Git identifies its new repository', async () => {
  const repo = path.win32.join('\\\\wsl.localhost\\Ubuntu', 'home', 'me', 'project');
  const linked = repo + '-feature';
  const service = new RepositoryService({});
  const lookup = deferred();
  let saves = 0;
  const options = {
    resolveFolder: (dir) => dir,
    restoredWslRepo: (dir, saved) => service.restoredWslRepo(dir, saved),
    scheduleSave: () => saves++,
    lookupRepo: async () => ({ repo, root: linked, linkedWorktree: true }),
  };
  const first = setup(options).lifecycle;
  const id = first.open(linked, { activate: false, start: false });
  await first.tabs.get(id).repoLookup;
  assert.equal(saves, 1);
  const saved = first.snapshot();
  assert.equal(saved.tabs[0].sidebarRepo, repo);

  const { lifecycle, deps, starts } = setup({ ...options, lookupRepo: () => lookup.promise });
  lifecycle.restore(saved, () => true);
  const tab = lifecycle.tabs.get(id);
  assert.equal(tab.repo, undefined);
  assert.equal(tab.sidebarRepo, repo);
  assert.equal(lifecycle.snapshot().tabs[0].sidebarRepo, repo);
  lookup.resolve({ repo: null, root: null, linkedWorktree: false });
  await lifecycle.start(tab);
  assert.equal(starts[0].options.shareSettings, null);
  assert.equal(tab.repo, null);
  assert.equal(lifecycle.snapshot().tabs[0].sidebarRepo, repo);
  assert.equal(saves, 1);

  deps.lookupRepo = async () => ({ repo: linked, root: linked, linkedWorktree: false });
  await lifecycle.refreshWslRepos();
  assert.equal(await tab.repoLookup, linked);
  assert.equal(tab.repo, linked);
  assert.equal(lifecycle.snapshot().tabs[0].sidebarRepo, linked);
  assert.equal(saves, 2);
  assert.equal(starts.length, 1);
});

test('refresh ignores resolved and local tabs and a late WSL answer cannot move a reopened tab', async () => {
  const dir = path.win32.join('\\\\wsl.localhost\\Ubuntu', 'home', 'me', 'repo');
  const pending = deferred();
  const { lifecycle, deps } = setup({
    resolveFolder: (value) => value,
    lookupRepo: async (tab) => ({ repo: tab.folder === dir ? dir : null }),
  });
  const open = (value) => lifecycle.open(value, { activate: false, start: false });
  open(folder('local'));
  open(dir);
  const id = open(dir + '-feature');
  await flush();
  const calls = [];
  deps.lookupRepo = (tab) => {
    calls.push(tab.id);
    return pending.promise;
  };
  const refresh = lifecycle.refreshWslRepos();
  await flush();
  assert.deepEqual(calls, [id]);
  await lifecycle.close(id, { force: true });
  deps.lookupRepo = async () => ({ repo: null });
  open(dir + '-feature');
  pending.resolve({ repo: dir });
  await refresh;
  const replacement = lifecycle.tabs.get(id);
  await replacement.repoLookup;
  assert.equal(replacement.repo, null);
  assert.equal(replacement.sidebarRepo, undefined);
});

test('a start waits for repository settings and duplicate starts share its completion', async () => {
  const lookup = deferred();
  const { lifecycle, starts, open } = setup({ lookupRepo: () => lookup.promise });
  const tab = open('a');
  const pending = lifecycle.start(tab);
  assert.equal(lifecycle.start(tab), pending);
  await flush();
  assert.equal(starts.length, 0);
  assert.equal(tab.server, 'starting');
  lookup.resolve({ repo: folder('primary'), linkedWorktree: true });
  await pending;
  assert.equal(starts.length, 1);
  assert.equal(starts[0].options.shareSettings, folder('primary'));
  assert.equal(tab.server, 'running');
  assert.equal(tab.codexObserved, false);
  assert.equal(tab.codexOff, false);
});

test('account changes keep separate browser origins and recover each one across restarts', async () => {
  const work = { claude: '', codex: 'a1202ccb-175f-4253-a931-97d3c8828612' };
  const f = setup();
  const local = f.open('app');
  await f.lifecycle.start(local);
  const original = f.lifecycle.ports.port(local.id);
  await f.lifecycle.close(local.id);
  f.deps.accountOptions = async () => ({ accountIds: work });
  const tab = f.open('app');
  await f.lifecycle.start(tab);
  assert.equal(f.starts[1].port, 0);
  assert.ok(f.starts[1].options.avoid.has(original));
  const port = f.lifecycle.ports.port(tab.id);
  const saved = f.lifecycle.snapshot();
  assert.deepEqual(saved.tabs[0].accountIds, work);
  assert.equal(saved.ports[tab.folder], original);
  const next = setup({ accountOptions: f.deps.accountOptions });
  next.lifecycle.restore(saved, () => true);
  await next.lifecycle.starts.get(tab.id);
  assert.equal(next.starts[0].port, port);
  await next.lifecycle.close(tab.id);
  const last = setup();
  last.lifecycle.restore(next.lifecycle.snapshot(), () => true);
  await last.lifecycle.start(last.open('app'));
  assert.equal(last.starts[0].port, original);
  assert.ok(last.starts[0].options.avoid.has(port));
  assert.deepEqual(last.lifecycle.ports.forget(tab.id).sort(), [original, port].sort());
});

test('restored and sleeping conversations cannot start under a different or unknown sign-in', async () => {
  const work = { claude: 'cf396b5c-ded8-42d3-96cb-4b33ab949fe1', codex: '' };
  for (const [saved, current] of [[undefined, work], [work, undefined]]) {
    const f = setup({ accountOptions: async () => ({ accountIds: current }) });
    const dir = folder('app');
    f.lifecycle.restore({ tabs: [{ folder: dir, accountIds: saved,
      conversations: [{ agent: 'claude', sessionId: 'old' }] }] }, () => true);
    const tab = f.lifecycle.tabs.get(dir.toLowerCase());
    await f.lifecycle.starts.get(tab.id);
    assert.equal(f.starts.length, 0);
    assert.match(tab.error, /original account/);
    assert.equal(f.sessions.history(tab.id)[0].sessionId, 'old');
    f.deps.accountOptions = async () => ({ accountIds: saved });
    await f.lifecycle.start(tab);
    assert.equal(f.starts.length, 1);
    await f.lifecycle.suspend(tab, { force: true });
    f.deps.accountOptions = async () => ({ accountIds: current });
    await f.lifecycle.start(tab);
    assert.equal(f.starts.length, 1);
  }
});

test('each launch takes the project account after repository lookup and drops it on failure', async () => {
  const lookup = deferred();
  const env = { CODEX_HOME: folder('work'), CLAUDE_CONFIG_DIR: folder('claude') };
  const f = setup({
    lookupRepo: () => lookup.promise,
    accountOptions: async (tab) => {
      assert.equal(tab.repo, folder('primary'));
      return { accountLabel: 'Codex: Work', accountEnv: env };
    },
  });
  const tab = f.open('linked');
  const pending = f.lifecycle.start(tab);
  await flush();
  assert.equal(f.starts.length, 0);
  lookup.resolve({ repo: folder('primary'), linkedWorktree: true });
  await pending;
  assert.equal(tab.server, 'running');
  assert.equal(tab.accountLabel, 'Codex: Work');
  assert.deepEqual(f.starts[0].options.accountEnv, env);
  assert.equal(tab.claudeDir, env.CLAUDE_CONFIG_DIR);

  f.deps.accountOptions = async () => { throw new Error('Choose another account'); };
  await f.lifecycle.restartNow(tab);
  assert.equal(tab.accountLabel, undefined);
  assert.equal(tab.claudeDir, undefined);
  assert.equal(tab.server, 'error');
  assert.equal(tab.error, 'Choose another account');
  assert.equal(f.starts.length, 1);
});

test('a canceled account lookup cannot delay or relabel a restarted tab', async () => {
  const pending = deferred();
  const f = setup({ accountOptions: () => pending.promise });
  const tab = f.open('linked', { start: true });
  await flush();
  assert.equal(f.starts.length, 0);
  f.deps.accountOptions = async () => ({});
  await f.lifecycle.restartNow(tab);
  pending.resolve({ accountLabel: 'Old', accountEnv: { CODEX_HOME: folder('old') } });
  await flush();
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0].options.accountEnv, undefined);
  assert.equal(tab.accountLabel, undefined);
  assert.equal(tab.claudeDir, undefined);
  assert.equal(tab.server, 'running');
});

test('an update switch during account lookup defers launch and leaves no account label', async () => {
  let blocked = false;
  const f = setup({
    canStart: () => !blocked,
    accountOptions: async () => {
      blocked = true;
      return { accountLabel: 'Work', accountEnv: { CODEX_HOME: folder('work') } };
    },
  });
  const tab = f.open('linked');
  await f.lifecycle.start(tab);
  assert.equal(f.starts.length, 0);
  assert.equal(tab.server, 'stopped');
  assert.equal(tab.accountLabel, undefined);
  assert.equal(tab.claudeDir, undefined);
});

test('closing during git lookup releases the next start without waiting for old git', async () => {
  const lookup = deferred();
  const branch = deferred();
  let first = true;
  const { lifecycle, starts, events, open } = setup({
    lookupRepo: () => {
      if (first) { first = false; return lookup.promise; }
      return { repo: null, linkedWorktree: false };
    },
    lookupBranch: () => branch.promise,
  });
  const old = open('a');
  const pending = lifecycle.start(old);
  await flush();
  await lifecycle.close(old.id, { force: true });
  const replacement = open('a');
  await lifecycle.start(replacement);
  await pending;
  assert.equal(starts.length, 1);
  assert.equal(replacement.server, 'running');
  const before = events.length;
  lookup.resolve({ repo: folder('old'), linkedWorktree: true });
  branch.resolve('old-branch');
  await flush();
  assert.equal(old.repo, undefined);
  assert.equal(old.branch, null);
  assert.equal(replacement.repo, null);
  assert.ok(events.slice(before).every(([name]) => name !== 'used'));
});

test('a starting tab\'s page shows what its server reports, with the part done when known', async () => {
  const { lifecycle, manager, starts, events, open } = setup();
  const result = deferred();
  const originalStart = manager.start;
  manager.start = async (...args) => {
    await originalStart(...args);
    return result.promise;
  };
  const tab = open('a');
  const pending = lifecycle.start(tab);
  await flush();
  starts[0].options.onProgress('Preparing WSL Ubuntu…');
  starts[0].options.onProgress('Downloading code-server 4.146.0 for WSL… 21 / 210 MB', 0.1);
  assert.equal(tab.startup.stage.progress, 0.1);
  assert.equal(tab.startup.history.at(-1).stage.detail, 'Preparing WSL Ubuntu…');
  assert.equal(events.filter(([name, , state]) => name === 'placeholder' && state === 'starting').length, 1);
  result.resolve({ port: 4100, cookie: {} });
  await pending;
  starts[0].options.onStage({ phase: 'install' });
  assert.equal(tab.startup, null);
});

test('a reopened tab waits for the old server preparation and its final stop', async () => {
  const { lifecycle, manager, starts, events, open } = setup();
  const result = deferred();
  const originalStart = manager.start;
  manager.start = async (...args) => {
    await originalStart(...args);
    if (starts.length === 1) return result.promise;
    return { port: 4100, cookie: {} };
  };
  const old = open('a');
  const pending = lifecycle.start(old);
  await flush();
  const oldOwner = starts[0].options.owner;
  await lifecycle.close(old.id, { force: true });
  const replacement = open('a');
  const next = lifecycle.start(replacement);
  await flush();
  assert.equal(starts.length, 1);
  const before = events.length;
  starts[0].options.onProgress('late progress');
  lifecycle.exited(old.id, 1, oldOwner);
  assert.equal(events.length, before);
  result.resolve({ port: 4001, cookie: {} });
  await Promise.all([pending, next]);
  assert.equal(starts.length, 2);
  assert.equal(replacement.server, 'running');
  assert.equal(lifecycle.ports.port(old.id), 4100);
  const lastStop = events.findLastIndex(([name]) => name === 'stop');
  const lastStart = events.findLastIndex(([name]) => name === 'start');
  assert.ok(lastStop < lastStart);
  assert.equal(events.filter(([name]) => name === 'navigate').length, 1);
  assert.deepEqual(events.filter(([name]) => name === 'cleanup'), [['cleanup', old.id, false]]);
  lifecycle.exited(replacement.id, 1, oldOwner);
  assert.equal(replacement.server, 'running');
});

test('closing during cookie installation cannot load a destroyed view or overwrite its replacement', async () => {
  const cookie = deferred();
  let first = true;
  const { lifecycle, events, starts, open } = setup({ connect: () => {
    if (first) { first = false; return cookie.promise; }
  } });
  const old = open('a');
  const pending = lifecycle.start(old);
  await flush();
  await lifecycle.close(old.id, { force: true });
  const replacement = open('a');
  const next = lifecycle.start(replacement);
  await flush();
  assert.equal(starts.length, 1);
  cookie.resolve();
  await Promise.all([pending, next]);
  assert.equal(old.server, 'starting');
  assert.equal(replacement.server, 'running');
  assert.equal(events.filter(([name]) => name === 'navigate').length, 1);
  assert.equal(starts[1].port, 4001);
});

test('late startup failure cannot put a reopened tab into an error state', async () => {
  const failure = deferred();
  const { lifecycle, manager, starts, open } = setup();
  const originalStart = manager.start;
  manager.start = async (...args) => {
    const result = await originalStart(...args);
    return starts.length === 1 ? failure.promise : result;
  };
  const old = open('a');
  const pending = lifecycle.start(old);
  await flush();
  await lifecycle.close(old.id, { force: true });
  const replacement = open('a');
  const next = lifecycle.start(replacement);
  failure.reject(new Error('old start failed'));
  await Promise.all([pending, next]);
  assert.equal(replacement.server, 'running');
  assert.equal(replacement.error, null);
});

test('restart during a pending start serializes the replacement on the same tab', async () => {
  const result = deferred();
  const { lifecycle, manager, starts, events, open } = setup();
  const originalStart = manager.start;
  manager.start = async (...args) => {
    const value = await originalStart(...args);
    return starts.length === 1 ? result.promise : value;
  };
  const tab = open('a');
  const pending = lifecycle.start(tab);
  await flush();
  const restart = lifecycle.restartNow(tab);
  await flush();
  assert.equal(starts.length, 1);
  result.resolve({ port: 4001, cookie: {} });
  await Promise.all([pending, restart]);
  assert.equal(tab.server, 'running');
  assert.equal(starts.length, 2);
  assert.deepEqual(events.filter(([name]) => name === 'cleanup'), [['cleanup', tab.id, true]]);
  lifecycle.exited(tab.id, 1, starts[0].options.owner);
  assert.equal(tab.server, 'running');
});

test('an exit during cookie installation leaves the tab stopped', async () => {
  const cookie = deferred();
  const { lifecycle, events, starts, open } = setup({ connect: () => cookie.promise });
  const tab = open('a');
  const pending = lifecycle.start(tab);
  await flush();
  lifecycle.exited(tab.id, 42, starts[0].options.owner);
  cookie.resolve();
  await pending;
  assert.equal(tab.server, 'stopped');
  assert.equal(tab.error, 'exit 42');
  assert.equal(events.filter(([name]) => name === 'navigate').length, 0);
  assert.deepEqual(events.filter(([name]) => name === 'cleanup'), [['cleanup', tab.id, true]]);
});

test('an exit before a delayed health response is reported as a startup error', async () => {
  const result = deferred();
  const { lifecycle, manager, starts, open } = setup();
  const originalStart = manager.start;
  manager.start = async (...args) => { await originalStart(...args); return result.promise; };
  const tab = open('a');
  const pending = lifecycle.start(tab);
  await flush();
  lifecycle.exited(tab.id, 7, starts[0].options.owner);
  result.resolve({ port: 4001, cookie: {} });
  await pending;
  assert.equal(tab.server, 'error');
  assert.equal(tab.error, 'exit 7');
});

test('a slow start only holds back replacements of its own tab ID', async () => {
  const result = deferred();
  const { lifecycle, manager, starts, open } = setup();
  const originalStart = manager.start;
  manager.start = async (...args) => {
    const value = await originalStart(...args);
    return args[1] === folder('a') ? result.promise : value;
  };
  const a = open('a'), b = open('b');
  const pending = lifecycle.start(a);
  await lifecycle.start(b);
  assert.equal(b.server, 'running');
  assert.equal(a.server, 'starting');
  assert.equal(starts.length, 2);
  result.resolve({ port: 4001, cookie: {} });
  await pending;
});

test('startup failure stops the server and clears runtime state before a retry', async () => {
  const { lifecycle, events, starts, open } = setup({ connect: async () => { throw new Error('cookie failed'); } });
  const tab = open('a');
  await lifecycle.start(tab);
  assert.equal(tab.server, 'error');
  assert.equal(tab.error, 'cookie failed');
  assert.ok(events.some(([name]) => name === 'stop'));
  assert.deepEqual(events.filter(([name]) => name === 'cleanup'), [['cleanup', tab.id, true]]);
  lifecycle.deps.connect = async () => {};
  await lifecycle.start(tab);
  assert.equal(starts.length, 2);
  assert.equal(tab.server, 'running');
});

test('a failed repository lookup starts no server and is reported on the tab and in the log', async () => {
  const logs = [];
  const { lifecycle, starts, open } = setup({
    lookupRepo: async () => { throw new Error('git failed:\nnot a repository'); },
    log: (line) => logs.push(line),
  });
  const tab = open('a');
  await lifecycle.start(tab);
  assert.equal(tab.server, 'error');
  assert.equal(tab.error, 'git failed:\nnot a repository');
  assert.equal(starts.length, 0);
  assert.deepEqual(logs, [`${tab.folder}: could not start: git failed: not a repository`]);
});

test('suspending keeps the Codex and Claude history and the port; closing removes the history', async () => {
  const { lifecycle, sessions, starts, open } = setup();
  const tab = open('a', { provider: 'codex' });
  sessions.restoreHistory(tab.id, [{ agent: 'codex', threadId: 'thread-1', title: 'Saved conversation', cwd: tab.folder }]);
  await lifecycle.start(tab);
  sessions.handle(tab.id, { session_id: 'claude-1', hook_event_name: 'UserPromptSubmit', cwd: tab.folder }, '300');
  const history = sessions.history(tab.id);
  assert.deepEqual(history.map((item) => item.agent), ['codex', 'claude']);
  await lifecycle.suspend(tab, { force: true });
  assert.equal(tab.server, 'sleeping');
  assert.deepEqual(sessions.history(tab.id), history);
  lifecycle.activate(tab.id);
  await lifecycle.start(tab);
  assert.equal(starts[1].port, starts[0].port || 4001);
  await lifecycle.close(tab.id, { force: true });
  assert.equal(sessions.history(tab.id).length, 0);
  assert.equal(lifecycle.ports.port(tab.id), 4001);
});

for (const action of ['close', 'restart', 'reload', 'suspend']) {
  test(`a pending ${action} confirmation cannot act on a reopened tab`, async () => {
    const approval = deferred();
    const { lifecycle, events, open } = setup({ confirm: () => approval.promise });
    const old = open('a');
    await lifecycle.start(old);
    const pending = action === 'close' ? lifecycle.close(old.id) : lifecycle[action](old);
    await lifecycle.close(old.id, { force: true });
    const replacement = open('a');
    await lifecycle.start(replacement);
    const before = events.length;
    approval.resolve(true);
    await pending;
    assert.equal(events.length, before);
    assert.equal(lifecycle.tabs.get(old.id), replacement);
    assert.equal(replacement.server, 'running');
  });
}

for (const action of ['close', 'restart', 'reload', 'suspend']) {
  test(`a pending ${action} confirmation cannot act on a run that replaced the one asked about`, async () => {
    const approval = deferred();
    const { lifecycle, events, open } = setup({ confirm: () => approval.promise });
    const tab = open('a');
    await lifecycle.start(tab);
    const pending = action === 'close' ? lifecycle.close(tab.id) : lifecycle[action](tab);
    await lifecycle.restartNow(tab);
    const run = lifecycle.runs.get(tab.id);
    const before = events.length;
    approval.resolve(true);
    await pending;
    assert.equal(events.length, before);
    assert.equal(lifecycle.tabs.get(tab.id), tab);
    assert.equal(lifecycle.runs.get(tab.id), run);
    assert.equal(tab.server, 'running');
  });
}

test('a close asked for a tab without a run closes it only while it has none', async () => {
  const closeAsked = async (meanwhile) => {
    const approval = deferred();
    const f = setup({ confirm: () => approval.promise });
    const tab = f.open('a');
    const pending = f.lifecycle.close(tab.id);
    await meanwhile(f.lifecycle, tab);
    approval.resolve(true);
    await pending;
    return { ...f, tab };
  };
  const idle = await closeAsked(async () => {});
  assert.equal(idle.lifecycle.tabs.size, 0);
  const started = await closeAsked((lifecycle, tab) => lifecycle.start(tab));
  assert.equal(started.lifecycle.tabs.get(started.tab.id), started.tab);
  assert.equal(started.tab.server, 'running');
  assert.ok(!started.events.some(([name]) => name === 'stop'));
});

test('a server that ends during a confirmation cancels what was asked', async () => {
  for (const action of ['close', 'restart', 'reload', 'suspend']) {
    const approval = deferred();
    const { lifecycle, events, open } = setup({ confirm: () => approval.promise });
    const tab = open('a');
    await lifecycle.start(tab);
    const pending = action === 'close' ? lifecycle.close(tab.id) : lifecycle[action](tab);
    lifecycle.exited(tab.id, 1, lifecycle.runs.get(tab.id));
    const before = events.length;
    approval.resolve(true);
    await pending;
    assert.equal(events.length, before, action);
    assert.equal(lifecycle.tabs.get(tab.id), tab, action);
    assert.equal(tab.server, 'stopped', action);
  }
});

test('a suspend looks again once it is approved, as the tab can stop or restart before it goes on', async () => {
  for (const [change, server] of [['stop', 'stopped'], ['restartNow', 'running']]) {
    const { lifecycle, events, open } = setup();
    const tab = open('a');
    await lifecycle.start(tab);
    const pending = lifecycle.suspend(tab, { force: true });
    const changed = lifecycle[change](tab);
    await pending;
    await changed;
    assert.equal(tab.server, server);
    assert.ok(!events.some(([name, , state]) => name === 'placeholder' && state === 'suspended'), change);
  }
});

test('canceling a risk confirmation leaves the running server and tab intact', async () => {
  const { lifecycle, events, open } = setup({ confirm: async () => false });
  const tab = open('a');
  await lifecycle.start(tab);
  for (const action of ['close', 'restart', 'reload', 'suspend']) {
    if (action === 'close') await lifecycle.close(tab.id);
    else await lifecycle[action](tab);
  }
  assert.equal(tab.server, 'running');
  assert.equal(lifecycle.tabs.get(tab.id), tab);
  assert.ok(events.every(([name]) => !['stop', 'unmount', 'reload', 'cleanup'].includes(name)));
});

test('close clears the reveal timer of the captured tab after it leaves the map', async () => {
  const { lifecycle, open } = setup();
  const tab = open('a');
  let fired = false;
  tab.pendingReveal = 'conversation';
  tab.revealTimer = setTimeout(() => { fired = true; }, 1);
  await lifecycle.close(tab.id, { force: true });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(tab.pendingReveal, null);
  assert.equal(fired, false);
});

test('switching and closing delegate cancellation to the captured tab conversation controller', async () => {
  const canceled = [];
  const { lifecycle, open } = setup({ cancelReveal: (tab) => {
    canceled.push(tab);
    tab.pendingReveal = null;
  } });
  const first = open('a'), second = open('b');
  lifecycle.activate(first.id);
  first.pendingReveal = 'conversation';
  lifecycle.activate(second.id);
  assert.equal(first.pendingReveal, null);
  assert.deepEqual(canceled, [first]);
  second.pendingReveal = 'another';
  await lifecycle.close(second.id, { force: true });
  assert.equal(second.pendingReveal, null);
  assert.ok(canceled.includes(second));
});

test('closing a group selects once and never starts another tab in the group', async () => {
  const { lifecycle, events, starts, open } = setup();
  const a = open('a'), b = open('b'), c = open('c'), d = open('d');
  lifecycle.activate(b.id);
  await lifecycle.start(b);
  const before = events.length;
  assert.equal(await lifecycle.closeTogether([b.id, c.id, b.id], 'repo'), true);
  await lifecycle.start(d);
  assert.deepEqual(lifecycle.order, [a.id, d.id]);
  assert.equal(lifecycle.activeId, d.id);
  assert.deepEqual(events.slice(before).filter(([name]) => name === 'activate'), [['activate', d.id]]);
  assert.deepEqual(starts.map(({ id }) => id), [b.id, d.id]);
});

test('group confirmation captures tab identities and suppresses a duplicate request', async () => {
  const approval = deferred();
  const { lifecycle, open } = setup({ confirmTogether: () => approval.promise });
  const a = open('a'), b = open('b');
  const pending = lifecycle.closeTogether([a.id, b.id], 'repo');
  assert.equal(await lifecycle.closeTogether([a.id, b.id], 'repo'), false);
  await lifecycle.close(a.id, { force: true });
  const replacement = open('a');
  approval.resolve(true);
  assert.equal(await pending, true);
  assert.deepEqual([...lifecycle.tabs.values()], [replacement]);
  assert.equal(lifecycle.closingTogether, null);
});

test('a group close leaves the tabs whose run changed during the confirmation', async () => {
  const approval = deferred();
  const { lifecycle, events, open } = setup({ confirmTogether: () => approval.promise });
  const [same, restarted, started, idle] = ['a', 'b', 'c', 'd'].map((name) => open(name));
  await lifecycle.start(same);
  await lifecycle.start(restarted);
  const pending = lifecycle.closeTogether([same, restarted, started, idle].map((tab) => tab.id), 'repo');
  await lifecycle.restartNow(restarted);
  await lifecycle.start(started);
  const before = events.length;
  approval.resolve(true);
  assert.equal(await pending, true);
  assert.deepEqual([...lifecycle.tabs.values()], [restarted, started]);
  assert.deepEqual([restarted.server, started.server], ['running', 'running']);
  assert.deepEqual(events.slice(before).filter(([name]) => name === 'stop'), [['stop', same.id]]);
});

test('a canceled group close can be requested again', async () => {
  const { lifecycle, deps, open } = setup({ confirmTogether: async () => false });
  const tab = open('a');
  assert.equal(await lifecycle.closeTogether([tab.id], 'repo'), false);
  assert.equal(lifecycle.tabs.get(tab.id), tab);
  deps.confirmTogether = async () => true;
  assert.equal(await lifecycle.closeTogether([tab.id], 'repo'), true);
  assert.equal(lifecycle.activeId, null);
});

test('extension switching blocks starts until the caller resumes them', async () => {
  const { lifecycle, deps, starts, open } = setup({ canStart: () => false });
  const tab = open('a');
  lifecycle.activate(tab.id);
  await lifecycle.start(tab);
  assert.equal(tab.server, 'sleeping');
  assert.equal(starts.length, 0);
  deps.canStart = () => true;
  await lifecycle.start(tab);
  assert.equal(tab.server, 'running');
  lifecycle.stop(tab);
  assert.equal(tab.server, 'stopped');
  await lifecycle.start(tab);
  assert.equal(starts.length, 2);
});

test('opening, switching to and closing a tab use it; a restore and a repository lookup do not', async () => {
  const used = [];
  const f = setup({ used: (tab) => { if (tab.usedAt) used.push(path.basename(tab.folder)); } });
  f.lifecycle.restore({ tabs: [{ folder: folder('a') }, { folder: folder('b') }], active: folder('a') }, () => true);
  await flush();
  const [a, b] = f.lifecycle.order.map((id) => f.lifecycle.tabs.get(id));
  assert.ok(a.usedAt, 'the tab restored in front');
  assert.equal(b.usedAt, undefined);
  assert.equal(used.includes('b'), false);
  await f.lifecycle.lookupRepo(b);
  assert.equal(b.usedAt, undefined);
  assert.equal(used.includes('b'), false);

  const seen = () => used.splice(0);
  seen();
  f.lifecycle.activate(b.id);
  assert.deepEqual(seen(), ['b']);
  const background = f.lifecycle.open(folder('c'), { activate: false });
  assert.deepEqual(seen(), ['c']);
  assert.ok(f.lifecycle.tabs.get(background).usedAt);
  await flush();
  seen();
  await f.lifecycle.close(background, { force: true });
  assert.deepEqual(seen(), ['c']);
});

function restoreFixture(t, { count = 60, failAt = 0, present = () => true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tabs.json');
  const tabs = Array.from({ length: count }, (_, i) => ({
    folder: folder(String(i)), provider: 'codex', port: 4100 + i,
    conversations: [{ agent: 'codex', threadId: `thread-${i}`, title: 'Saved', cwd: folder(String(i)),
      ...(i === 0 ? { singleFolder: true } : {}) }],
  }));
  const repo = folder('primary').toLowerCase();
  const saved = { tabs, active: tabs.at(-1)?.folder || null, ports: { [folder('closed')]: 4900 },
    panelWidths: { code: { chat: 420, sidebar: 260 }, review: { chat: null, sidebar: null } }, repoUsed: { [repo]: 123 } };
  fs.writeFileSync(file, JSON.stringify(saved));
  const { lifecycle, deps } = setup({ canStart: () => false });
  const writes = [];
  const panelWidths = createPanelWidths({ tabs: lifecycle.tabs, inFront: () => false, save: () => {} });
  const store = createTabStore({ file, lifecycle, panelWidths, present,
    write: async (name, text) => {
      writes.push(JSON.parse(text));
      fs.writeFileSync(name, text);
    } });
  deps.save = store.save;
  const restore = deps.restoreMetadata;
  let restored = 0;
  deps.restoreMetadata = (tab, entry) => {
    if (++restored === failAt) throw new Error('metadata failed');
    restore(tab, entry);
  };
  return { lifecycle, store, saved, writes, disk: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('restoring 60 tabs publishes one complete session before normal saves resume', async (t) => {
  const { lifecycle, store, saved, writes } = restoreFixture(t);
  await store.readSession();
  store.restore();
  await flush();
  assert.equal(writes.length, 1);
  const [snapshot] = writes;
  assert.deepEqual(snapshot.tabs.map(({ folder, port, provider, conversations }) =>
    [folder, port, provider, conversations[0].threadId]), saved.tabs.map((tab) =>
    [tab.folder, tab.port, tab.provider, tab.conversations[0].threadId]));
  assert.equal(snapshot.tabs[0].conversations[0].singleFolder, true);
  assert.equal(snapshot.tabs[1].conversations[0].singleFolder, undefined);
  assert.equal(snapshot.active, saved.active);
  assert.deepEqual(snapshot.ports, saved.ports);
  assert.deepEqual(snapshot.panelWidths, saved.panelWidths);
  assert.deepEqual(snapshot.repoUsed, saved.repoUsed);
  lifecycle.activate(lifecycle.order[0]);
  await flush();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].active, saved.tabs[0].folder);
});

test('a failure on tab four keeps the previous session through cleanup and quit', async (t) => {
  const { lifecycle, store, saved, writes, disk } = restoreFixture(t, { failAt: 4 });
  await store.readSession();
  assert.throws(() => store.restore(), /metadata failed/);
  await flush();
  assert.equal(lifecycle.order.length, 4);
  assert.equal(writes.length, 0);
  await lifecycle.close(lifecycle.order[0], { force: true });
  lifecycle.shutdown();
  await store.save();
  assert.deepEqual(writes, []);
  assert.deepEqual(disk(), saved);
});

test('empty sessions and missing folders publish only the surviving tabs', async (t) => {
  for (const count of [0, 2]) {
    const { store, writes } = restoreFixture(t, { count, present: (dir) => dir !== folder('1') });
    await store.readSession();
    store.restore();
    await flush();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].tabs.map((tab) => tab.folder), count ? [folder('0')] : []);
    assert.equal(writes[0].active, count ? folder('0') : null);
  }
});

test('one restore checks each exact path once and keeps port ownership without probing WSL', () => {
  const { lifecycle, events } = setup({ canStart: () => false, resolveFolder: (dir) => dir });
  const a = folder('a'), missing = folder('missing'), closed = folder('closed');
  const wsl = '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo';
  const checks = [];
  const local = [];
  lifecycle.restore({
    tabs: [{ folder: a, port: 4100 }, { folder: missing, port: 4101 }, { folder: wsl, port: 4102 }],
    active: missing,
    ports: { [closed]: 4103, [folder('old')]: 4100 },
  }, (dir) => {
    checks.push(dir);
    if (parseWslPath(dir)) return true;
    local.push(dir);
    return dir === a || dir === closed;
  });
  assert.deepEqual(checks, [closed, folder('old'), a, missing, wsl]);
  assert.deepEqual(local, [closed, folder('old'), a, missing]);
  assert.deepEqual(lifecycle.snapshot().tabs.map(({ folder, port }) => [folder, port]), [[a, 4100], [wsl, 4102]]);
  assert.deepEqual(lifecycle.snapshot().ports, { [closed]: 4103 });
  assert.equal(lifecycle.snapshot().active, a);
  assert.deepEqual(events.filter(([name]) => name === 'clearStorage'), [['clearStorage', [4101]]]);
});

test('a later restore checks again and distinguishes paths with different casing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-presence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const next = path.join(dir, 'new');
  const upper = path.join(dir, 'NEW');
  const saved = { tabs: [{ folder: next, port: 4200 }], ports: { [upper]: 4201 } };
  const { lifecycle } = setup({ canStart: () => false });
  // Simulate case-sensitive storage even on a case-insensitive host.
  const present = (name) => name !== upper && fs.existsSync(name);
  lifecycle.restore(saved, present);
  assert.deepEqual(lifecycle.order, []);
  fs.mkdirSync(next);
  lifecycle.restore(saved, present);
  assert.equal(lifecycle.activeId, next.toLowerCase());
  assert.equal(lifecycle.ports.port(lifecycle.activeId), 4200);
});

test('restore keeps background tabs lazy, metadata and ports, and clears absent folders', async () => {
  const { lifecycle, starts, sessions, events } = setup();
  const a = folder('a'), b = folder('b'), closed = folder('closed'), gone = folder('gone');
  const conversations = [{ agent: 'codex', threadId: 'thread-1', title: 'Saved conversation', cwd: a }];
  lifecycle.restore({
    tabs: [{ folder: a, port: 4200, provider: 'codex', conversations }, { folder: b, port: 4201, provider: 'claude' }, { folder: gone, port: 4202 }],
    active: b,
    ports: { [closed]: 4203 },
  }, (dir) => dir !== gone);
  const active = lifecycle.tabs.get(b.toLowerCase());
  await lifecycle.start(active);
  const snapshot = lifecycle.snapshot();
  assert.equal(starts.length, 1);
  assert.equal(starts[0].dir, b);
  assert.equal(starts[0].port, 4201);
  assert.deepEqual(starts[0].options.avoid, new Set([4200, 4203]));
  assert.equal(lifecycle.tabs.get(a.toLowerCase()).server, 'sleeping');
  assert.equal(snapshot.tabs[0].provider, 'codex');
  assert.equal(sessions.history(a.toLowerCase()).length, 1);
  assert.equal(snapshot.tabs[0].conversations[0].threadId, 'thread-1');
  assert.equal(snapshot.active, b);
  assert.deepEqual(snapshot.ports, { [closed]: 4203 });
  assert.ok(events.some(([name, ports]) => name === 'clearStorage' && ports.includes(4202)));
});

test('legacy restore and a missing active folder select the first surviving tab', async () => {
  const { lifecycle, starts } = setup();
  lifecycle.restore({ tabs: [folder('a'), folder('b')], active: folder('gone') }, () => true);
  await lifecycle.start(lifecycle.tabs.get(lifecycle.activeId));
  assert.equal(lifecycle.activeId, folder('a').toLowerCase());
  assert.deepEqual(starts.map(({ dir }) => dir), [folder('a')]);
});

test('shutdown cancels a gated start and keeps the tab for the next session', async () => {
  const gate = new StartupGate();
  const f = setup({ prepare: () => gate.wait() });
  const tab = f.open('pending', { start: true });
  const pending = f.lifecycle.start(tab);
  await flush();
  assert.equal(tab.preparing, true);
  f.lifecycle.shutdown();
  await pending;
  await f.lifecycle.start(tab);
  assert.equal(f.lifecycle.runs.size, 0);
  assert.equal(f.starts.length, 0);
  assert.deepEqual(f.lifecycle.order, [tab.id]);
});

test('startup publishes reveal milestones and immediately cancels a failed start', async () => {
  const events = [];
  const { lifecycle, manager, open } = setup({
    revealProgress: (_tab, event) => events.push(event),
    cancelReveal: (_tab, reason) => events.push(reason),
  });
  manager.start = async (_id, _dir, _port, options) => {
    options.onProgress('Preparing');
    options.onStage({ phase: 'transfer', queue: ['private-extension'], index: 0 });
    return { port: 4000 };
  };
  await lifecycle.start(open('success'));
  assert.deepEqual(events, ['progress', 'transfer', 'connecting', 'running']);
  manager.start = async () => { throw new Error('startup failed'); };
  await lifecycle.start(open('failed'));
  assert.equal(events.at(-1), 'startup-failed');
});

test('a helper that registers during reload confirmation prevents the reload', async () => {
  const { lifecycle, events, open } = setup();
  const tab = open('late');
  await lifecycle.start(tab);
  assert.equal(await lifecycle.reload(tab, () => false), false);
  assert.equal(events.some(([event]) => event === 'reload'), false);
});

test('the cover stays after the load while the tab is not yet ready to show', async () => {
  for (const ending of ['ready', 'stop']) {
    const shown = deferred();
    let startups = 0;
    const f = setup({ holdCover: () => shown.promise, startupChanged: () => startups++ });
    const tab = f.open('a', { start: true, activate: true });
    await f.lifecycle.start(tab);
    await flush();
    assert.equal(tab.startup.stage.phase, 'chat');
    const before = startups;
    if (ending === 'stop') f.lifecycle.stop(tab);
    else shown.resolve();
    await flush();
    if (ending === 'stop') shown.resolve();
    await flush();
    assert.equal(tab.startup, null);
    assert.ok(ending === 'stop' || startups > before);
  }
});

test('an aborted load takes the cover off without waiting', async () => {
  const f = setup({ holdCover: () => assert.fail('not held'), navigate: () => Promise.reject(new Error('aborted')) });
  const tab = f.open('a', { start: true, activate: true });
  await f.lifecycle.start(tab);
  await flush();
  assert.equal(tab.startup, null);
});

test('a page loaded again is covered until its chat shows, and only the last load ends the cover', async () => {
  const holds = [];
  const f = setup({ holdCover: () => { const hold = deferred(); holds.push(hold); return hold.promise; } });
  const tab = f.open('a', { start: true, activate: true });
  await f.lifecycle.start(tab);
  await flush();
  f.lifecycle.reloaded(tab);
  assert.equal(holds.length, 2, 'the first page is replaced while still covered');
  holds[0].resolve();
  await flush();
  assert.equal(tab.startup.stage.phase, 'chat');
  holds[1].resolve();
  await flush();
  assert.equal(tab.startup, null);
  f.lifecycle.reloaded(tab);
  assert.equal(tab.startup.stage.phase, 'chat');
  f.lifecycle.stop(tab);
  f.lifecycle.reloaded(tab);
  assert.equal(tab.startup, null, 'the page shown for a stopped tab needs no cover');
});

test('the first load of a page and a reload in Code get no cover of their own', async () => {
  let startup;
  const f = setup({ navigate: (tab) => { f.lifecycle.reloaded(tab); startup = tab.startup; } });
  const tab = f.open('a', { start: true, activate: true });
  await f.lifecycle.start(tab);
  assert.equal(startup.stage.phase, 'connecting', 'the startup cover is left as it is');
  await flush();
  assert.equal(tab.startup, null);
  f.lifecycle.reloaded(tab);
  assert.equal(tab.startup, null);
});

test('a tab that chose no account shows the standard sign-in of every agent with accounts', async (t) => {
  addSampleAgent(t, {
    accounts: { home: 'SAMPLE_HOME', conflicts: [], statusArgs: [], isSignedIn: () => true },
    usage: { label: () => 'Sample', tracker: () => ({ providerView: () => ({ windows: ['own'], status: '' }), unpolledView: () => null }) },
  });
  const accountUsage = new AccountUsage({ trackers: usageTrackers(), betaEnabled: () => true });
  const shown = (tab) => accountUsage.view(tab, ['sample']).usage[0].windows;
  const f = setup();
  f.lifecycle.restore({ tabs: [{ folder: folder('restored'), conversations: [{ agent: 'claude', sessionId: 'old' }] }] }, () => true);
  assert.deepEqual(shown(f.lifecycle.tabs.get(folder('restored').toLowerCase())), ['own']);
  const started = f.open('app');
  await f.lifecycle.start(started);
  assert.deepEqual(shown(started), ['own']);
});

test('closing a disconnected SSH tab waits for a successful stop before forgetting it', async () => {
  const errors = [];
  const report = error => errors.push(error.message);
  const { lifecycle, manager, open } = setup({ stopFailed: report, groupStopFailed: ({ error }) => report(error) });
  const tab = open('remote');
  manager.persistent = true;
  manager.stopPersistentTab = async () => { throw new Error('offline'); };
  await lifecycle.close(tab.id);
  assert.equal(await lifecycle.closeTogether([tab.id], 'repo'), false);
  await assert.rejects(lifecycle.close(tab.id, { force: true }), /offline/);
  assert.deepEqual(errors, ['offline', 'offline']);
  assert.equal(lifecycle.tabs.get(tab.id), tab);
  const done = deferred();
  manager.stopPersistentTab = (id, dir) => {
    assert.deepEqual([id, dir], [tab.id, tab.folder]);
    return done.promise;
  };
  const closing = lifecycle.close(tab.id);
  await flush();
  assert.equal(lifecycle.tabs.get(tab.id), tab);
  done.resolve();
  await closing;
  assert.equal(lifecycle.tabs.has(tab.id), false);
});

// A running SSH tab whose stop waits for `stopping`; `ended` is the exit its host reports.
async function setupStopping(overrides) {
  const f = setup(overrides);
  const stopping = deferred();
  const stopped = [];
  Object.assign(f.manager, { persistent: true, stopPersistentTab: (id) => { stopped.push(id); return stopping.promise; } });
  const tab = f.open('remote');
  await f.lifecycle.start(tab);
  const run = f.lifecycle.runs.get(tab.id);
  return { ...f, tab, stopping, stopped, ended: () => f.lifecycle.exited(tab.id, 0, run) };
}

for (const force of [false, true]) {
  test(`a persistent stop closes the tab when its own run ends, not one that replaced it${force ? ', also when forced' : ''}`, async () => {
    const errors = [];
    const closing = async (meanwhile) => {
      const f = await setupStopping({ stopFailed: (error) => errors.push(error.message) });
      const pending = f.lifecycle.close(f.tab.id, { force });
      await flush();
      assert.deepEqual(f.stopped, [f.tab.id]);
      await meanwhile(f);
      const before = f.events.length;
      f.stopping.resolve();
      await pending;
      return { ...f, after: f.events.slice(before).map(([name]) => name) };
    };
    const kept = await closing(async () => {});
    assert.equal(kept.lifecycle.tabs.size, 0);
    assert.ok(kept.after.includes('stop'));
    const ended = await closing(async (f) => f.ended());
    assert.equal(ended.lifecycle.tabs.size, 0);
    assert.ok(!ended.after.includes('stop'));
    const reconnected = await closing(async (f) => { f.ended(); await f.lifecycle.start(f.tab); });
    assert.equal(reconnected.lifecycle.tabs.get(reconnected.tab.id), reconnected.tab);
    assert.equal(reconnected.tab.server, 'running');
    assert.deepEqual(reconnected.after, []);
    let reopened;
    const replaced = await closing(async (f) => {
      f.lifecycle.closeNow([f.tab]);
      reopened = f.open('remote');
      await flush();
    });
    assert.deepEqual([...replaced.lifecycle.tabs.values()], [reopened]);
    assert.deepEqual(replaced.after, []);
    assert.deepEqual(errors, []);
  });
}

test('a tab replaced while its last start ends is not stopped on the host', async () => {
  const { lifecycle, manager, open } = setup();
  const answer = deferred();
  const stopped = [];
  manager.start = () => answer.promise;
  Object.assign(manager, { persistent: true, stopPersistentTab: async (id) => { stopped.push(id); } });
  const tab = open('remote');
  lifecycle.start(tab);
  await flush();
  const pending = lifecycle.close(tab.id);
  await flush();
  lifecycle.closeNow([tab]);
  const replacement = open('remote');
  answer.resolve({ port: 4001, cookie: {} });
  await pending;
  assert.deepEqual(stopped, []);
  assert.deepEqual([...lifecycle.tabs.values()], [replacement]);
});

test('a group close takes a tab whose run its persistent stop ended, and leaves a local one restarted meanwhile', async () => {
  const f = await setupStopping();
  const local = { ...f.manager, persistent: false };
  f.deps.managerFor = (tab) => (tab.name === 'remote' ? f.manager : local);
  const quiet = f.open('quiet'), restarted = f.open('restarted');
  await f.lifecycle.start(quiet);
  await f.lifecycle.start(restarted);
  const pending = f.lifecycle.closeTogether([f.tab.id, quiet.id, restarted.id], 'repo');
  await flush();
  assert.deepEqual(f.stopped, [f.tab.id]);
  f.ended();
  await f.lifecycle.restartNow(restarted);
  f.stopping.resolve();
  assert.equal(await pending, true);
  assert.deepEqual([...f.lifecycle.tabs.values()], [restarted]);
});

test('a group close does not stop a persistent editor that restarted during the confirmation', async () => {
  const approval = deferred();
  const f = await setupStopping({ confirmTogether: () => approval.promise });
  f.stopping.resolve();
  const pending = f.lifecycle.closeTogether([f.tab.id], 'repo');
  await f.lifecycle.restartNow(f.tab);
  approval.resolve(true);
  assert.equal(await pending, true);
  assert.deepEqual(f.stopped, []);
  assert.deepEqual([...f.lifecycle.tabs.values()], [f.tab]);
  assert.equal(f.tab.server, 'running');
});

test('a group close stops nothing else when a persistent stop fails or its tab reconnects, and can be asked again', async () => {
  for (const outcome of ['failed', 'reconnected']) {
    const errors = [];
    const f = await setupStopping({ groupStopFailed: ({ failed, error }) => errors.push([failed.name, error?.message]) });
    const second = f.open('second');
    const ids = [f.tab.id, second.id];
    const pending = f.lifecycle.closeTogether(ids, 'repo');
    await flush();
    if (outcome === 'failed') f.stopping.reject(new Error('offline'));
    else {
      f.ended();
      await f.lifecycle.start(f.tab);
      f.stopping.resolve();
    }
    assert.equal(await pending, false, outcome);
    assert.deepEqual(errors, [['remote', outcome === 'failed' ? 'offline' : undefined]]);
    assert.deepEqual(f.stopped, [f.tab.id]);
    assert.deepEqual([...f.lifecycle.tabs.values()], [f.tab, second], outcome);
    assert.equal(f.tab.server, 'running');
    f.manager.stopPersistentTab = async () => {};
    assert.equal(await f.lifecycle.closeTogether(ids, 'repo'), true);
    assert.equal(f.lifecycle.tabs.size, 0);
  }
});

async function setupGroup(names, overrides) {
  const reports = [];
  const f = setup({ groupStopFailed: (report) => reports.push(report), ...overrides });
  const stops = [];
  Object.assign(f.manager, { persistent: true, stopPersistentTab: (id) => {
    const stop = { id, ...deferred() };
    stops.push(stop);
    return stop.promise;
  } });
  const tabs = names.map((name) => f.open(name));
  for (const tab of tabs) await f.lifecycle.start(tab);
  const runs = tabs.map((tab) => f.lifecycle.runs.get(tab.id));
  // The host reports the editor's exit, before or after it acknowledges the stop.
  const exit = (i) => f.lifecycle.exited(tabs[i].id, 0, runs[i]);
  const answer = async (i, error) => {
    const stop = stops.findLast(({ id }) => id === tabs[i].id);
    if (error) stop.reject(error); else stop.resolve();
    await flush();
  };
  return { ...f, tabs, ids: tabs.map((tab) => tab.id), reports, exit, answer, stopped: () => stops.map(({ id }) => id),
    open: () => [...f.lifecycle.tabs.values()].map((tab) => tab.name) };
}

for (const failing of [0, 1, 2]) {
  test(`a group close whose stop ${failing + 1} of 3 fails closes only the tabs that stopped, and a retry takes the rest`, async () => {
    const f = await setupGroup(['a', 'b', 'c']);
    const offline = new Error('offline');
    const pending = f.lifecycle.closeTogether(f.ids, 'repo');
    await flush();
    for (let i = 0; i < failing; i++) { f.exit(i); await f.answer(i); }
    await f.answer(failing, offline);
    assert.equal(await pending, false);
    assert.deepEqual(f.stopped(), f.ids.slice(0, failing + 1));
    assert.deepEqual(f.open(), ['a', 'b', 'c'].slice(failing));
    assert.deepEqual(f.reports, [{ failed: f.tabs[failing], error: offline, closed: f.tabs.slice(0, failing), restarted: [], untouched: f.tabs.slice(failing + 1) }]);
    assert.ok(f.tabs.slice(failing).every((tab) => tab.server === 'running'));
    const again = f.lifecycle.closeTogether(f.ids, 'repo');
    await flush();
    for (let i = failing; i < 3; i++) { f.exit(i); await f.answer(i); }
    assert.equal(await again, true);
    assert.deepEqual(f.stopped().slice(failing + 1), f.ids.slice(failing));
    assert.deepEqual(f.open(), []);
    assert.equal(f.reports.length, 1);
    assert.equal(f.starts.length, 3, 'no editor starts again');
  });
}

test('a group close leaves the local tabs open when a persistent stop fails', async () => {
  const f = await setupGroup(['local', 'a', 'b']);
  f.deps.managerFor = (tab) => (tab.name === 'local' ? { ...f.manager, persistent: false } : f.manager);
  const pending = f.lifecycle.closeTogether(f.ids, 'repo');
  await flush();
  await f.answer(1);
  await f.answer(2, new Error('offline'));
  assert.equal(await pending, false);
  assert.deepEqual(f.open(), ['local', 'b']);
  assert.equal(f.tabs[0].server, 'running');
  assert.deepEqual(f.reports[0].untouched, [f.tabs[0]]);
});

test('a group close takes a tab whose exit arrives after its stop was acknowledged', async () => {
  const f = await setupGroup(['a', 'b']);
  const pending = f.lifecycle.closeTogether(f.ids, 'repo');
  await flush();
  await f.answer(0);
  f.exit(0);
  await f.answer(1);
  assert.equal(await pending, true);
  assert.deepEqual(f.open(), []);
});

test('a group close still tries the tabs that disconnected before their turn, and reports the failure', async () => {
  const f = await setupGroup(['a', 'b', 'c']);
  const pending = f.lifecycle.closeTogether(f.ids, 'repo');
  await flush();
  for (const i of [0, 1, 2]) f.exit(i);
  await f.answer(0);
  await f.answer(1, new Error('offline'));
  assert.equal(await pending, false);
  assert.deepEqual(f.open(), ['b', 'c']);
  assert.deepEqual([f.reports[0].failed, f.reports[0].untouched], [f.tabs[1], [f.tabs[2]]]);
});

for (const startsAgain of [true, false]) {
  for (const fails of [true, false]) {
    test(`a group close leaves a stopped tab that was selected again meanwhile${startsAgain ? '' : ', even if it could not start'}${fails ? ', when a later stop fails' : ''}`, async () => {
      const f = await setupGroup(['a', 'b']);
      const pending = f.lifecycle.closeTogether(f.ids, 'repo');
      await flush();
      f.exit(0);
      await f.answer(0);
      const { start } = f.manager;
      if (!startsAgain) f.manager.start = async () => { throw new Error('offline'); };
      f.lifecycle.activate(f.ids[0]);
      await f.lifecycle.starts.get(f.ids[0]);
      f.manager.start = start;
      await f.answer(1, fails && new Error('offline'));
      assert.equal(await pending, !fails);
      assert.deepEqual(f.open(), fails ? ['a', 'b'] : ['a']);
      assert.equal(f.tabs[0].server, startsAgain ? 'running' : 'error');
      if (fails) assert.deepEqual([f.reports[0].closed, f.reports[0].restarted], [[], [f.tabs[0]]]);
      else assert.deepEqual(f.reports, []);
    });
  }
}

test('a group close leaves a suspended local tab that was selected meanwhile but could not start', async () => {
  const f = await setupGroup(['a', 'local']);
  f.deps.managerFor = (tab) => (tab.name === 'local' ? { ...f.manager, persistent: false } : f.manager);
  await f.lifecycle.suspend(f.tabs[1]);
  const pending = f.lifecycle.closeTogether(f.ids, 'repo');
  await flush();
  f.deps.managerFor = (tab) => ({ ...f.manager, persistent: tab.name === 'a', start: async () => { throw new Error('offline'); } });
  f.lifecycle.activate(f.ids[1]);
  await f.lifecycle.starts.get(f.ids[1]);
  await f.answer(0);
  assert.equal(await pending, true);
  assert.deepEqual(f.open(), ['local']);
});

test('a group close leaves a tab that was reopened after its editor stopped', async () => {
  const f = await setupGroup(['a', 'b']);
  const pending = f.lifecycle.closeTogether(f.ids, 'repo');
  await flush();
  await f.answer(0);
  f.lifecycle.closeNow([f.tabs[0]]);
  const reopened = f.lifecycle.tabs.get(f.lifecycle.open(folder('a'), { activate: false, start: false }));
  await f.answer(1);
  assert.equal(await pending, true);
  assert.deepEqual([...f.lifecycle.tabs.values()], [reopened]);
});

test('a group close goes on when a tab was closed on its own during its stop', async () => {
  const f = await setupGroup(['a', 'b']);
  const pending = f.lifecycle.closeTogether(f.ids, 'repo');
  await flush();
  f.lifecycle.closeNow([f.tabs[0]]);
  await f.answer(0);
  await f.answer(1);
  assert.equal(await pending, true);
  assert.deepEqual(f.open(), []);
  assert.deepEqual(f.reports, []);
});

test('closing the tab in front on its own does not start a tab that a group close is stopping', async () => {
  const f = await setupGroup(['front', 'a', 'b']);
  f.lifecycle.activate(f.ids[0]);
  const pending = f.lifecycle.closeTogether(f.ids.slice(1), 'repo');
  await flush();
  f.exit(1);
  await f.answer(1);
  const before = f.starts.length;
  f.lifecycle.closeNow([f.tabs[0]]);
  assert.equal(f.lifecycle.activeId, f.ids[2], 'a running tab comes to the front');
  await f.answer(2);
  assert.equal(await pending, true);
  assert.equal(f.starts.length, before);
  assert.deepEqual(f.open(), []);
});

test('a group close that fails does not bring a stopped or suspended tab of the group to the front, which would start its editor', async () => {
  for (const [outside, asleep] of [[true, 'stopped'], [false, 'stopped'], [false, 'sleeping']]) {
    const f = await setupGroup(['a', 'b', 'c']);
    if (asleep === 'stopped') f.lifecycle.stop(f.tabs[2]);
    else await f.lifecycle.suspend(f.tabs[2]);
    const other = outside && f.lifecycle.open(folder('other'), { activate: false, start: false });
    f.lifecycle.activate(f.ids[0]);
    const before = f.starts.length;
    const pending = f.lifecycle.closeTogether(f.ids, 'repo');
    await flush();
    f.exit(0);
    await f.answer(0);
    // The editor stopped, but the answer was lost.
    f.exit(1);
    await f.answer(1, new Error('offline'));
    assert.equal(await pending, false);
    assert.deepEqual(f.tabs.slice(1).map((tab) => tab.server), ['stopped', asleep]);
    assert.equal(f.lifecycle.activeId, outside ? other : null);
    assert.deepEqual(f.starts.slice(before).map(({ id }) => id), outside ? [other] : []);
  }
});

test('a run check holds until its tab closes, reopens, restarts, sleeps or loses its server', async (t) => {
  const changes = {
    close: ({ lifecycle, tab }) => lifecycle.close(tab.id),
    reopen: async ({ lifecycle, tab, open }) => {
      await lifecycle.close(tab.id);
      const reopened = open('same');
      assert.equal(reopened.id, tab.id);
      await lifecycle.start(reopened);
    },
    restart: ({ lifecycle, tab }) => lifecycle.restart(tab),
    suspend: ({ lifecycle, tab }) => lifecycle.suspend(tab),
    exit: ({ lifecycle, tab }) => lifecycle.exited(tab.id, 1, lifecycle.runs.get(tab.id)),
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async () => {
    const f = setup();
    const tab = f.open('same');
    const sleeping = f.lifecycle.runCheck(tab);
    assert.equal(sleeping(), true);
    const started = f.lifecycle.start(tab);
    const check = f.lifecycle.runCheck(tab);
    await started;
    f.open('other');
    assert.deepEqual([sleeping(), check()], [false, true]);
    await change({ ...f, tab });
    assert.equal(check(), false);
  });
});

test('a lost persistent SSH connection replaces the stale view and selecting the tab reconnects', async () => {
  const { lifecycle, events, manager, open, starts } = setup();
  manager.persistent = true;
  const tab = open('ssh');
  await lifecycle.start(tab);
  const old = lifecycle.runs.get(tab.id);
  lifecycle.exited(tab.id, 'SSH connection ended', old);
  assert.match(tab.error, /reconnect/);
  assert.deepEqual(events.filter(event => event[0] === 'placeholder').at(-1), ['placeholder', tab.id, 'disconnected', tab.error]);
  lifecycle.activate(tab.id);
  await lifecycle.starts.get(tab.id);
  lifecycle.exited(tab.id, 'late exit', old);
  assert.equal(tab.server, 'running');
  assert.equal(starts.length, 2);
});

test('a surviving helper is asked to re-register only after the resumed tab accepts helper events', async () => {
  const { manager, lifecycle, open } = setup();
  const tab = open('ssh');
  const states = [];
  manager.start = async () => ({ port: 5200, connected: () => states.push(tab.server) });
  await lifecycle.start(tab);
  assert.deepEqual(states, ['running']);
});
