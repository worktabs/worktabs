'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createActivity } = require('../src/network/activity');
const { createHistory, historyRecord } = require('../src/network/history');
const { environmentOf, feedRecord } = require('../src/network/security-feed');

// The fields a record has, and no others: the file holds exactly these.
const FIELDS = ['action', 'bytesDown', 'bytesUp', 'duration', 'handoff', 'host', 'id', 'kind', 'matched', 'mode', 'outcome', 'path', 'port',
  'prompt', 'protocol', 'reason', 'result', 'rule', 'source', 'time', 'unresolved', 'via'];
const SOURCE_FIELDS = ['agent', 'environment', 'kind', 'process', 'repository', 'worktree'];

function fakeTimers() {
  /** @type {Map<number, () => void>} */
  const timers = new Map();
  let next = 1;
  return {
    schedule: (/** @type {() => void} */ fn) => { timers.set(next, fn); return next++; },
    cancel: (/** @type {number} */ id) => timers.delete(id),
  };
}

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const WORKTREE = path.join('C:', 'repos', 'api-fix');
const base = {
  time: 1000, path: 'core-local', outcome: 'ok', action: 'allow', reason: 'monitor', rule: null, mode: 'standard',
  matched: { action: 'allow', reason: 'rule-allow', rule: 'npm' }, via: null, handoff: null, unresolved: false, prompt: null,
  protocol: 'https', host: 'registry.npmjs.org', port: 443, kind: 'connect',
  source: { kind: 'workload', repository: 'C:/repos/api', worktree: WORKTREE, environment: 'windows', agent: null, process: null },
  result: 'upstream_reset', bytesUp: 4200, bytesDown: 240000, duration: 1200,
};
const lines = (/** @type {string} */ file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

test('a record keeps only the fields it names, so secrets a caller passes never reach the file', (t) => {
  const dir = tempDir(t);
  const history = createHistory({ dir, now: () => 1000, ...fakeTimers() });
  history.load();
  const secret = 'SYNTHETIC-sk-0123456789';
  // Every field outside the list, and secrets inside the ones that are checked for their form.
  history.add(/** @type {any} */ ({
    ...base,
    url: `https://user:${secret}@registry.npmjs.org/private/pkg?token=${secret}`, path: `/private/pkg?token=${secret}`,
    headers: { authorization: `Bearer ${secret}`, cookie: `session=${secret}` }, body: `password=${secret}`, args: ['--token', secret],
    reason: `monitor ${secret}`, mode: `standard?token=${secret}`, kind: `connect ${secret}`, result: `reset ${secret}`,
    matched: { action: 'deny', reason: 'rule-deny', rule: 'npm', note: secret, url: secret },
    source: { ...base.source, env: { NPM_TOKEN: secret }, process: `C:\\tools\\node.exe --token=${secret}`, agent: `claude ${secret}`, environment: `windows ${secret}` },
  }));
  history.flush();
  const written = fs.readFileSync(history.file, 'utf8');
  assert.doesNotMatch(written, /SYNTHETIC|private|token|Bearer|cookie|password|user:/);
  const [record] = lines(history.file);
  assert.deepEqual(Object.keys(record).sort(), FIELDS);
  assert.deepEqual(Object.keys(record.source).sort(), SOURCE_FIELDS);
  assert.deepEqual(Object.keys(record.matched).sort(), ['action', 'reason', 'rule']);
  // A field that is not of its form is dropped, not cut down.
  assert.deepEqual([record.path, record.reason, record.mode, record.kind, record.result], ['unknown', 'unknown', null, null, null]);
  assert.deepEqual([record.source.process, record.source.agent, record.source.environment], [null, null, 'unknown']);
  assert.equal(record.host, 'registry.npmjs.org');
});

test('what the activity records reaches the history without a URL path, query or credentials', (t) => {
  const dir = tempDir(t);
  const activity = createActivity({ now: () => 2000 });
  const history = createHistory({ dir, now: () => 2000, ...fakeTimers() });
  history.load();
  activity.subscribe((event) => history.add(feedRecord(event, (source) => environmentOf(source, 'win32'))));
  const secret = 'SYNTHETIC-ghp-abcdef';
  activity.record(/** @type {any} */ ({
    path: 'electron-tabs', source: { kind: 'workload', repository: 'C:/repos/api', worktree: WORKTREE, launch: secret },
    destination: { protocol: 'https', host: 'api.github.com', port: 443, path: `/repos?access_token=${secret}`, url: `https://x:${secret}@api.github.com/` },
    decision: { action: 'allow', reason: 'default-allow', mode: 'standard', rule: null, scope: 'app', addresses: ['140.82.112.5'], unresolved: true, approval: secret, via: null },
    kind: 'xhr', headers: { authorization: secret },
  }));
  activity.record({
    path: 'core-local', source: { kind: 'workload', repository: 'C:/repos/api', worktree: WORKTREE },
    destination: { protocol: 'tcp', host: 'db.example.com', port: 5432 },
    decision: /** @type {any} */ ({ action: 'allow', reason: 'monitor', mode: 'monitor', rule: null, scope: 'app', addresses: [], unresolved: false, approval: null, via: null,
      matched: { action: 'deny', reason: 'rule-deny', rule: 'no-db' } }),
    outcome: { result: 'rejected', reason: 'token_missing', up: 0, down: 0, ms: 3, token: 'missing', challenged: true },
  });
  history.flush();
  assert.doesNotMatch(fs.readFileSync(history.file, 'utf8'), /SYNTHETIC|access_token|140\.82/);
  const records = history.list();
  assert.deepEqual(records.map((record) => [record.id, record.path, record.host, record.port, record.outcome, record.bytesUp, record.result]), [
    [1, 'electron-tabs', 'api.github.com', 443, 'ok', null, null],
    [2, 'core-local', 'db.example.com', 5432, 'rejected', 0, 'token_missing'],
  ]);
  assert.deepEqual(records[1].matched, { action: 'deny', reason: 'rule-deny', rule: 'no-db' });
  assert.equal(records[0].source.environment, 'windows');
});

test('a host carrying credentials, a path or spaces is refused whole', () => {
  for (const host of ['user:secret@example.com', 'example.com/path', 'example.com?q=1', 'exa mple.com', 'example.com#frag', '']) {
    assert.equal(historyRecord({ ...base, id: 1, host }), null, host);
  }
  assert.equal(historyRecord({ ...base, id: 1, host: '2001:db8::1' })?.host, '2001:db8::1');
  assert.equal(historyRecord({ ...base, id: 1, host: 'Registry.NPMjs.org' })?.host, 'registry.npmjs.org');
  for (const port of [0, 70000, -1, 1.5, '443']) assert.equal(historyRecord({ ...base, id: 1, port }), null, String(port));
  // An outcome or a source kind outside the list, or no time, is not a record.
  assert.equal(historyRecord({ ...base, id: 1, outcome: 'pending' }), null);
  assert.equal(historyRecord({ ...base, id: 1, source: { ...base.source, kind: 'admin' } }), null);
  assert.equal(historyRecord({ ...base, id: 1, time: undefined }), null);
});

test('a link handed to another app is kept with its scheme alone', () => {
  const link = { ...base, id: 1, outcome: 'handoff', handoff: 'app', protocol: 'mailto', host: null, port: null };
  const record = historyRecord(link);
  assert.deepEqual([record?.protocol, record?.host, record?.port], ['mailto', null, null]);
  // Only a link to another app may lack a destination, and only a scheme's name is kept.
  assert.equal(historyRecord({ ...link, handoff: null }), null);
  assert.equal(historyRecord({ ...link, handoff: 'browser' }), null);
  assert.equal(historyRecord({ ...link, port: 443 }), null);
  assert.equal(historyRecord({ ...link, protocol: 'mailto:someone@example.com' }), null);
});

test('an edited or damaged file adds no fields and no records, and is rewritten without them', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'outbound-history.jsonl');
  const good = { ...base, id: 4 };
  fs.writeFileSync(file, [
    JSON.stringify({ ...good, cookie: 'SYNTHETIC', source: { ...good.source, password: 'SYNTHETIC' } }),
    'not json',
    JSON.stringify({ id: 99 }),
    JSON.stringify({ ...base, id: 5, host: 'user:SYNTHETIC@example.com' }),
    '',
  ].join('\n'));
  const history = createHistory({ dir, now: () => 5000, ...fakeTimers() });
  assert.equal(history.load(), 1);
  const [record] = history.list();
  assert.deepEqual(Object.keys(record).sort(), FIELDS);
  assert.deepEqual(Object.keys(record.source).sort(), SOURCE_FIELDS);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /SYNTHETIC|not json/);
  // Numbers continue after the file's, so no two records share one.
  assert.equal(history.add(base)?.id, 5);
});

