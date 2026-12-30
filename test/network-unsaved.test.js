'use strict';

// #773: what the history and the new destinations do while their files cannot be read or written.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { createHistory } = require('../src/network/history');
const { createNewHosts, NEW } = require('../src/network/new-hosts');
const { tempDir } = require('./support');

const NOW = 1_800_000_000_000;

// Another program holds `file` while `held`: nothing reads, writes, replaces or removes it. With
// 'read', only reading is refused, and with 'replace' only replacing and removing, with `replaceCode`.
// With 'gone', the next call finds no file, as while it is replaced.
function holder(t, file) {
  /** @type {{ held: boolean | 'read' | 'replace' | 'gone', replaceCode: string | undefined }} */
  const plan = { held: false, replaceCode: 'EPERM' };
  const refuse = (name, method) => {
    if (!plan.held || name !== file || (plan.held === 'read' && !method.startsWith('read'))) return;
    if (plan.held === 'replace' && !['renameSync', 'rmSync'].includes(method)) return;
    const code = plan.held === 'gone' ? 'ENOENT' : plan.held === 'replace' ? plan.replaceCode : 'EBUSY';
    if (code === 'ENOENT') plan.held = false;
    throw Object.assign(new Error(`${code}: refused`), { code });
  };
  for (const [method, at] of /** @type {const} */ ([['readFileSync', 0], ['appendFileSync', 0], ['readdirSync', 0], ['rmSync', 0], ['renameSync', 1]])) {
    const real = /** @type {any} */ (fs[method]);
    t.mock.method(fs, method, (...args) => { refuse(args[at], method); return real(...args); });
  }
  return plan;
}

// Timers the test runs itself.
function manualTimers() {
  const waiting = new Set();
  return {
    schedule: (fn, ms) => { const timer = { fn, ms }; waiting.add(timer); return timer; },
    cancel: (timer) => waiting.delete(timer),
    run() { for (const timer of [...waiting]) { waiting.delete(timer); timer.fn(); } },
    delays: () => [...waiting].map((timer) => timer.ms),
  };
}

const source = { kind: 'workload', repository: 'r', worktree: 'w', environment: 'windows', agent: null, process: null };
const row = (port, fields = {}) => ({
  time: NOW, path: 'core-local', outcome: 'ok', action: 'allow', reason: 'monitor', rule: null, mode: 'monitor', matched: null, via: null, handoff: null,
  unresolved: false, first: false, prompt: null, protocol: 'https', host: 'example.com', port, kind: 'connect', source, result: null, bytesUp: 100, bytesDown: 200, duration: 5, ...fields,
});
const ports = (records) => [...records].map((record) => record.port);
const upTo = (n, from = 1) => Array.from({ length: n - from + 1 }, (_, i) => from + i);

function history(t, dir = tempDir(t), options = {}) {
  const timers = manualTimers();
  const it = createHistory({ dir, now: () => NOW, ...timers, ...options });
  const add = (...list) => list.map((port) => it.add(/** @type {any} */ (row(port)))?.id);
  return { it, dir, timers, add };
}
// What the next start finds. It reads a copy, because a start repairs the files.
const stored = (t, dir, options) => {
  const copy = tempDir(t);
  fs.cpSync(dir, copy, { recursive: true });
  const records = [...history(t, copy, options).it.all()];
  assert.equal(new Set(records.map((record) => record.id)).size, records.length, 'each number once');
  return ports(records);
};

