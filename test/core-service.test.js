'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');

const { createActivity } = require('../src/network/activity');
const { createCoreService, holdPort, protocolOf } = require('../src/network/core-service');
const { parsePolicy } = require('../src/network/policy');
const { fakeCore } = require('./core-fixture');

const source = (/** @type {string} */ worktree) => /** @type {const} */ ({ kind: 'workload', worktree, repository: 'C:/repo' });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A service over fake cores, with timers and port holds the test drives.
 * @param {{ enabled?: boolean, answer?: (request: any) => any, platform?: NodeJS.Platform, fail?: boolean, policy?: any }} [options]
 */
function harness({ enabled = true, answer = () => undefined, platform = 'win32', fail = false, policy = null } = {}) {
  const state = { enabled, fail, answer };
  /** @type {any[]} */
  const children = [];
  /** @type {{ fn: () => void, ms: number }[]} */
  const timers = [];
  /** @type {string[]} */
  const holds = [];
  /** @type {string[]} */
  const logs = [];
  let tokens = 0;
  const activity = createActivity();
  const service = createCoreService({
    exe: 'core', enabled: () => state.enabled, activity, rules: () => policy, log: (line) => logs.push(line), platform,
    token: () => `${String(++tokens).padStart(2, '0')}${'t'.repeat(46)}`,
    spawn: /** @type {any} */ (() => {
      const child = fakeCore(state.fail ? () => null : state.answer);
      if (state.fail) setImmediate(() => child.emit('error', new Error('spawn core ENOENT')));
      children.push(child);
      return child;
    }),
    hold: async (port) => {
      holds.push(`hold ${port}`);
      return { close: async () => { holds.push(`release ${port}`); } };
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
  });
  return { service, children, timers, holds, logs, activity, state };
}

const tab = (/** @type {string} */ id) => ({ id, source: source(`C:/repo-${id}`) });

test('with recording off, a tab starts as it always did and no core is started', async () => {
  const h = harness({ enabled: false });
  assert.equal(await h.service.open(tab('a'), { HTTPS_PROXY: 'http://proxy:1' }), null);
  assert.equal(h.children.length, 0);
  assert.equal(h.service.coverage('a').reason, 'off');
  assert.equal(h.service.coverage('a').capability.level, 'none');
  assert.equal(h.service.coverage('unknown').reason, 'off');
  assert.equal(h.service.status().state, 'off');
});

test('each launch gets a scope of its own on one core, and closing it closes the scope', async () => {
  const h = harness();
  const a = await h.service.open(tab('a'), { PATH: 'x' }, { nodeEnvProxy: true });
  const b = await h.service.open(tab('b'), { PATH: 'x' });
  assert.ok(a && b);
  assert.equal(h.children.length, 1, 'one core for every tab');
  const opens = h.children[0].requests.filter((/** @type {any} */ r) => r.op === 'openScope');
  assert.deepEqual(opens.map((/** @type {any} */ r) => [r.scope, r.upstream]), [['a:1', null], ['b:2', null]]);
  assert.notEqual(opens[0].token, opens[1].token);
  assert.equal(a.env.HTTPS_PROXY, `http://wt:${opens[0].token}@127.0.0.1:4100`);
  assert.equal(a.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(b.env.HTTPS_PROXY, `http://wt:${opens[1].token}@127.0.0.1:4101`);
  assert.deepEqual(h.service.coverage('a'), { reason: 'recording', capability: { path: 'core-local', environment: 'tabs', level: 'observe', state: 'active' } });
  assert.equal(h.service.status().state, 'active');
  a.close();
  a.close();
  await tick();
  assert.deepEqual(h.children[0].requests.filter((/** @type {any} */ r) => r.op === 'closeScope').map((/** @type {any} */ r) => r.scope), ['a:1']);
  assert.equal(h.service.status().scopes, 1);
});

test('the user\'s http:// proxy is chained; one the core cannot use leaves the tab unrecorded', async () => {
  const h = harness();
  const chained = await h.service.open(tab('a'), { HTTPS_PROXY: 'http://me:pw@proxy:8080', NO_PROXY: 'corp.example' });
  assert.ok(chained);
  assert.equal(h.children[0].requests.find((/** @type {any} */ r) => r.op === 'openScope').upstream, 'http://me:pw@proxy:8080');
  assert.equal(chained.env.NO_PROXY, 'localhost,127.0.0.1,::1,corp.example');
  assert.equal(h.service.coverage('a').capability.handoff, 'target-visible');
  assert.equal(await h.service.open(tab('b'), { ALL_PROXY: 'socks5://proxy:1080' }), null);
  assert.equal(h.service.coverage('b').reason, 'upstream-socks');
  assert.equal(h.service.coverage('b').capability.level, 'none');
  assert.match(h.logs.join('\n'), /b starts unrecorded \(upstream-socks\)/);
});

test('local tabs are recorded on Windows and macOS only in this version', async () => {
  const h = harness({ platform: 'linux' });
  assert.equal(await h.service.open(tab('a'), {}), null);
  assert.equal(h.service.coverage('a').reason, 'platform');
  assert.equal(h.children.length, 0);
  assert.ok(await harness({ platform: 'darwin' }).service.open(tab('a'), {}));
});

test('a core that cannot start leaves the tab unrecorded and says why', async () => {
  const h = harness({ fail: true });
  assert.equal(await h.service.open(tab('a'), {}), null);
  assert.equal(h.service.coverage('a').reason, 'core-unavailable');
  assert.match(h.logs.join('\n'), /could not start/);
  assert.equal(h.timers.length, 0, 'nothing to restart for: no tab uses it');
  // A refused scope is told the same way.
  const refused = harness({ answer: (r) => (r.op === 'openScope' ? { ok: false, code: 'listen-failed', error: 'no' } : undefined) });
  assert.equal(await refused.service.open(tab('a'), {}), null);
  assert.equal(refused.service.coverage('a').reason, 'core-unavailable');
});

test('an exited core is restarted on the same ports with the same tokens, and the gap is reported', async () => {
  const h = harness();
  const a = await h.service.open(tab('a'), {});
  assert.ok(a);
  const [first] = h.children;
  const token = first.requests.find((/** @type {any} */ r) => r.op === 'openScope').token;
  first.emit('exit', 1);
  await tick();
  assert.equal(h.service.status().state, 'interrupted');
  assert.equal(h.service.coverage('a').capability.state, 'interrupted');
  assert.deepEqual(h.holds, ['hold 4100'], 'the port is held while the core is down');
  assert.deepEqual(h.timers.map((t) => t.ms), [500]);
  h.timers[0].fn();
  await tick();
  await tick();
  const second = h.children[1];
  const reopened = second.requests.find((/** @type {any} */ r) => r.op === 'openScope');
  assert.deepEqual([reopened.scope, reopened.token, reopened.port], ['a:1', token, 4100]);
  assert.deepEqual(h.holds, ['hold 4100', 'release 4100'], 'released before the core binds again');
  const status = h.service.status();
  assert.equal(status.state, 'active');
  assert.equal(status.restarts, 1);
  assert.equal(status.gaps.length, 1);
  assert.deepEqual([status.gaps[0].reason, status.gaps[0].moved], ['exited', 0]);
  assert.match(h.logs.join('\n'), /running again after \d+ ms$/m);
});

test('a port taken while the core was down is replaced, and the tab is told to restart', async () => {
  const h = harness();
  assert.ok(await h.service.open(tab('a'), {}));
  h.state.answer = (r) => (r.op === 'openScope' && r.port ? { ok: false, code: 'port-in-use', error: 'taken' } : undefined);
  h.children[0].emit('exit', 1);
  await tick();
  h.timers[0].fn();
  await tick();
  await tick();
  await tick();
  const opens = h.children[1].requests.filter((/** @type {any} */ r) => r.op === 'openScope');
  assert.deepEqual(opens.map((/** @type {any} */ r) => r.port), [4100, undefined]);
  assert.equal(h.service.status().gaps[0].moved, 1);
  assert.match(h.logs.join('\n'), /1 tab\(s\) must restart/);
});

test('failed restarts back off up to 30 seconds and keep trying while tabs use the core', async () => {
  const h = harness();
  assert.ok(await h.service.open(tab('a'), {}));
  h.state.fail = true;
  h.children[0].emit('exit', 1);
  await tick();
  for (let i = 0; i < 8; i++) {
    h.timers[h.timers.length - 1].fn();
    await tick();
    await tick();
  }
  assert.deepEqual(h.timers.map((t) => t.ms), [500, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(h.service.status().state, 'interrupted');
  assert.equal(h.service.status().failures, 8);
  h.state.fail = false;
  h.timers[h.timers.length - 1].fn();
  await tick();
  await tick();
  assert.equal(h.service.status().state, 'active');
});

test('a new tab during an interruption starts the core at once', async () => {
  const h = harness();
  const a = await h.service.open(tab('a'), {});
  h.children[0].emit('exit', 1);
  await tick();
  assert.ok(await h.service.open(tab('b'), {}));
  assert.equal(h.children.length, 2);
  assert.equal(h.service.status().state, 'active');
  a?.close();
});

test('finished connections become activity events with the worktree, the outcome and what the rules would do', async () => {
  const policy = parsePolicy(JSON.stringify({ version: 1, mode: 'strict', scopes: [], proxies: [],
    rules: [{ id: 'npm', action: 'allow', host: 'registry.npmjs.org' }] })).policy;
  const h = harness({ policy });
  const a = await h.service.open(tab('a'), {});
  const send = (/** @type {object} */ event) => h.children[0].stdout.write(`${JSON.stringify({ event: 'finished', scope: 'a:1', via: 'direct', ...event })}\n`);
  send({ method: 'CONNECT', host: 'registry.npmjs.org', port: 443, ip: '104.16.0.1', outcome: 'ok', reason: null, up: 10, down: 20, ms: 30, token: 'valid', challenged: true });
  send({ method: 'HTTP', host: 'example.com', port: 80, ip: '93.184.216.34', outcome: 'rejected', reason: 'token_missing', up: 0, down: 0, ms: 1, token: 'missing' });
  send({ method: 'SOCKS5', host: 'git.example', port: 22, outcome: 'ok', reason: null, up: 1, down: 1, ms: 1, token: 'valid', via: 'upstream' });
  send({ method: 'UNKNOWN', host: null, port: null, outcome: 'error', reason: 'header_timeout' });
  send({ method: 'CONNECT', host: 'x.example', port: 443, scope: 'nobody:9', outcome: 'ok' });
  send({ method: 'CONNECT', host: 'bad host', port: 443, outcome: 'ok' });
  h.children[0].stdout.write('{"event":"stats","conns":[]}\n');
  await tick();
  // A connection that ends after its tab still has the tab's worktree.
  a?.close();
  send({ method: 'CONNECT', host: 'late.example', port: 8443, outcome: 'closed', reason: 'client_reset', up: 0, down: 0, ms: 9, token: 'valid' });
  await tick();
  const events = h.activity.recent();
  assert.deepEqual(events.map((e) => [e.path, e.protocol, e.host, e.port, e.kind, e.action, e.reason, e.mode]), [
    ['core-local', 'https', 'registry.npmjs.org', 443, 'connect', 'allow', 'monitor', 'strict'],
    ['core-local', 'http', 'example.com', 80, 'http', 'deny', 'monitor', 'strict'],
    ['core-local', 'tcp', 'git.example', 22, 'socks', 'allow', 'monitor', 'strict'],
    ['core-local', 'tcp', 'late.example', 8443, 'connect', 'allow', 'monitor', 'strict'],
  ]);
  assert.deepEqual(events[0].source, { kind: 'workload', worktree: 'C:/repo-a', repository: 'C:/repo' });
  assert.deepEqual(events[0].matched, { action: 'allow', reason: 'rule-allow', rule: 'npm' });
  assert.deepEqual(events[1].matched, { action: 'deny', reason: 'not-allowed', rule: null }, 'Strict would have asked, and nothing could');
  assert.deepEqual(events[0].outcome, { result: 'ok', reason: null, up: 10, down: 20, ms: 30, token: 'valid', challenged: true });
  assert.equal(events[1].outcome?.reason, 'token_missing');
  assert.deepEqual([events[2].via, events[2].unresolved], ['upstream-proxy', true]);
  assert.equal(events[0].unresolved, false, 'the core connected the address it resolved');
});

test('under Monitor rules or none at all, the decision is the one evaluate gives', async () => {
  const monitor = parsePolicy(JSON.stringify({ version: 1, mode: 'monitor', scopes: [], proxies: [], rules: [] })).policy;
  for (const policy of [monitor, null]) {
    const h = harness({ policy });
    assert.ok(await h.service.open(tab('a'), {}));
    h.children[0].stdout.write(`${JSON.stringify({ event: 'finished', scope: 'a:1', method: 'CONNECT', host: 'x.example', port: 443, via: 'direct', outcome: 'ok' })}\n`);
    await tick();
    const [event] = h.activity.recent();
    assert.deepEqual([event.action, event.reason], ['allow', policy ? 'monitor' : 'policy-unavailable']);
  }
});

test('an upstream that asks for NTLM leaves later tabs unrecorded', async () => {
  const h = harness();
  const base = { HTTPS_PROXY: 'http://proxy:8080' };
  assert.ok(await h.service.open(tab('a'), base));
  h.children[0].stdout.write(`${JSON.stringify({ event: 'finished', scope: 'a:1', method: 'CONNECT', host: 'x.example', port: 443,
    via: 'upstream', outcome: 'error', reason: 'upstream_auth_unsupported', up: 0, down: 0, ms: 1, token: 'valid' })}\n`);
  await tick();
  assert.equal(await h.service.open(tab('b'), base), null);
  assert.equal(h.service.coverage('b').reason, 'upstream-auth');
  assert.ok(await h.service.open(tab('c'), {}), 'tabs without that proxy are still recorded');
});

test('turned off, the core goes with the last tab that used it; stop ends it at quit', async () => {
  const h = harness();
  const a = await h.service.open(tab('a'), {});
  h.state.enabled = false;
  assert.equal(await h.service.open(tab('b'), {}), null);
  a?.close();
  await tick();
  await tick();
  assert.equal(h.service.status().state, 'off');
  // The core's exit after a stop is not an interruption.
  assert.equal(h.timers.length, 0);

  const q = harness();
  assert.ok(await q.service.open(tab('a'), {}));
  q.service.stop();
  await tick();
  await tick();
  assert.equal(q.timers.length, 0);
  assert.equal(q.service.status().state, 'idle');
});

test('the protocol a rule would name follows the request kind and the port', () => {
  assert.equal(protocolOf('HTTP', 8080), 'http');
  assert.equal(protocolOf('CONNECT', 443), 'https');
  assert.equal(protocolOf('SOCKS5', 80), 'http');
  assert.equal(protocolOf('CONNECT', 22), 'tcp');
});

test('a held port resets connections at once and can be released for the core', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {net.AddressInfo} */ (probe.address()).port;
  assert.equal(await holdPort(port), null, 'a port someone holds cannot be held');
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  const held = await holdPort(port);
  assert.ok(held);
  const error = await new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', resolve);
    socket.on('close', () => resolve(null));
  });
  assert.ok(!error || /** @type {any} */ (error).code === 'ECONNRESET');
  await held.close();
  const again = net.createServer();
  await new Promise((resolve, reject) => { again.once('error', reject); again.listen(port, '127.0.0.1', () => resolve(undefined)); });
  await new Promise((resolve) => again.close(() => resolve(undefined)));
});
