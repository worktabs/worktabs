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
const FIELDS = ['action', 'bytesDown', 'bytesUp', 'duration', 'first', 'handoff', 'host', 'id', 'kind', 'matched', 'mode', 'outcome', 'path', 'port',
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
/**
 * A period read as the Report reads it, part by part, oldest first.
 * @param {ReturnType<typeof createHistory>} history
 * @param {{ since?: number, until?: number }} [range]
 */
async function list(history, range = {}) {
  let part = await history.read(range);
  let records = part.records;
  while (part.before !== null) {
    part = await history.read({ ...range, before: part.before });
    records = [...part.records, ...records];
  }
  return records;
}
/** @param {ReturnType<typeof createHistory>} history */
const rotated = (history) => fs.existsSync(history.folder) ? fs.readdirSync(history.folder).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)) : [];
const ports = (/** @type {{ port: number | null }[]} */ records) => records.map((record) => record.port);
const range = (/** @type {number} */ from, /** @type {number} */ to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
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

test('what the activity records reaches the history without a URL path, query or credentials', async (t) => {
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
  const records = await list(history);
  assert.deepEqual(records.map((record) => [record.id, record.path, record.host, record.port, record.outcome, record.bytesUp, record.result]), [
    [1, 'electron-tabs', 'api.github.com', 443, 'ok', null, null],
    [2, 'core-local', 'db.example.com', 5432, 'rejected', 0, 'token_missing'],
  ]);
  assert.deepEqual(records[1].matched, { action: 'deny', reason: 'rule-deny', rule: 'no-db' });
  assert.equal(records[0].source.environment, 'windows');
});

test('what ran around the core is kept across a restart, in its form and for such a connection only', async (t) => {
  const dir = tempDir(t);
  const history = createHistory({ dir, now: () => 1000, ...fakeTimers() });
  history.load();
  const known = { parents: ['claude.exe', 'bash.exe'], command: 'curl.exe -H "Authorization: •••" https://203.0.113.20/', sameAs: 'example.com' };
  const around = (/** @type {any} */ direct, path = 'core-bypass') => history.add(/** @type {any} */ ({ ...base, path, source: { ...base.source, process: 'curl.exe', direct } }));
  around({ ...known, sameAs: 'Example.com', environment: 'private' });
  around({ parents: ['a', '/private/b', 7, 'd'], command: 'two\nlines', sameAs: 'user:private@example.com' });
  around({ parents: [], command: null, sameAs: null });
  around(known, 'core-local');
  history.flush();
  assert.doesNotMatch(fs.readFileSync(history.file, 'utf8'), /private/);
  const again = createHistory({ dir, now: () => 1000, ...fakeTimers() });
  again.load();
  assert.deepEqual((await list(again)).map((record) => record.source.direct), [known, { parents: ['a'], command: null, sameAs: null }, undefined, undefined]);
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
  // And a UDP socket around the core whose peer the system does not say.
  const udp = { ...link, outcome: 'ok', handoff: null, path: 'core-bypass', protocol: 'udp' };
  assert.deepEqual([historyRecord(udp)?.protocol, historyRecord(udp)?.host], ['udp', null]);
  assert.equal(historyRecord({ ...udp, protocol: 'tcp' }), null);
  assert.equal(historyRecord({ ...udp, path: 'core-local' }), null);
});

test('a record keeps the name of a program, never its path', () => {
  const named = (/** @type {string} */ process) => historyRecord({ ...base, id: 1, source: { ...base.source, process } })?.source.process;
  assert.equal(named('Google Chrome Helper (GPU)'), 'Google Chrome Helper (GPU)');
  for (const path of ['C:\\Users\\me\\tool.exe', '/usr/bin/curl', 'a\nb', '']) assert.equal(named(path), null);
});

test('an edited or damaged file adds no fields and no records, and is rewritten without them', async (t) => {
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
  history.load();
  assert.equal((await list(history)).length, 1);
  const [record] = await list(history);
  assert.deepEqual(Object.keys(record).sort(), FIELDS);
  assert.deepEqual(Object.keys(record.source).sort(), SOURCE_FIELDS);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /SYNTHETIC|not json/);
  // Numbers continue after the file's, so no two records share one.
  assert.equal(history.add(base)?.id, 5);
});

test('a full file is compressed and started again, and a period reads across the files', async (t) => {
  const dir = tempDir(t);
  const history = createHistory({ dir, rotateAt: 10, now: () => 1000, ...fakeTimers() });
  for (let i = 1; i <= 25; i++) history.add({ ...base, time: 100 + i, port: i });
  history.flush();
  assert.deepEqual(rotated(history), ['1-10-10_101-110.jsonl.gz', '11-20-10_111-120.jsonl.gz']);
  assert.equal(lines(history.file).length, 5);
  assert.deepEqual(ports(await list(history)), range(1, 25));
  // A new start reads the same, and numbers continue after every file's.
  const again = createHistory({ dir, rotateAt: 10, now: () => 1000, ...fakeTimers() });
  again.load();
  assert.deepEqual(await list(again), await list(history));
  assert.deepEqual([...again.all()], await list(history));
  assert.equal(again.add(base)?.id, 26);
  // A period opens only the files that reach into it.
  fs.writeFileSync(path.join(history.folder, '1-10-10_101-110.jsonl.gz'), 'damaged');
  /** @type {string[]} */
  const log = [];
  const later = createHistory({ dir, rotateAt: 10, now: () => 1000, log: (line) => log.push(line), ...fakeTimers() });
  assert.deepEqual(ports(await list(later, { since: 115, until: 122 })), range(15, 22));
  assert.deepEqual(log, []);
  // A damaged file is left out, and the others are still read.
  assert.deepEqual(ports(await list(later)), range(11, 25));
  assert.equal(log.length, 1);
});