test('history: records that could not be written are written later, once and in order, also without a new one', (t) => {
  const { it, dir, timers, add } = history(t);
  add(1);
  it.flush();
  const plan = holder(t, it.file);
  plan.held = true;
  add(2, 3);
  timers.run();
  assert.ok(timers.delays()[0] >= 5000, 'tried again without a new record');
  add(4);
  timers.run();
  assert.deepEqual(ports(it.all()), [1, 2, 3, 4]);
  plan.held = false;
  assert.deepEqual(stored(t, dir), [1]);
  assert.equal(timers.delays().length, 1);
  assert.ok(timers.delays()[0] >= 5000, 'each try can block the app');
  timers.run();
  assert.deepEqual(stored(t, dir), [1, 2, 3, 4]);
  add(5);
  assert.deepEqual(timers.delays(), [1000]);
  // The file is in order again, so it need not be replaced.
  plan.held = 'replace';
  timers.run();
  assert.deepEqual(stored(t, dir), [1, 2, 3, 4, 5]);
  assert.deepEqual(timers.delays(), []);
});

test('history: a quit writes what could not be written before', (t) => {
  const { it, dir, timers, add } = history(t);
  const plan = holder(t, it.file);
  plan.held = true;
  add(1, 2);
  timers.run();
  plan.held = false;
  it.close();
  assert.deepEqual(stored(t, dir), [1, 2]);
  plan.held = true;
  add(3);
  it.close();
  assert.deepEqual(timers.delays(), [], 'no try after the quit');
});

test('history: an append that was cut off neither doubles nor damages other records', (t) => {
  const { it, dir, timers, add } = history(t);
  add(1);
  it.flush();
  const append = fs.appendFileSync;
  const cut = t.mock.method(fs, 'appendFileSync', (file, text) => {
    append(file, text.slice(0, Math.floor(text.length * 0.6)));
    throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' });
  });
  add(2, 3);
  it.flush();
  cut.mock.restore();
  assert.deepEqual(stored(t, dir), [1, 2], 'the damaged line alone is dropped');
  add(4);
  timers.run();
  assert.deepEqual(stored(t, dir), [1, 2, 3, 4]);
  assert.equal(fs.readFileSync(it.file, 'utf8').trim().split('\n').length, 4);
});

test('history: records are appended while the file cannot be replaced', (t) => {
  const first = history(t);
  first.add(1);
  // Past the age limit, so the next start drops it. Its number is the highest in the file.
  first.it.add(/** @type {any} */ (row(2, { time: NOW - 100 * 24 * 60 * 60 * 1000 })));
  first.it.close();
  const plan = holder(t, first.it.file);
  plan.held = 'replace';
  const { it, dir, timers, add } = history(t, first.dir);
  it.load();
  add(3);
  timers.run();
  plan.held = true;
  add(4);
  timers.run();
  plan.held = 'replace';
  add(5);
  it.close();
  const ids = fs.readFileSync(it.file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).id);
  assert.equal(new Set(ids).size, ids.length, 'no number twice');
  plan.held = false;
  assert.deepEqual(stored(t, dir), [1, 3, 4, 5]);
  it.flush();
  assert.equal(fs.readFileSync(it.file, 'utf8').split('\n').length, 5, 'the old line goes later');
});

test('history: records after an append that was cut off are appended while the file cannot be replaced', (t) => {
  // Windows refuses to replace a held file with EPERM. A link is not replaced either, without a code.
  for (const code of ['EPERM', undefined]) {
    const { it, dir, timers, add } = history(t);
    add(1);
    it.flush();
    const plan = holder(t, it.file);
    plan.held = 'replace';
    plan.replaceCode = code;
    const append = fs.appendFileSync;
    const cut = t.mock.method(fs, 'appendFileSync', (file, text) => {
      append(file, text.slice(0, 50));
      throw Object.assign(new Error('EIO: failed'), { code: 'EIO' });
    });
    add(2, 3);
    it.flush();
    cut.mock.restore();
    add(4);
    timers.run();
    assert.deepEqual(stored(t, dir), [1, 2, 3, 4]);
    t.mock.restoreAll();
  }
});

test('history: after the oldest records were dropped, all others are appended while the file cannot be replaced', (t) => {
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  const options = { rotateAt: 10 };
  const { it, dir, add } = history(t, undefined, options);
  fs.writeFileSync(it.folder, 'in the way');
  const plan = holder(t, it.file);
  plan.held = true;
  add(...upTo(20));
  plan.held = 'replace';
  add(21);
  it.close();
  assert.deepEqual(stored(t, dir, options), upTo(21, 11));
});