test('the history is bounded by count and age, and clears', (t) => {
  const dir = tempDir(t);
  let clock = 10_000;
  const timers = fakeTimers();
  const history = createHistory({ dir, limit: 3, maxAge: 1000, now: () => clock, ...timers });
  history.load();
  for (let i = 0; i < 5; i++) history.add({ ...base, time: clock, port: 440 + i });
  assert.deepEqual(history.list().map((item) => item.port), [442, 443, 444]);
  history.flush();
  // Read again: the file kept more lines than the limit until now, and is cut to it.
  const again = createHistory({ dir, limit: 3, maxAge: 1000, now: () => clock });
  assert.equal(again.load(), 3);
  assert.equal(lines(history.file).length, 3);
  // Past the age limit, records leave the period read and the file.
  clock += 2000;
  history.add({ ...base, time: clock, port: 8443 });
  assert.deepEqual(history.list().map((item) => item.port), [8443]);
  const later = createHistory({ dir, limit: 3, maxAge: 1000, now: () => clock });
  history.flush();
  assert.equal(later.load(), 1);
  assert.equal(lines(history.file).length, 1);
  /** @type {string[]} */
  const changes = [];
  history.subscribe((change) => changes.push(change.type));
  history.clear();
  assert.deepEqual(history.list(), []);
  assert.equal(fs.existsSync(history.file), false);
  assert.deepEqual(changes, ['clear']);
  // A record added before the clear but not written yet is not written after it.
  history.flush();
  assert.equal(fs.existsSync(history.file), false);
});