test('a rotation between two parts repeats and skips no record', async (t) => {
  const history = createHistory({ dir: tempDir(t), rotateAt: 10, now: () => 1000, ...fakeTimers() });
  for (let i = 1; i <= 29; i++) history.add({ ...base, port: i });
  const first = await history.read();
  for (let i = 30; i <= 45; i++) history.add({ ...base, port: i });
  const second = await history.read({ before: /** @type {number} */ (first.before) });
  const third = await history.read({ before: /** @type {number} */ (second.before) });
  assert.deepEqual([ports(first.records), ports(second.records), ports(third.records), third.before], [range(21, 29), range(11, 20), range(1, 10), null]);
});

test('Worktabs ending between compressing the file and starting it again doubles no record', async (t) => {
  const dir = tempDir(t);
  const history = createHistory({ dir, rotateAt: 10, now: () => 1000, ...fakeTimers() });
  for (let i = 1; i <= 9; i++) history.add({ ...base, port: i });
  history.flush();
  const before = fs.readFileSync(history.file, 'utf8');
  history.add({ ...base, port: 10 });
  fs.writeFileSync(history.file, before);
  const again = createHistory({ dir, rotateAt: 10, now: () => 1000, ...fakeTimers() });
  again.load();
  assert.deepEqual(ports(await list(again)), range(1, 10));
  assert.equal(fs.existsSync(again.file), false);
});

test('while the folder takes no file, records stay in the file being written, and rotate once it does', async (t) => {
  const dir = tempDir(t);
  /** @type {string[]} */
  const log = [];
  const history = createHistory({ dir, rotateAt: 10, now: () => 1000, log: (line) => log.push(line), ...fakeTimers() });
  fs.writeFileSync(history.folder, 'in the way');
  for (let i = 1; i <= 12; i++) history.add({ ...base, port: i });
  history.flush();
  assert.ok(log.length > 0);
  assert.deepEqual(ports(await list(history)), range(1, 12));
  assert.equal(lines(history.file).length, 12);
  fs.rmSync(history.folder);
  history.add({ ...base, port: 13 });
  history.flush();
  assert.equal(rotated(history).length, 1);
  assert.deepEqual(ports(await list(history)), range(1, 13));
  // Memory stays bounded however long it lasts.
  fs.rmSync(history.folder, { recursive: true });
  fs.writeFileSync(history.folder, 'in the way');
  for (let i = 1; i <= 500; i++) history.add({ ...base, port: i });
  assert.ok((await history.read()).records.length < 30);
});

test('the oldest files go past the count and age limits', async (t) => {
  const dir = tempDir(t);
  const clock = { now: 1000 };
  const open = () => createHistory({ dir, limit: 25, rotateAt: 10, maxAge: 1000, now: () => clock.now, ...fakeTimers() });
  const history = open();
  for (let i = 1; i <= 33; i++) history.add({ ...base, time: 1000 + i, port: i });
  history.flush();
  assert.deepEqual(ports(await list(history)), range(11, 33));
  assert.equal(rotated(history).length, 2);
  // A record past the age limit leaves the period read at once, its file once none in it is newer.
  clock.now = 2015;
  assert.deepEqual(ports(await list(history)), range(15, 33));
  clock.now = 2025;
  const later = open();
  later.load();
  assert.deepEqual(ports(await list(later)), range(25, 33));
  assert.equal(rotated(later).length, 1);
});

test('clearing removes every file and what waits to be written', async (t) => {
  const dir = tempDir(t);
  const history = createHistory({ dir, rotateAt: 10, now: () => 1000, ...fakeTimers() });
  for (let i = 1; i <= 25; i++) history.add({ ...base, port: i });
  /** @type {string[]} */
  const changes = [];
  history.subscribe((change) => changes.push(change.type));
  history.clear();
  history.flush();
  assert.deepEqual(await list(history), []);
  assert.deepEqual([fs.existsSync(history.file), fs.existsSync(history.folder)], [false, false]);
  assert.deepEqual(changes, ['clear']);
  assert.equal(history.add(base)?.id, 26);
});

test('a file from before the rotation, larger than one file now, is kept whole', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'outbound-history.jsonl'), range(1, 23).map((id) => JSON.stringify({ ...base, id, port: id }) + '\n').join(''));
  const history = createHistory({ dir, rotateAt: 10, now: () => 1000, ...fakeTimers() });
  history.load();
  assert.deepEqual(rotated(history), ['1-23-23_1000-1000.jsonl.gz']);
  assert.deepEqual(ports(await list(history)), range(1, 23));
});

test('a period returns only its records', async (t) => {
  const history = createHistory({ dir: tempDir(t), now: () => 400, ...fakeTimers() });
  for (const time of [100, 200, 300]) history.add({ ...base, time });
  assert.deepEqual((await list(history, { since: 150, until: 250 })).map((item) => item.time), [200]);
});

test('one record is read by its number while it is kept, for a rule made from a Report row', async (t) => {
  const clock = { now: 400 };
  const history = createHistory({ dir: tempDir(t), rotateAt: 2, maxAge: 1000, now: () => clock.now, ...fakeTimers() });
  for (const time of [100, 200, 300]) history.add({ ...base, time });
  const [first, second, third] = await list(history);
  // From a rotated file and from the one being written.
  assert.deepEqual([history.get(second.id), history.get(third.id)], [second, third]);
  // Older than kept, it is gone, though its file is still there.
  clock.now = 1150;
  assert.equal(history.get(first.id), null);
  assert.deepEqual(history.get(second.id), second);
  assert.equal(history.get(999), null);
});