test('history: tries on a full disk do not fill it with parts of records', (t) => {
  const { it, timers, add } = history(t);
  add(1);
  it.flush();
  const full = () => { throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' }); };
  const { appendFileSync: append, writeFileSync: write } = fs;
  t.mock.method(fs, 'appendFileSync', (file, text) => { append(file, text.slice(0, 50)); full(); });
  // The append itself uses it with a path, and a replacement with an open file.
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => (typeof file === 'number' ? full() : write(file, ...rest)));
  add(2);
  timers.run();
  const { size } = fs.statSync(it.file);
  timers.run();
  timers.run();
  assert.equal(fs.statSync(it.file).size, size);
});

test('history: a last line without its end does not swallow the next record', (t) => {
  const first = history(t);
  first.add(1, 2);
  first.it.close();
  // An append can be cut off right before the line break, and Worktabs can end then.
  fs.writeFileSync(first.it.file, fs.readFileSync(first.it.file, 'utf8').trimEnd());
  const { it, dir, add } = history(t, first.dir);
  it.load();
  add(3);
  it.close();
  assert.deepEqual(stored(t, dir), [1, 2, 3]);
});

test('history: a file that is refused at the start stays, and its records come back before the new ones', async (t) => {
  const first = history(t);
  first.add(...upTo(5));
  first.it.close();
  const old = fs.readFileSync(first.it.file, 'utf8');
  const plan = holder(t, first.it.file);
  plan.held = true;
  const { it, dir, timers, add } = history(t, first.dir);
  it.load();
  const ids = add(6, 7);
  assert.deepEqual(ports((await it.read()).records), [6, 7]);
  timers.run();
  add(8);
  it.close();
  plan.held = false;
  assert.equal(fs.readFileSync(it.file, 'utf8'), old);
  plan.held = 'gone';
  it.flush();
  assert.deepEqual(ports(it.all()), upTo(8));
  assert.deepEqual(stored(t, dir), upTo(8));
  assert.equal(it.get(/** @type {number} */ (ids[0]))?.port, 6, 'the page can still ask for a row it shows');
  add(9);
  it.flush();
  assert.deepEqual(stored(t, dir), upTo(9));
  assert.equal(fs.readFileSync(it.file, 'utf8').split('\n').length, 10, 'each record once');
  assert.equal(fs.existsSync(it.folder), false, 'not archived early');
  assert.deepEqual(timers.delays(), []);
});

test('history: a file that is in order is not written at the start', (t) => {
  const first = history(t);
  first.add(1, 2);
  first.it.close();
  const replaced = t.mock.method(fs, 'renameSync');
  history(t, first.dir).it.load();
  assert.equal(replaced.mock.callCount(), 0);
});

test('history: archives that cannot be listed at the start keep their numbers', (t) => {
  const options = { rotateAt: 3 };
  const first = history(t, undefined, options);
  first.add(...upTo(6));
  first.it.close();
  const plan = holder(t, first.it.folder);
  plan.held = true;
  const { it, dir, timers, add } = history(t, first.dir, options);
  it.load();
  add(...upTo(11, 7));
  plan.held = false;
  timers.run();
  assert.deepEqual(ports(it.all()), upTo(11));
  assert.deepEqual(stored(t, dir, options), upTo(11));
});

test('history: numbers used while the file was refused give way to those in it when the clock was set back', (t) => {
  const first = history(t);
  first.add(...upTo(3));
  first.it.close();
  const plan = holder(t, first.it.file);
  plan.held = true;
  const { it, dir, add } = history(t, first.dir, { now: () => 2 });
  it.load();
  add(4, 5);
  plan.held = false;
  it.flush();
  assert.deepEqual(stored(t, dir), upTo(5));
});

