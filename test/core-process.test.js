'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { CoreError, CoreProcess } = require('../src/network/core-process');
const { fakeCore } = require('./core-fixture');

test('requests get the reply with their own id, and events are passed on', async () => {
  /** @type {any} */
  let child;
  const core = new CoreProcess({
    exe: 'core',
    spawn: /** @type {any} */ (() => (child = fakeCore((r) => (r.op === 'openScope' ? { ok: true, port: 4100 } : r.op === 'hello' ? undefined : { ok: false, code: 'bad-request', error: 'nope' })))),
  });
  const hello = await core.start();
  assert.deepEqual(hello, { version: 5, capabilities: ['connect'] });
  const events = [];
  core.on('event', (e) => events.push(e));
  const [open, refused] = await Promise.allSettled([core.request('openScope', { scope: 'wt' }), core.request('other')]);
  assert.equal(open.status === 'fulfilled' && open.value.port, 4100);
  assert.ok(refused.status === 'rejected' && refused.reason instanceof CoreError);
  assert.equal(refused.status === 'rejected' && refused.reason.code, 'bad-request');
  child.stdout.write('{"event":"finished","conn":1}\nnot json\nnull\n{"id":999,"ok":true}\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, [{ event: 'finished', conn: 1 }]);
});

test('a core that speaks another protocol version is not used', async () => {
  /** @type {any} */
  let child;
  const core = new CoreProcess({ exe: 'core', spawn: /** @type {any} */ (() => (child = fakeCore(() => undefined, { version: 1 }))) });
  await assert.rejects(core.start(), /protocol 1/);
  assert.equal(child.killed, true);
});

test('requests in flight fail when the core exits, and later ones fail at once', async () => {
  /** @type {any} */
  let child;
  const core = new CoreProcess({ exe: 'core', spawn: /** @type {any} */ (() => (child = fakeCore((r) => (r.op === 'hello' ? undefined : null)))) });
  await core.start();
  const exits = [];
  core.on('exit', (code) => exits.push(code));
  const pending = core.request('openScope');
  child.emit('exit', 1);
  child.emit('exit', 1);
  await assert.rejects(pending, /exited/);
  await assert.rejects(core.request('openScope'), /not running/);
  assert.deepEqual(exits, [1], 'one exit, however the process reports it');
});

test('a failed write to the core fails the requests instead of throwing', async () => {
  /** @type {any} */
  let child;
  const core = new CoreProcess({ exe: 'core', spawn: /** @type {any} */ (() => (child = fakeCore((r) => (r.op === 'hello' ? undefined : null)))) });
  await core.start();
  const pending = core.request('openScope');
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await assert.rejects(pending, /EPIPE/);
});

test('a request the core never answers times out', async () => {
  const core = new CoreProcess({ exe: 'core', timeout: 10, spawn: /** @type {any} */ (() => fakeCore((r) => (r.op === 'hello' ? undefined : null))) });
  await core.start();
  await assert.rejects(core.request('openScope'), /did not answer openScope/);
});

test('a core that cannot be spawned fails its start', async () => {
  /** @type {any} */
  let child;
  const core = new CoreProcess({ exe: 'missing', spawn: /** @type {any} */ (() => (child = fakeCore(() => null))) });
  const started = core.start();
  child.emit('error', Object.assign(new Error('spawn missing ENOENT'), { code: 'ENOENT' }));
  await assert.rejects(started, /ENOENT/);
});

test('only pending requests receive their own progress events', async () => {
  const child = fakeCore((r) => r.op === 'hello' ? undefined : null);
  const core = new CoreProcess({ exe: 'core', spawn: () => child });
  await core.start();
  const events = [];
  const first = core.request('usage', {}, (event) => events.push(event));
  const second = core.request('usage', {}, () => events.push('wrong request'));
  const [, a, b] = child.requests;
  child.stdout.write(`{"id":${a.id},"event":"usageRange"}\n{"id":${a.id},"ok":true}\n`);
  child.stdout.write(`{"id":${a.id},"event":"late"}\n{"id":${b.id},"ok":true}\n`);
  await Promise.all([first, second]);
  assert.deepEqual(events, ['usageRange']);
});
