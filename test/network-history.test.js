const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHistory, historyRecord } = require('../src/network/history');

function fakeTimers() {
  let next = 1;
  const timers = new Map();
  return {
    schedule: (fn) => { const id = next++; timers.set(id, fn); return id; },
    cancel: (id) => timers.delete(id),
    run() {
      const due = [...timers];
      timers.clear();
      for (const [, fn] of due) fn();
    },
    size: () => timers.size,
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const base = {
  path: 'electron-tabs', outcome: 'ok', action: 'allow', reason: 'default-allow', rule: null, mode: 'standard', scope: 'app',
  via: null, handoff: null, unresolved: true, level: 'enforce', protocol: 'https', host: 'registry.npmjs.org', port: 443,
  source: { kind: 'workload', repository: 'C:/repos/app', worktree: 'C:/repos/app-wt', environment: 'windows', agent: null, process: null },
  violation: null, bytesUp: null, bytesDown: null, duration: null,
};

test('history keeps only the fields it names, so secrets a caller passes never reach the file', (t) => {
  const dir = tempDir(t);
  const timers = fakeTimers();
  const history = createHistory({ dir, now: () => 1000, schedule: timers.schedule, cancel: timers.cancel });
  history.load();
  const secret = 'sk-test-SYNTHETIC-0123456789';
  history.add({
    ...base,
    url: `https://user:${secret}@registry.npmjs.org/private/pkg?token=${secret}`,
    headers: { authorization: `Bearer ${secret}`, cookie: `session=${secret}` },
    body: `password=${secret}`, args: ['--token', secret],
    source: { ...base.source, env: { NPM_TOKEN: secret }, process: `C:\\tools\\node.exe --token=${secret}` },
  });
  history.flush();
  const written = fs.readFileSync(history.file, 'utf8');
  assert.doesNotMatch(written, /SYNTHETIC|private\/pkg|token|Bearer|cookie|password/);
  const [record] = history.list();
  assert.equal(record.host, 'registry.npmjs.org');
  // A process that comes with a path or arguments is dropped, not cut down.
  assert.equal(record.source.process, null);
  assert.deepEqual(Object.keys(record).sort(), Object.keys(historyRecord({ ...base, id: 1, time: 1 })).sort());
});

test('a host carrying credentials, a path or spaces is refused whole', () => {
  for (const host of ['user:secret@example.com', 'example.com/path', 'example.com?q=1', 'exa mple.com', 'example.com#frag']) {
    assert.equal(historyRecord({ ...base, id: 1, time: 1, host }), null, host);
  }
  assert.equal(historyRecord({ ...base, id: 1, time: 1, host: '2001:db8::1' }).host, '2001:db8::1');
});

test('a link handed to another app is kept with its scheme alone', () => {
  const link = { ...base, id: 1, time: 1, outcome: 'handoff', handoff: 'app', protocol: 'mailto', host: null, port: null };
  const record = historyRecord(link);
  assert.equal(record.protocol, 'mailto');
  assert.equal(record.host, null);
  assert.equal(record.port, null);
  // Only a handoff to another app may lack a destination, and only a scheme's name is kept.
  assert.equal(historyRecord({ ...link, handoff: null }), null);
  assert.equal(historyRecord({ ...link, handoff: 'browser' }), null);
  assert.equal(historyRecord({ ...link, port: 443 }), null);
  assert.equal(historyRecord({ ...link, protocol: 'mailto:someone@example.com' }), null);
});

test('a record waits for its end, and the end replaces it on the next read', (t) => {
  const dir = tempDir(t);
  const timers = fakeTimers();
  let clock = 5000;
  const history = createHistory({ dir, now: () => clock, schedule: timers.schedule, cancel: timers.cancel });
  history.load();
  const record = history.add(base, { settle: true });
  history.flush();
  assert.equal(fs.existsSync(history.file), false);
  history.finish(record.id, { outcome: 'error', reason: 'network-error' });
  history.flush();
  const again = createHistory({ dir, now: () => clock });
  again.load();
  assert.deepEqual(again.list().map((item) => [item.id, item.outcome]), [[record.id, 'error']]);
  // A pending record is written once it ends, or after the settle time as it is.
  const pending = history.add({ ...base, outcome: 'pending', action: 'deny', reason: 'not-allowed' });
  history.flush();
  assert.equal(fs.readFileSync(history.file, 'utf8').trim().split('\n').length, 1);
  history.finish(pending.id, { outcome: 'rejected', action: 'deny' });
  history.flush();
  const third = createHistory({ dir, now: () => clock });
  third.load();
  assert.deepEqual(third.list().map((item) => item.outcome), ['error', 'rejected']);
  // Ids continue after a restart, so a later end never lands on another record.
  assert.equal(third.add(base).id, pending.id + 1);
});

test('history is bounded by count and age, survives a damaged file, and clears', (t) => {
  const dir = tempDir(t);
  let clock = 10_000;
  const history = createHistory({ dir, limit: 3, maxAge: 1000, now: () => clock, schedule: (fn) => fn(), cancel() {} });
  history.load();
  for (let i = 0; i < 5; i++) history.add({ ...base, port: 440 + i });
  assert.deepEqual(history.list().map((item) => item.port), [442, 443, 444]);
  fs.appendFileSync(history.file, 'not json\n{"id":99}\n');
  clock += 2000;
  const later = createHistory({ dir, limit: 3, maxAge: 1000, now: () => clock });
  assert.equal(later.load(), 0);
  history.add({ ...base, time: clock });
  const changes = [];
  history.subscribe((change) => changes.push(change.type));
  history.clear();
  assert.deepEqual(history.list(), []);
  assert.equal(fs.existsSync(history.file), false);
  assert.deepEqual(changes, ['clear']);
});

test('the period filter returns only records in it', () => {
  let clock = 0;
  const history = createHistory({ dir: path.join(os.tmpdir(), 'unused-history'), now: () => clock, schedule: () => 0, cancel() {} });
  for (const time of [100, 200, 300]) history.add({ ...base, time });
  assert.deepEqual(history.list({ since: 150, until: 250 }).map((item) => item.time), [200]);
});
