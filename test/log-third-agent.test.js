// An agent without logs has no folder looked for and no usage; one with logs is read where its
// rules say and counted under its own name. Neither is treated as Claude Code or Codex.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { PROVIDERS, harnessAgents, logAgents, logHomes } = require('../src/agents/providers');
const { localSource } = require('../src/usage/usage-sources');
const { TokenUsage } = require('../src/usage/token-usage');
const { guessRepo, usageRows } = require('../src/usage/usage-view');
const { bridgeArgs } = require('../src/harness/visualizer-tools');
const { tempDir } = require('./support');
const { addSampleAgent } = require('./support/sample-agent');

PROVIDERS.bare = /** @type {any} */ ({});
addSampleAgent(test, {
  logs: {
    home: { variable: 'SAMPLE_HOME', folder: '.sample' },
    folders: ['talks'],
    isLog: (name) => name.endsWith('.sample.jsonl'),
    read: (chunk) => chunk.split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    isOwnWorktree: (key) => key.includes('sample-trees'),
  },
});

test('only an agent with logs has a folder, and only one with Harness counts is in the report', () => {
  const home = path.resolve('/home/me');
  assert.deepEqual(logAgents().map(({ id }) => id), ['claude', 'codex', 'sample']);
  assert.deepEqual(harnessAgents().map(({ id }) => id), ['claude', 'codex']);
  assert.deepEqual(Object.keys(logHomes({}, home, path)), ['claude', 'codex', 'sample']);
  assert.deepEqual(localSource({ env: {}, home }).dirs.slice(3), [path.join(home, '.sample', 'talks')]);
  assert.deepEqual(localSource({ env: { SAMPLE_HOME: 'other' }, home }).dirs.slice(3), [path.join(home, 'other', 'talks')]);
  assert.equal(guessRepo(path.join(home, 'sample-trees', '1', 'lib'), [path.join(home, 'lib')]), path.join(home, 'lib'));
});

test('its logs are read and counted under its own name', async (t) => {
  const dir = tempDir(t);
  const now = Date.now();
  const talks = path.join(dir, '.sample', 'talks');
  fs.mkdirSync(talks, { recursive: true });
  const call = { time: now - 1000, cwd: path.join(dir, 'app'), branch: 'main', model: 'sample-1', input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
  fs.writeFileSync(path.join(talks, 'a.sample.jsonl'), JSON.stringify(call) + '\n');
  // Not a log by its rules.
  fs.writeFileSync(path.join(talks, 'b.jsonl'), JSON.stringify(call) + '\n');
  const usage = new TokenUsage({ dataDir: dir, sources: () => [localSource({ env: {}, home: dir })], now: () => now, pause: async () => {} });
  await usage.scan();
  const view = usageRows(usage.days(), new Map(), null, now);
  assert.deepEqual(view.providers, ['claude', 'codex', 'sample']);
  assert.deepEqual(view.models, ['sample-1']);
  assert.deepEqual(view.rows.map((row) => [view.providers[row[3]], ...row.slice(5)]), [['sample', 1, 2, 3, 4]]);
});

// The pinned viewers read Claude Code's and Codex's logs only.
test('its folder is not granted to the Harness viewers', () => {
  const root = path.resolve('/viewer');
  const logs = { ...logHomes({}, root, path), needsNetworkFlag: false };
  for (const tool of ['rungraph', 'office']) {
    const args = bridgeArgs({ wsl: null }, { local: true, dir: root, tool, logs });
    assert.ok(args.some((arg) => arg.startsWith('--allow-fs-read=') && arg.includes('.codex')));
    assert.ok(!args.some((arg) => arg.startsWith('--allow-fs-read=') && arg.includes('.sample')));
  }
});
