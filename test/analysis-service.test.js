'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const { createAnalysisService } = require('../src/analysis-service');
const { createHistory } = require('../src/network/history');
const { createNewHosts } = require('../src/network/new-hosts');

const name = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';
const target = path.join(__dirname, '..', 'native', 'core', 'target');
const exe = [process.env.WORKTABS_CORE_EXE, path.join(target, 'release', name), path.join(target, 'debug', name)]
  .find((file) => file && fs.existsSync(file));
const requiresCore = { skip: !exe && 'native/core is not built' };

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-analysis-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function row(time, host, kind = 'workload') {
  return {
    time, host, port: 443, path: 'core-local', outcome: 'ok', action: 'allow', reason: 'monitor',
    protocol: 'https', source: { kind, environment: 'windows', worktree: 'C:\\work trees\\日本語' },
    bytesUp: time, matched: { action: 'allow', reason: 'rule-allow', rule: 'test' },
  };
}

function fixture(dir, analyze) {
  const history = createHistory({ dir, analyze, now: () => 100, maxAge: 95, rotateAt: 3 });
  history.add(row(4, 'expired.test'));
  history.add(row(5, 'old.test', 'unknown'));
  history.add(row(6, 'tab.localhost'));
  history.add(row(8, 'new.test'));
  history.add(row(7, 'old.test'));
  history.add(row(9, '127.0.0.1'));
  history.add(row(10, 'old.test'));
  history.close();
  return history;
}

test('the real worker filters across rotations and rebuilds hosts including the current file', requiresCore, async (t) => {
  const dir = folder(t);
  const service = createAnalysisService({ exe });
  t.after(service.stop);
  const completed = [];
  const history = fixture(dir, async (op, fields) => {
    const result = await service.analyze(op, fields);
    completed.push(op);
    return result;
  });
  assert.equal((await history.read({ before: 7 })).records.length, 3);
  assert.deepEqual(completed, []);
  const original = createHistory({ dir, now: () => 100, maxAge: 95 });
  const range = { since: 4.2, until: 8.8 };
  let before;
  do {
    const part = await history.read({ ...range, before });
    assert.deepEqual(part, await original.read({ ...range, before }));
    before = part.before;
  } while (before !== null);

  const expected = createNewHosts({ dir, replay: original.all, schedule: () => 1 });
  expected.load();
  const hosts = createNewHosts({ dir, recover: history.recoverHosts, replay: () => assert.fail('unexpected replay') });
  await hosts.load();
  hosts.close();
  assert.deepEqual(hosts.list(), expected.list());
  assert.deepEqual(hosts.list().items.map(h => [h.host, h.count, h.up]), [['new.test', 1, 8], ['old.test', 3, 22]]);
  assert.deepEqual(completed, ['history', 'history', 'hosts']);
  const saved = createNewHosts({ dir, recover: () => assert.fail('unnecessary scan') });
  await saved.load();
  assert.equal(saved.get('old.test').count, 3);
});

test('a declined archive recovers valid records and leaves the worker usable', requiresCore, async (t) => {
  const dir = folder(t);
  const service = createAnalysisService({ exe });
  t.after(service.stop);
  const history = fixture(dir, service.analyze);
  const file = path.join(history.folder, '4-6-3_7-9.jsonl.gz');
  const valid = { ...row(8, 'old.test'), id: 4, extra: 'synthetic-private' };
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(valid) + '\nsynthetic-private\n'));
  await assert.rejects(service.analyze('history', { files: [file], since: 0 }), { code: 'unsupported' });
  const { records } = await history.read({ before: 7, since: 8 });
  assert.deepEqual(records.map(r => r.id), [4]);
  assert.doesNotMatch(JSON.stringify(records), /synthetic-private/);
  const hosts = createNewHosts({ dir, recover: history.recoverHosts, replay: history.all });
  await hosts.load();
  hosts.close();
  assert.equal(hosts.get('old.test').up, 23);
  assert.deepEqual(await service.analyze('hosts', { files: [], since: 0 }), { last: 0, total: 0, items: [] });
  service.stop();
  await assert.rejects(service.analyze('hosts', { files: [], since: 0 }));
});

test('a missing binary still gives the Report and the host list their history', async (t) => {
  const dir = folder(t);
  const service = createAnalysisService({ exe: path.join(dir, name) });
  t.after(service.stop);
  const history = fixture(dir, service.analyze);
  const hosts = createNewHosts({ dir, recover: history.recoverHosts, replay: history.all });
  await hosts.load();
  hosts.close();
  assert.equal(hosts.get('old.test').count, 3);
  assert.deepEqual((await history.read({ before: 7 })).records.map(r => r.time), [7, 8, 9]);
});

test('a clear retires pending Report pages and destination scans', async (t) => {
  const dir = folder(t);
  const { promise, resolve } = Promise.withResolvers();
  const history = fixture(dir, async op => {
    await promise;
    return op === 'history' ? [row(5, 'old.test')] : { total: 0, last: 0, items: [] };
  });
  const hosts = createNewHosts({ dir, recover: history.recoverHosts, replay: history.all });
  const load = hosts.load();
  const page = history.read({ before: 7, since: 8 });
  history.clear();
  hosts.clear();
  assert.equal(hosts.seen(row(20, 'later.test')), true);
  resolve();
  await load;
  assert.deepEqual(await page, { records: [], before: null });
  assert.deepEqual(hosts.list().items.map(r => r.host), ['later.test']);
  hosts.close();
});

test('a live connection during recovery gets the correct first flag and is counted once', async (t) => {
  const dir = folder(t);
  const history = fixture(dir, async () => ({ total: 0, last: 0, items: [] }));
  const hosts = createNewHosts({ dir, recover: history.recoverHosts, replay: history.all });
  const load = hosts.load();
  assert.equal(hosts.seen(row(11, 'old.test')), false);
  assert.equal(hosts.seen(row(12, 'later.test')), true);
  await load;
  assert.equal(hosts.get('old.test').count, 4);
  assert.equal(hosts.get('later.test').count, 1);
  hosts.close();
});
