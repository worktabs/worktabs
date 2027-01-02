const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadConfig, saveConfig } = require('../src/config');
const { createSettingsActions } = require('../src/window/settings-actions');
const { settingsDialog } = require('../src/window/message-box');
const { FILE } = require('../src/usage/token-usage');
const { FILE: PULL_FILE, PullUsage } = require('../src/usage/pull-usage');
const { localSource } = require('../src/usage/usage-sources');
const { createUsageFeed } = require('../src/usage/usage-view');
const { tempDir } = require('./support');

function dashboard(dataDir, enabled, sources) {
  return createUsageFeed({
    enabled, tokens: { dataDir, sources }, knownFolders: () => [], activity: { entries: () => [] },
    pulls: { dataDir, remote: async () => null }, openSettings() {}, openPull() {},
  });
}

const prior = new Date(Date.now() - 7 * 86400000).toISOString();
const sample = (cwd, id = 'old') => JSON.stringify({ type: 'assistant', timestamp: prior, cwd, gitBranch: 'main',
  message: { id, model: 'opus', usage: { input_tokens: 7, output_tokens: 3 } } }) + '\n';

test('only explicit consent enables existing local and WSL history, including unrelated projects, across restarts', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json');
  const previous = process.env.WORKTABS_CONFIG;
  process.env.WORKTABS_CONFIG = file;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKTABS_CONFIG;
    else process.env.WORKTABS_CONFIG = previous;
  });
  const home = path.join(dir, 'home');
  const project = path.join(home, '.claude', 'projects', 'unrelated');
  fs.mkdirSync(project, { recursive: true });
  const unrelated = path.join(dir, 'unrelated');
  fs.writeFileSync(path.join(project, 'old.jsonl'), sample(unrelated));
  const archive = [
    { type: 'turn_context', timestamp: prior, payload: { model: 'gpt', cwd: '/work/other' } },
    { type: 'event_msg', timestamp: prior, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 5 },
      last_token_usage: { input_tokens: 3, output_tokens: 2 } } } },
  ].map(line => JSON.stringify(line) + '\n').join('');
  const reads = [];
  const local = localSource({ env: {}, home });
  const sources = () => [
    { ...local, list: async () => { reads.push('local'); return local.list(); } },
    { id: 'wsl:ubuntu', folder: cwd => cwd, list: async () => {
      reads.push('wsl');
      return [{ file: 'rollout-old.jsonl', kind: 'codex', size: archive.length, mtimeMs: Date.parse(prior) }];
    }, read: async () => Buffer.from(archive) },
  ];
  const load = () => loadConfig(dir, dir, true);
  const open = () => dashboard(dir, load().usageFromLogs, sources);
  async function checkOff() {
    const feed = open();
    await feed.scan();
    const data = await feed.data(null);
    assert.equal(data.usageFromLogs, false);
    assert.equal(data.rows, undefined);
    assert.deepEqual(data.time.rows, []);
    assert.equal(await feed.refresh(), false);
    assert.equal(await feed.refreshPulls(), false);
  }
  await checkOff();
  for (const legacy of [{ harnessRecord: true }, { usageFromLogs: 'true' }, { harnessRecord: false }]) {
    fs.writeFileSync(file, JSON.stringify(legacy));
    await checkOff();
  }
  assert.deepEqual(reads, []);
  const totals = path.join(dir, FILE);
  assert.equal(fs.existsSync(totals), false);
  const config = load();
  const feed = open();
  const { saveSettings } = createSettingsActions({
    config, saveConfig, tabs: new Map(), servers: () => null, wslServers: new Map(),
    usageChanged: () => feed.setEnabled(config.usageFromLogs),
  });
  const settingsOf = (loaded) => settingsDialog(loaded, { extensions: [], appVersion: '', canCheckApp: false, systemLanguage: 'en', focus: 'usageFromLogs' });
  const dialog = settingsOf(config);
  assert.equal(dialog.focus, 'usageFromLogs');
  assert.equal(dialog.usageFromLogs, false);
  assert.equal(dialog.antigravityHistory, false);
  await saveSettings({ ...dialog, usageFromLogs: 'yes', antigravityHistory: 'yes' });
  assert.equal(settingsOf(load()).antigravityHistory, false);
  await feed.scan();
  assert.deepEqual(reads, []);
  await saveSettings({ ...dialog, usageFromLogs: true, antigravityHistory: true });
  assert.equal(settingsOf(load()).antigravityHistory, true);
  assert.equal(await feed.refresh(), true);
  assert.deepEqual(reads, ['local', 'wsl']);
  const saved = fs.readFileSync(totals, 'utf8');
  assert.deepEqual(Object.values(JSON.parse(saved).days)[0][unrelated].main.claude.opus, [7, 3, 0, 0, 1]);
  assert.equal(settingsOf(load()).usageFromLogs, true);
  assert.deepEqual((await open().data(null)).models.sort(), ['gpt', 'opus']);
  await saveSettings(dialog);
  assert.equal(settingsOf(load()).antigravityHistory, false);
  await feed.scan();
  await checkOff();
  assert.deepEqual(reads, ['local', 'wsl']);
  assert.equal(fs.readFileSync(totals, 'utf8'), saved);
});

test('a cancelled last read cannot consume or skip older calls after opting back in', async t => {
  const dir = tempDir(t);
  const counted = Buffer.from(sample(dir, 'first'));
  const remaining = Buffer.from(sample(dir, 'last'));
  const reading = Promise.withResolvers();
  const result = Promise.withResolvers();
  const offsets = [];
  const feed = dashboard(dir, true, () => [{
    id: 'local', folder: cwd => cwd,
    list: async () => [{ file: 'old.jsonl', kind: 'claude', size: counted.length + remaining.length, mtimeMs: Date.parse(prior) }],
    read: async (_, start) => {
      offsets.push(start);
      if (!start) return counted;
      if (offsets.length > 2) return remaining;
      reading.resolve();
      return result.promise;
    },
  }]);
  const first = feed.refresh();
  await reading.promise;
  feed.setEnabled(false);
  feed.setEnabled(true);
  result.resolve(remaining);
  assert.equal(await first, false);
  const totals = () => JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
  assert.equal(totals().sources.local.readAt, undefined);
  assert.equal(await feed.scan(), true);
  assert.deepEqual(offsets, [0, counted.length, counted.length]);
  assert.deepEqual(Object.values(totals().days)[0][dir].main.claude.opus, [14, 6, 0, 0, 2]);
});

test('opting out during a remote lookup prevents PR queries, including a queued refresh', async t => {
  const dataDir = tempDir(t);
  const lookup = Promise.withResolvers();
  const calls = [];
  const pulls = new PullUsage({
    dataDir,
    remote: async folder => { calls.push(folder); return lookup.promise; },
    mergedPulls: async () => { calls.push('query'); return new Map(); },
  });
  const wanted = (folder) => ({ folder, branches: new Map([['main', prior.slice(0, 10)]]) });
  pulls.want(new Map([['a', wanted('a')], ['b', wanted('b')]]));
  const first = pulls.refresh();
  pulls.want(new Map([['c', wanted('c')]]));
  const next = pulls.refresh({ force: true });
  pulls.stop();
  lookup.resolve({ url: 'https://github.com/o/a', slug: 'o/a' });
  assert.equal(await first, false);
  assert.equal(await next, false);
  assert.deepEqual(calls, ['a']);
  assert.equal(fs.existsSync(path.join(dataDir, PULL_FILE)), false);
});
