const assert = require('node:assert/strict');
const test = require('node:test');
const { createCloseGuard } = require('../src/window/window-close');

function setup({ risks = [], response = 0, installing, fail = () => {} } = {}) {
  const calls = [];
  const asked = [];
  const logged = [];
  let release;
  const guard = createCloseGuard({
    installing,
    cancelDialogs: () => { calls.push('cancel'); fail('cancelDialogs'); },
    risks: () => { fail('risks'); return Promise.resolve(risks); },
    messageBox: (options) => { asked.push(options); return new Promise((resolve) => { release = () => resolve({ response }); }); },
    beforeClose: () => { calls.push('before'); fail('beforeClose'); return Promise.resolve(); },
    log: (line) => logged.push(line),
    close: () => calls.push('close'),
    canceled: () => calls.push('canceled'),
  });
  const event = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  return { guard, calls, asked, logged, event, release: () => release() };
}

test('with nothing to lose the window closes after saving', async () => {
  const { guard, calls, asked, event } = setup();
  const first = event();
  await guard.onClose(first);
  assert.equal(first.prevented, true);
  assert.deepEqual(asked, []);
  assert.deepEqual(calls, ['cancel', 'before', 'close']);
  // The close that follows goes through.
  const again = event();
  await guard.onClose(again);
  assert.equal(again.prevented, false);
});

test('it asks first, and canceling keeps the window', async () => {
  const { guard, calls, asked, event, release } = setup({ risks: ['A turn is working'], response: 1 });
  const closing = guard.onClose(event());
  await new Promise(setImmediate);
  assert.equal(asked[0].detail, 'A turn is working');
  assert.equal(asked[0].cancelId, 1);
  // Closing again while it asks does nothing.
  const again = event();
  await guard.onClose(again);
  assert.equal(again.prevented, true);
  assert.equal(asked.length, 1);
  release();
  await closing;
  assert.deepEqual(calls, ['cancel', 'canceled']);
});

test('an extension install alone makes quitting ask first', async () => {
  const { guard, asked, event, release, calls } = setup({ installing: () => true, response: 1 });
  const closing = guard.onClose(event());
  await new Promise(setImmediate);
  assert.match(asked[0].detail, /extension install/);
  assert.equal(asked[0].defaultId, 1);
  release();
  await closing;
  assert.deepEqual(calls, ['cancel', 'canceled']);
});

test('quitting from the question closes the window', async () => {
  const { guard, calls, event, release } = setup({ risks: ['A turn is working'], response: 0 });
  const closing = guard.onClose(event());
  await new Promise(setImmediate);
  release();
  await closing;
  assert.deepEqual(calls, ['cancel', 'before', 'close']);
});

const failing = (step) => (at) => { if (at === step) throw new Error(`${step} failed`); };

test('a failed check of what quitting would lose asks instead of keeping the window open for good (#767)', async () => {
  const { guard, calls, asked, logged, event, release } = setup({ fail: failing('risks') });
  const closing = guard.onClose(event());
  await new Promise(setImmediate);
  assert.equal(asked[0].detail, 'Could not check what quitting would lose.');
  assert.equal(asked[0].defaultId, 1);
  release();
  await closing;
  assert.deepEqual(calls, ['cancel', 'before', 'close']);
  assert.match(logged[0], /risks failed/);
});

test('what is saved before quitting may fail without keeping the window open (#767)', async () => {
  const { guard, calls, logged, event } = setup({ fail: failing('beforeClose') });
  await guard.onClose(event());
  assert.deepEqual(calls, ['cancel', 'before', 'close']);
  assert.match(logged[0], /beforeClose failed/);
});

test('an error while the dialogs are canceled does not block the next close (#767)', async () => {
  let broken = true;
  const { guard, calls, event } = setup({ fail: (at) => { if (broken && at === 'cancelDialogs') throw new Error('no page'); } });
  await assert.rejects(guard.onClose(event()), /no page/);
  broken = false;
  await guard.onClose(event());
  assert.equal(calls.at(-1), 'close');
});
