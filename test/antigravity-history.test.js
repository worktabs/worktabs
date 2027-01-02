const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { tempDir } = require('./support');
const { TokenUsage } = require('../src/usage/token-usage');
const { summarize } = require('../src/harness-view/usage-model');
const { usageRows } = require('../src/usage/usage-view');
const { usageSources } = require('../src/usage/usage-sources');

function number(value) {
  const bytes = [];
  while (value > 127) {
    bytes.push(128 + value % 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function message(fields) {
  return Buffer.concat(Object.entries(fields).flatMap(([id, value]) => {
    if (typeof value === 'number') return [number(+id * 8), number(value)];
    const bytes = Buffer.from(value);
    return [number(+id * 8 + 2), number(bytes.length), bytes];
  }));
}

function database(file, sql, ...params) {
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
    if (params.length) db.prepare('INSERT INTO steps VALUES (?, ?)').run(...params);
  } finally {
    db.close();
  }
}

test('Dashboard counts local Antigravity steps once, with separate consent and no chat text', async (t) => {
  const home = tempDir(t);
  const registry = { wsl: new Map() };
  assert.deepEqual(usageSources(registry).map(source => source.id), ['local']);
  const sources = () => usageSources(registry, true, home).filter(source => source.id !== 'local');
  const now = Date.now();
  const options = { sources, dataDir: home, now: () => now };
  const id = 'a3c013f5-38ec-4d44-8ba4-1cd038df2213';
  const cwd = path.join(home, 'example repo');
  const root = path.join(home, '.gemini', 'antigravity');
  const file = path.join(root, 'conversations', id + '.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const summary = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  summary.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)');
  summary.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(id, JSON.stringify([pathToFileURL(cwd).href]));
  summary.close();
  const step = key => message({ 1: message({ 1: Math.floor(now / 1000) }), 9: message({ 2: 10, 3: 5, 4: 1, 5: 20, 11: key }), 20: message({ 2: 1 }) });
  database(file, 'CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)', 0, step('first'));
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO gen_metadata VALUES (0,?)').run(message({ 1: message({ 1: 'private prompt', 19: 'gemini-test' }) }));
  db.prepare('INSERT INTO steps VALUES (1,?)').run(Buffer.from([10, 255]));
  db.close();

  // The CLI and the extension may hold the same reply.
  const cli = path.join(home, '.gemini', 'antigravity-cli');
  fs.cpSync(root, cli, { recursive: true });
  const usage = new TokenUsage(options);
  await usage.scan();
  const view = usageRows(usage.days(), new Map(), null, now);
  assert.deepEqual(view.models, ['gemini-test']);
  assert.equal(summarize(view, { breakdown: 'model' }).series[0].color, 'antigravity-0');
  assert.equal(view.providers[view.rows[0][3]], 'antigravity');
  assert.deepEqual(view.rows[0].slice(5), [10, 5, 20, 1]);
  assert.equal(Object.keys(Object.values(usage.days())[0])[0], cwd);
  usage.stop();
  database(path.join(cli, 'conversations', id + '.db'), '', 2, step('second'));
  const next = new TokenUsage(options);
  await next.scan();
  await next.scan();
  assert.deepEqual(usageRows(next.days(), new Map(), null, now).rows[0].slice(5), [20, 10, 40, 2]);
  next.stop();
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'token-usage.json'), 'utf8'), /private prompt|first|second/);
});