test('history: a clock that was set back does not use a number twice', (t) => {
  const first = history(t);
  first.add(1);
  first.it.add(/** @type {any} */ (row(2, { time: NOW - 5000 })));
  first.it.close();
  const { it, dir, add } = history(t, first.dir);
  it.load();
  add(3);
  it.close();
  assert.deepEqual(stored(t, dir).sort(), [1, 2, 3]);
});

test('history: memory and tries stay bounded while the disk takes nothing', async (t) => {
  for (const refusedAtStart of [false, true]) {
    t.mock.method(Atomics, 'wait', () => 'timed-out');
    let failures = 0;
    const options = { rotateAt: 100, log: () => { failures += 1; } };
    const first = history(t, undefined, options);
    first.add(1);
    first.it.close();
    const plan = holder(t, first.it.file);
    plan.held = refusedAtStart;
    const { it, dir, add } = history(t, first.dir, options);
    it.load();
    plan.held = true;
    fs.writeFileSync(it.folder, 'in the way');
    add(...upTo(1000, 2));
    assert.ok((await it.read()).records.length <= 210);
    assert.ok(failures < 300, `${failures} failures for 1,000 records`);
    plan.held = false;
    fs.rmSync(it.folder);
    it.flush();
    assert.equal(stored(t, dir, options).at(-1), 1000);
    t.mock.restoreAll();
  }
});

test('history: clearing is done later when a file could not be removed', (t) => {
  for (const refusedAtStart of [false, true]) {
    const first = history(t);
    first.add(1, 2);
    first.it.close();
    const plan = holder(t, first.it.file);
    plan.held = refusedAtStart;
    const { it, dir, timers, add } = history(t, first.dir);
    it.load();
    plan.held = true;
    it.clear();
    assert.deepEqual(ports(it.all()), []);
    plan.held = false;
    timers.run();
    assert.deepEqual(stored(t, dir), []);
    add(3);
    it.close();
    assert.deepEqual(stored(t, dir), [3]);
    t.mock.restoreAll();
  }
});

const HOSTS = ['a.example', 'b.example', 'c.example'];
function hosts(t, dir = tempDir(t), rows = HOSTS, options = {}) {
  const timers = manualTimers();
  let replays = 0;
  const it = createNewHosts({ dir, ...timers, replay: () => { replays += 1; return rows.map((host, id) => /** @type {any} */ (row(443, { id, host }))); }, ...options });
  const see = (host) => it.seen(/** @type {any} */ (row(443, { id: 0, host })));
  const names = () => it.list().items.map((item) => item.host).reverse();
  return { it, dir, timers, see, names, replays: () => replays };
}
const listed = (t, dir) => {
  const next = hosts(t, dir, []);
  next.it.load();
  return next.names();
};

test('destinations: a failed save is tried again, and at a quit', (t) => {
  for (const quit of [false, true]) {
    const { it, dir, timers } = hosts(t);
    it.load();
    it.close();
    const plan = holder(t, it.file);
    plan.held = true;
    it.check({ hosts: ['a.example', 'b.example'] });
    timers.run();
    assert.ok(timers.delays()[0] >= 5000, 'each try can block the app');
    plan.held = false;
    if (quit) it.close();
    else timers.run();
    assert.deepEqual(listed(t, dir), ['c.example']);
    assert.deepEqual(timers.delays(), []);
    plan.held = true;
    it.check({ host: 'c.example' });
    it.close();
    assert.deepEqual(timers.delays(), [], 'no try after the quit');
    t.mock.restoreAll();
  }
});

