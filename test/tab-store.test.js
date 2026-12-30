const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createPanelWidths } = require('../src/conversations/panel-widths');
const { REPO_USED_LIMIT, createTabStore } = require('../src/tabs/tab-store');

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-tabs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tabs.json');
  const restored = [];
  const lifecycle = {
    snapshot: () => ({ tabs: [{ folder: '/src/app' }], ports: { t1: 4000 } }),
    restore: (saved, present) => restored.push({ saved, present }),
  };
  const panelWidths = createPanelWidths({ tabs: new Map(), inFront: () => false, save: () => {} });
  const store = createTabStore({ file, lifecycle, panelWidths, present: () => true, ...options });
  return { store, file, restored, panelWidths };
}

test('the tabs, the repositories used, and the panel widths are saved together', async (t) => {
  const { store, file, panelWidths } = setup(t);
  store.markTabUsed({ repo: '/src/App', folder: '/src/App', usedAt: 1 });
  store.markTabUsed({ repo: null, folder: '/notes', usedAt: 2 });
  // Still being looked up, or not used by the user: nothing.
  store.markTabUsed({ repo: undefined, folder: '/src/other', usedAt: 3 });
  store.markTabUsed({ repo: '/src/restored', folder: '/src/restored' });
  panelWidths.remember({ chat: 420, sidebar: 260 });
  await store.save();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.tabs, [{ folder: '/src/app' }]);
  assert.deepEqual(saved.repoUsed, { '/notes': 2, '/src/app': 1 });
  assert.deepEqual(saved.panelWidths, { code: { chat: 420, sidebar: 260 }, review: { chat: null, sidebar: null } });
});

test('only the repositories used last are kept', async (t) => {
  const { store, file } = setup(t);
  for (let i = 0; i < REPO_USED_LIMIT + 3; i++) {
    const tab = { repo: `/src/r${i}`, folder: `/src/r${i}`, usedAt: i + 1 };
    store.markTabUsed(tab);
    store.markTabPrompted(tab, i + 1);
  }
  await store.save();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const times of [saved.repoUsed, saved.repoPrompted]) {
    assert.equal(Object.keys(times).length, REPO_USED_LIMIT);
    assert.equal('/src/r0' in times, false);
  }
});

test('a project keeps its latest times after its tab is gone and across a restart', async (t) => {
  const { store, file } = setup(t);
  const worktree = { repo: '/src/App', folder: '/src/app-fix', usedAt: 20 };
  store.markTabPrompted(worktree, 30);
  store.markTabUsed(worktree);
  // An older time from another worktree of the project changes nothing; nor does no prompt.
  const primary = { repo: '/src/app', folder: '/src/app', usedAt: 10 };
  store.markTabPrompted(primary, 5);
  store.markTabPrompted(primary, 0);
  store.markTabUsed(primary);
  // A restored WSL tab is grouped by its saved repository until Git answers.
  store.markTabPrompted({ sidebarRepo: '/src/wsl', repo: null, folder: '/src/wsl-fix' }, 7);
  store.markTabPrompted({ repo: null, folder: '/notes' }, 8);
  store.markTabPrompted({ folder: '/src/pending' }, 9);
  await store.save();
  const restarted = setup(t, { file }).store;
  await restarted.readSession();
  restarted.restore();
  assert.deepEqual(restarted.repoUsed(), { '/src/app': 20 });
  assert.deepEqual(restarted.repoPrompted(), { '/src/app': 30, '/notes': 8, '/src/wsl': 7 });
});

test('restoring takes back what was saved, and a missing or broken file changes nothing', async (t) => {
  const { store, file, restored, panelWidths } = setup(t);
  await store.readSession();
  store.restore();
  fs.writeFileSync(file, '{ broken');
  await store.readSession();
  store.restore();
  assert.equal(restored.length, 0);
  fs.writeFileSync(file, JSON.stringify({ tabs: [], repoUsed: { '/src/app': 5, '/bad': 'x' }, repoPrompted: { '/src/app': 4, '/bad': null }, panelWidths: { code: { chat: 300, sidebar: 250 } }, chatWidths: { '/src/app': 500 } }));
  await store.readSession();
  store.restore();
  assert.equal(restored.length, 1);
  assert.deepEqual(store.repoUsed(), { '/src/app': 5 });
  assert.deepEqual(store.repoPrompted(), { '/src/app': 4 });
  assert.deepEqual(panelWidths.toJSON().code, { chat: 300, sidebar: 250 });
});

test('the last save waits for a slow write, survives a failed save and restores on restart', async (t) => {
  let release;
  const delay = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const errors = [];
  const { store, file } = setup(t, {
    async write(name, text) {
      calls.push(JSON.parse(text).repoUsed);
      if (calls.length === 1) await delay;
      if (calls.length === 2) throw new Error('disk full');
      await fs.promises.writeFile(name, text);
    },
    onError: (error) => errors.push(error.message),
  });
  store.markTabUsed({ repo: '/one', usedAt: 1 });
  store.save();
  store.markTabUsed({ repo: '/two', usedAt: 2 });
  store.save();
  store.markTabUsed({ repo: '/three', usedAt: 3 });
  const closing = store.save();
  await Promise.resolve();
  assert.deepEqual(calls, [{ '/one': 1 }]);
  release();
  await closing;
  assert.deepEqual(errors, ['disk full']);
  const restarted = setup(t, { file }).store;
  await restarted.readSession();
  restarted.restore();
  assert.deepEqual(restarted.repoUsed(), { '/one': 1, '/two': 2, '/three': 3 });
});