test('a period returns only its records', (t) => {
  const history = createHistory({ dir: tempDir(t), now: () => 400, ...fakeTimers() });
  for (const time of [100, 200, 300]) history.add({ ...base, time });
  assert.deepEqual(history.list({ since: 150, until: 250 }).map((item) => item.time), [200]);
});

test('a flood of records stays within the limit in memory, in what waits to be written and in the file', (t) => {
  const dir = tempDir(t);
  const history = createHistory({ dir, limit: 100, now: () => 1000, ...fakeTimers() });
  history.load();
  for (let i = 0; i < 1000; i++) history.add({ ...base, port: 1000 + i });
  const kept = history.list();
  assert.equal(kept.length, 100);
  assert.deepEqual([kept[0].port, kept.at(-1)?.port], [1900, 1999]);
  history.flush();
  // At most the limit and its slack (a tenth) are written; the next read keeps the newest 100.
  assert.ok(lines(history.file).length <= 110);
  const again = createHistory({ dir, limit: 100, now: () => 1000 });
  assert.equal(again.load(), 100);
  assert.equal(again.list().at(-1)?.port, 1999);
});

test('one record is read by its number while it is kept, for a rule made from a Report row', (t) => {
  const clock = { now: 400 };
  const history = createHistory({ dir: tempDir(t), limit: 2, maxAge: 1000, now: () => clock.now, ...fakeTimers() });
  for (const time of [100, 200, 300]) history.add({ ...base, time });
  const [first, second] = history.list();
  assert.deepEqual(history.get(second.id), second);
  // Beyond the limit, or older than kept, it is gone.
  assert.equal(history.get(first.id - 1), null);
  clock.now = 1250;
  assert.equal(history.get(first.id), null);
  assert.equal(history.get(999), null);
});