test('destinations: a file that is refused at the start stays, and what was seen and checked meanwhile is added', (t) => {
  const first = hosts(t);
  first.it.load();
  first.it.check({ host: 'a.example' });
  first.it.opened([/** @type {any} */ ({ ...row(443, { host: 'open.example' }), since: NOW, key: 'k' })]);
  first.it.close();
  const old = fs.readFileSync(first.it.file, 'utf8');
  const plan = holder(t, first.it.file);
  plan.held = true;
  const { it, dir, timers, see, names, replays } = hosts(t, first.dir);
  it.load();
  assert.ok(timers.delays()[0] >= 5000, 'read again without a new host');
  timers.run();
  see('a.example');
  assert.ok(timers.delays().every((ms) => ms >= 5000), 'a new host does not hurry the next try');
  for (const host of ['b.example', 'b.example', 'c.example', 'd.example', 'e.example', 'open.example']) see(host);
  it.check({ hosts: ['c.example', 'e.example'] });
  const { last } = it.list();
  timers.run();
  plan.held = 'read';
  it.close();
  plan.held = false;
  assert.equal(fs.readFileSync(it.file, 'utf8'), old);
  it.check({});
  let told = 0;
  it.subscribe(() => { told += 1; });
  plan.held = 'gone';
  timers.run();
  assert.equal(told, 1);
  assert.deepEqual(names(), ['b.example', 'open.example', 'd.example']);
  assert.deepEqual(it.list().items.map((item) => [item.host, item.count, item.up]), [['d.example', 1, 100], ['open.example', 1, 100], ['b.example', 3, 300]]);
  assert.equal(replays(), 0);
  assert.equal(it.get('open.example')?.reason, 'monitor', 'a rule can be made from it');
  assert.deepEqual(listed(t, dir), ['b.example', 'open.example', 'd.example']);
  // The page was drawn before: it has not shown what the file held.
  it.check({ through: last });
  assert.deepEqual(names(), ['b.example', 'open.example', 'd.example']);
  assert.equal(see('a.example'), false);
  assert.equal(see('c.example'), false);
});

test('destinations: a file that is missing or damaged once it can be read is made from the history, without what was checked', (t) => {
  for (const damaged of [null, '{"version":1,']) {
    // The worker must not be used after a late read.
    const { it, dir, timers, see, names } = hosts(t, undefined, undefined, { recover: async () => ({ hosts: { total: 0, last: 0, items: [] }, tail: [] }) });
    fs.writeFileSync(it.file, '{}');
    const plan = holder(t, it.file);
    plan.held = true;
    it.load();
    // The history has this session's connections as well.
    see('a.example');
    see('b.example');
    it.check({ host: 'a.example' });
    const { last } = it.list();
    if (damaged === null) fs.unlinkSync(it.file);
    else fs.writeFileSync(it.file, damaged);
    plan.held = false;
    timers.run();
    assert.deepEqual(names(), ['b.example', 'c.example']);
    assert.deepEqual(it.list().items.map((item) => item.count), [1, 1]);
    timers.run();
    assert.deepEqual(listed(t, dir), ['b.example', 'c.example']);
    // The page was drawn before: it has not shown what came from the history.
    it.check({ through: last });
    assert.deepEqual(names(), ['b.example', 'c.example']);
    t.mock.restoreAll();
  }
});

test('destinations: a full list takes no more after a late read', (t) => {
  const first = hosts(t, undefined, Array.from({ length: NEW }, (_, i) => `h${i}.example`));
  first.it.load();
  first.it.close();
  const plan = holder(t, first.it.file);
  plan.held = true;
  const { it, timers, see } = hosts(t, first.dir);
  it.load();
  see('late.example');
  plan.held = false;
  timers.run();
  assert.equal(it.list().total, NEW);
});

test('destinations: clearing forgets a file that could not be read', (t) => {
  const first = hosts(t);
  first.it.load();
  first.it.close();
  const plan = holder(t, first.it.file);
  plan.held = true;
  const { it, dir, timers } = hosts(t, first.dir);
  it.load();
  it.clear();
  plan.held = false;
  timers.run();
  assert.deepEqual(it.list().items, []);
  assert.deepEqual(listed(t, dir), []);
});