test('a failed replacement cleans up its temporary file and the next save retries', async (t) => {
  const errors = [];
  const { store, file } = setup(t, { onError: (error) => errors.push(error) });
  fs.mkdirSync(file);
  await store.save();
  assert.equal(errors.length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['tabs.json']);
  fs.rmdirSync(file);
  await store.save();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tabs.length, 1);
});

test('the chosen view is saved, and read before the tabs are restored', async (t) => {
  const { store, file, restored } = setup(t);
  assert.equal(store.view(), 'code');
  await store.chooseView('review');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).view, 'review');
  let atRestore;
  const next = createTabStore({ file, lifecycle: { restore: () => { atRestore = next.view(); } },
    panelWidths: { load() {}, toJSON: () => ({}) }, present: () => true });
  await next.readSession();
  assert.equal(next.view(), 'review');
  assert.equal(atRestore, undefined, 'the window can choose a width without starting any tabs');
  next.restore();
  assert.equal(atRestore, 'review');
  assert.equal(restored.length, 0);
  for (const view of ['chat', 'code', 'nonsense', 3, undefined]) {
    fs.writeFileSync(file, JSON.stringify({ view }));
    await next.readSession();
    next.restore();
    assert.equal(next.view(), view === 'chat' ? 'chat' : 'code', String(view));
  }
});

// tabs.json whose reads end as `outcomes` says, the last one from then on: an error code, or
// 'ok' to read it. `waits`: how long the store waited before each further try.
function refusing(t, outcomes) {
  const waits = [];
  const made = setup(t, { wait: async (ms) => {
    await new Promise(setImmediate);
    waits.push(ms);
  } });
  const text = JSON.stringify({ tabs: [{ folder: '/src/saved' }], view: 'chat' });
  fs.writeFileSync(made.file, text);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...rest) => {
    if (name !== made.file) return read(name, ...rest);
    const outcome = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
    if (outcome === 'ok') return read(name, ...rest);
    throw Object.assign(new Error(outcome), { code: outcome });
  });
  return { ...made, waits, text, saved: () => read(made.file, 'utf8') };
}

test('tabs that another program holds for a moment come back (#771)', async (t) => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EIO']) {
    const { store, restored, saved } = refusing(t, [code, code, code, 'ok']);
    await store.readSession();
    assert.equal(store.view(), 'chat');
    store.restore();
    assert.deepEqual(restored[0].saved.tabs, [{ folder: '/src/saved' }]);
    await store.save();
    assert.deepEqual(JSON.parse(saved()).tabs, [{ folder: '/src/app' }]);
    assert.equal(store.unreadable(), false);
  }
});

test('tabs that cannot be read are kept, and the start waits for them only briefly (#771)', async (t) => {
  const { store, restored, waits, text, saved } = refusing(t, ['EBUSY']);
  await store.readSession();
  store.restore();
  assert.equal(restored.length, 0);
  await store.save();
  await store.chooseView('review');
  assert.equal(store.view(), 'review');
  assert.equal(saved(), text);
  assert.equal(store.unreadable(), true);
  assert.ok(waits.length > 3);
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 1500, String(waits));
});

test('a list that goes missing after it was refused does not count as a first start (#771)', async (t) => {
  const gone = refusing(t, ['EBUSY', 'ENOENT']);
  await gone.store.readSession();
  await gone.store.save();
  assert.equal(gone.saved(), gone.text);
  assert.equal(gone.store.unreadable(), true);
  const back = refusing(t, ['EBUSY', 'ENOENT', 'ENOENT', 'ok']);
  await back.store.readSession();
  back.store.restore();
  assert.deepEqual(back.restored[0].saved.tabs, [{ folder: '/src/saved' }]);
});

test('a missing or damaged list is not waited for, and the next save writes a new one (#771)', async (t) => {
  const missing = refusing(t, ['ENOENT']);
  await missing.store.readSession();
  await missing.store.save();
  assert.deepEqual(JSON.parse(missing.saved()).tabs, [{ folder: '/src/app' }]);
  assert.deepEqual(missing.waits, []);
  assert.equal(missing.store.unreadable(), false);
  for (const damaged of ['', '{ "tabs": [', 'null']) {
    const { store, file, waits, restored, saved } = refusing(t, ['ok']);
    fs.writeFileSync(file, damaged);
    await store.readSession();
    store.restore();
    assert.deepEqual(waits, []);
    assert.equal(restored.length, 0);
    await store.save();
    assert.deepEqual(JSON.parse(saved()).tabs, [{ folder: '/src/app' }]);
    assert.equal(store.unreadable(), false);
  }
});

test('tabs are not restored before the list has been read (#771)', async (t) => {
  const { store, restored } = refusing(t, ['EBUSY', 'ok']);
  const reading = store.readSession();
  assert.throws(() => store.restore(), /not been read/);
  await reading;
  store.restore();
  assert.equal(restored.length, 1);
});
