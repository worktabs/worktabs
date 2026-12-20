'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const { CoreProcess, proxyEnv, upstreamProxy } = require('../src/network/core-process');

// A stand-in for the core: answers each request line, and can push events.
function fakeCore(answer) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  let buffer = '';
  child.stdin.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const request = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      const reply = answer(request);
      if (reply) child.stdout.write(`${JSON.stringify({ id: request.id, ...reply })}\n`);
    }
  });
  return child;
}

test('requests get the reply with their own id, and events are passed on', async () => {
  let child;
  const core = new CoreProcess({
    exe: 'core',
    spawn: /** @type {any} */ (() => (child = fakeCore((r) => (r.op === 'openScope' ? { ok: true, port: 4100, token: 't' } : { ok: false, error: 'nope' })))),
  });
  const events = [];
  core.on('event', (e) => events.push(e));
  const [open, refused] = await Promise.allSettled([core.request('openScope', { scope: 'wt' }), core.request('other')]);
  assert.deepEqual(open.status === 'fulfilled' && [open.value.port, open.value.token], [4100, 't']);
  assert.equal(refused.status === 'rejected' && refused.reason.message, 'nope');
  child.stdout.write('{"event":"finished","conn":1}\nnot json\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, [{ event: 'finished', conn: 1 }]);
});

test('requests in flight fail when the core exits', async () => {
  let child;
  const core = new CoreProcess({ exe: 'core', spawn: /** @type {any} */ (() => (child = fakeCore(() => null))) });
  const pending = core.request('hello');
  child.emit('exit', 1);
  await assert.rejects(pending, /exited/);
});

test('a failed write to the core fails the requests instead of throwing', async () => {
  let child;
  const core = new CoreProcess({ exe: 'core', spawn: /** @type {any} */ (() => (child = fakeCore(() => null))) });
  const pending = core.request('hello');
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await assert.rejects(pending, /EPIPE/);
});

test('proxy variables carry the token and keep local addresses direct', () => {
  const env = proxyEnv({ port: 4100, token: 'abc', env: { NO_PROXY: 'corp.example, localhost' }, local: ['127.0.0.1:9000'] });
  assert.equal(env.HTTPS_PROXY, 'http://wt:abc@127.0.0.1:4100');
  assert.equal(env.ALL_PROXY, 'socks5h://wt:abc@127.0.0.1:4100');
  assert.equal(env.https_proxy, env.HTTPS_PROXY);
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1,127.0.0.1:9000,corp.example');
});

test('only an http:// proxy of the user is chained', () => {
  assert.equal(upstreamProxy({ HTTPS_PROXY: 'http://127.0.0.1:3128' }), 'http://127.0.0.1:3128');
  assert.equal(upstreamProxy({ http_proxy: 'http://proxy:8080' }), 'http://proxy:8080');
  assert.equal(upstreamProxy({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), null);
  assert.equal(upstreamProxy({}), null);
});
