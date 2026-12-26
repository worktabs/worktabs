// Which folders of the agents' logs are read, here and in WSL, which of them the pinned viewers'
// sandbox may read, and what token-usage.json keeps of each log file.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { bridgeArgs, viewerRuntime } = require('../src/harness/visualizer-tools');
const { recordedRepos } = require('../src/harness/harness-view-data');
const { TokenUsage, FILE } = require('../src/usage/token-usage');
const { localSource } = require('../src/usage/usage-sources');
const { tempDir } = require('./support');

test('each agent\'s log folders follow its variable, from the home folder', (t) => {
  const home = tempDir(t);
  assert.deepEqual(localSource({ env: {}, home }).dirs, [
    path.join(home, '.claude', 'projects'), path.join(home, '.codex', 'sessions'), path.join(home, '.codex', 'archived_sessions'),
  ]);
  const claude = path.join(tempDir(t), 'claude');
  assert.deepEqual(localSource({ env: { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: 'logs/codex' }, home }).dirs, [
    path.join(claude, 'projects'), path.join(home, 'logs', 'codex', 'sessions'), path.join(home, 'logs', 'codex', 'archived_sessions'),
  ]);
});

test('viewers ask a WSL distribution\'s login environment for the folders, and this machine\'s own here', async (t) => {
  const network = 'process.allowedNodeEnvironmentFlags.has(\'--allow-net\')';
  const asked = [];
  const wsl = { exec: async (node, args) => { asked.push(args); return JSON.stringify(['rel/claude', null, true]); } };
  assert.deepEqual(await viewerRuntime({ home: '/home/me', nodeExe: '/node', wsl }),
    { claude: '/home/me/rel/claude', codex: '/home/me/.codex', needsNetworkFlag: true });
  assert.deepEqual(asked, [['-p', `JSON.stringify([process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, ${network}])`]]);

  const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.CODEX_HOME = 'elsewhere';
  const local = await viewerRuntime({ nodeExe: process.execPath });
  assert.equal(local.claude, path.join(os.homedir(), '.claude'));
  assert.equal(local.codex, path.resolve(os.homedir(), 'elsewhere'));
});

test('a viewer may read its own files, Claude Code\'s projects and Codex\'s sessions, and the office its session index', (t) => {
  const dir = tempDir(t);
  const logs = { claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), needsNetworkFlag: false };
  const grants = (tool) => bridgeArgs({}, { tool, dir, logs }).filter((arg) => arg.startsWith('--allow-fs-read='))
    .map((arg) => arg.slice('--allow-fs-read='.length));
  const shared = [dir, path.join(logs.claude, 'projects'), path.join(logs.codex, 'sessions')];
  assert.deepEqual(grants('rungraph'), shared);
  assert.deepEqual(grants('office'), [...shared, path.join(logs.codex, 'session_index.jsonl')]);
});

test('token-usage.json keeps each log file\'s read position, and the last reply of Claude Code\'s only', async (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 11, 20, 12).getTime();
  const at = new Date(now).toISOString();
  const texts = {
    claude: JSON.stringify({ type: 'assistant', timestamp: at, cwd: '/work/app', requestId: 'r', gitBranch: 'main',
      message: { id: 'm', model: 'opus', usage: { input_tokens: 1, output_tokens: 2 } } }) + '\n',
    codex: [
      { type: 'turn_context', timestamp: at, payload: { model: 'gpt', cwd: '/work/app' } },
      { type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 5 },
        last_token_usage: { input_tokens: 3, output_tokens: 2 } } } },
    ].map((line) => JSON.stringify(line) + '\n').join(''),
  };
  const files = Object.entries(texts).map(([kind, text]) => ({ file: path.join(dir, `${kind}.jsonl`), size: Buffer.byteLength(text), mtimeMs: now, kind }));
  for (const [kind, text] of Object.entries(texts)) fs.writeFileSync(path.join(dir, `${kind}.jsonl`), text);
  const source = { ...localSource({ env: {}, home: dir }), list: async () => files, folder: (cwd) => cwd };
  const usage = new TokenUsage({ dataDir: dir, sources: () => [source], now: () => now, pause: async () => {} });
  await usage.scan();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).sources.local.files;
  const [claude, codex] = files.map((entry) => saved[entry.file]);
  assert.deepEqual(Object.keys(claude).sort(), ['offset', 'reply']);
  assert.deepEqual([claude.reply.folder, claude.reply.branch, claude.reply.model, claude.reply.counts], ['/work/app', 'main', 'opus', [1, 2, 0, 0, 1]]);
  assert.deepEqual(codex, { offset: files[1].size, model: 'gpt', cwd: '/work/app', total: 5 });
});

test('a repository with only Codex records is listed', async (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, 'repos', 'r1');
  fs.mkdirSync(folder, { recursive: true });
  const repo = path.join(dir, 'acme', 'app');
  fs.writeFileSync(path.join(folder, 'harness.json'), JSON.stringify({ version: 1, repo, days: {}, codexDays: { '2026-12-10': {} } }));
  assert.deepEqual(await recordedRepos(dir), [{ repo, label: 'acme/app', last: '2026-12-10' }]);
});
