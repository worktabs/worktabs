const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { digest, Ledger } = require('../src/mcp/ledger');
const { tempDir } = require('./support');

const entry = (/** @type {string} */ name) => ({ key: digest(name), id: name, hash: name });

function setup(t) {
  const file = path.join(tempDir(t), 'ledger.json');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const real = fs.renameSync;
  let full = false;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (full) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return real(...args);
  });
  return { file, disk: (/** @type {boolean} */ isFull) => { full = isFull; },
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')).entries.map(({ id, status }) => `${id} ${status}`) };
}

test('a refused reservation leaves the entry as it was', (t) => {
  const { file, disk, saved } = setup(t);
  const ledger = new Ledger(file);
  const a = entry('a');
  const b = entry('b');
  assert.equal(ledger.reserve(a, { status: 'started', reply: { state: 'queued' } }), true);
  disk(true);
  assert.equal(ledger.reserve(a, { reply: { state: 'sending' } }), false);
  assert.deepEqual(a, { ...entry('a'), status: 'started', reply: { state: 'queued' } });
  assert.equal(ledger.reserve(b, { status: 'opening' }), false);
  assert.deepEqual([...ledger.entries.values()], [a]);
  disk(false);
  assert.equal(ledger.reserve(b, { status: 'opening' }), true);
  assert.deepEqual(saved(), ['a started', 'b opening']);
});

test('what has happened is kept in memory and written once the file can be', (t) => {
  const { file, disk, saved } = setup(t);
  let recovered = 0;
  const ledger = new Ledger(file, () => { recovered++; });
  const a = entry('a');
  ledger.reserve(a, { status: 'opening' });
  disk(true);
  ledger.save(a, { status: 'started' });
  assert.equal(ledger.flush(), false);
  t.mock.timers.tick(60_000);
  assert.deepEqual([a.status, saved(), recovered], ['started', ['a opening'], 0]);
  disk(false);
  t.mock.timers.tick(60_000);
  assert.deepEqual([saved(), recovered, ledger.flush()], [['a started'], 1, true]);
  t.mock.timers.tick(60_000);
  assert.equal(recovered, 1);
});

test('the last changes are written on closing, and nothing afterwards by itself', (t) => {
  const { file, disk, saved } = setup(t);
  let recovered = 0;
  const ledger = new Ledger(file, () => { recovered++; });
  const a = entry('a');
  ledger.reserve(a, { status: 'opening' });
  disk(true);
  ledger.save(a, { status: 'interrupted' });
  disk(false);
  ledger.close();
  assert.deepEqual(saved(), ['a interrupted']);
  disk(true);
  ledger.save(a, { status: 'late' });
  disk(false);
  t.mock.timers.tick(60_000);
  assert.deepEqual([saved(), recovered], [['a interrupted'], 0]);
});

test('a ledger that was not read, or is damaged, takes no reservation', (t) => {
  const { file } = setup(t);
  new Ledger(file).reserve(entry('a'), { status: 'started' });
  const text = fs.readFileSync(file, 'utf8');
  const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('held'), { code: 'EBUSY' }); });
  let recovered = 0;
  const ledger = new Ledger(file, () => { recovered++; });
  assert.equal(ledger.load(), false);
  assert.equal(ledger.reserve(entry('b'), { status: 'opening' }), false);
  t.mock.timers.tick(60_000);
  assert.equal(recovered, 0);
  read.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  t.mock.timers.tick(60_000);
  assert.deepEqual([recovered, ledger.entries.size], [1, 1]);

  fs.writeFileSync(file, '{');
  const damaged = new Ledger(file);
  assert.equal(damaged.load(), false);
  assert.equal(damaged.reserve(entry('b'), { status: 'opening' }), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('a check that fails before there is a file does not keep a new ledger off', (t) => {
  const { file } = setup(t);
  const check = t.mock.method(fs, 'lstatSync', () => { throw Object.assign(new Error('held'), { code: 'EBUSY' }); });
  const ledger = new Ledger(file);
  assert.equal(ledger.load(), false);
  check.mock.restore();
  assert.equal(ledger.load(), true);
  assert.equal(ledger.reserve(entry('a'), { status: 'opening' }), true);
});

test('a full ledger takes changes but no new entry', (t) => {
  const { file } = setup(t);
  const entries = Array.from({ length: 4096 }, (_, i) => ({ ...entry(String(i)), status: 'started' }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: entries.slice(1) }));
  const ledger = new Ledger(file);
  assert.equal(ledger.reserve(entries[0], { status: 'started' }), true);
  assert.equal(ledger.reserve(entry('one more'), { status: 'opening' }), false);
  assert.equal(ledger.entries.size, 4096);
  assert.equal(ledger.reserve(entries[0], { reply: { state: 'sending' } }), true);
});
