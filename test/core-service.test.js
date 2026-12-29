'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');

const { createActivity } = require('../src/network/activity');
const { createConnections } = require('../src/network/connections');
const { createCoreService, holdPort, protocolOf } = require('../src/network/core-service');
const { fakeCore } = require('./core-fixture');

const source = (/** @type {string} */ worktree) => /** @type {const} */ ({ kind: 'workload', worktree, repository: 'C:/repo' });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A service over fake cores, with timers and port holds the test drives.
 * @param {{ enabled?: boolean, blocks?: boolean, answer?: (request: any) => any, platform?: NodeJS.Platform, fail?: boolean, rules?: string | null,
 *   ask?: (question: any) => Promise<'allowOnce' | 'deny' | null> }} [options]
 */
function harness({ enabled = true, blocks = false, answer = () => undefined, platform = 'win32', fail = false, rules = '{"version":1}', ask = undefined, first = undefined } = {}) {
  const state = { enabled, blocks, fail, answer, rules, hosts: ['192.168.1.5'] };
  /** @type {any[]} */
  const children = [];
  /** @type {{ fn: () => void, ms: number }[]} */
  const timers = [];
  /** @type {string[]} */
  const holds = [];
  /** @type {string[]} */
  const logs = [];
  let tokens = 0;
  const activity = createActivity({ first });
  const connections = createConnections();
  /** @type {string[]} */
  const statuses = [];
  const service = createCoreService({
    statusChanged: () => statuses.push(service.status().state),
    exe: 'core', enabled: () => state.enabled, blocks: () => state.blocks, activity, connections, rulesText: () => state.rules, hostAddresses: () => state.hosts, ask,
    log: (line) => logs.push(line), platform,
    token: () => `${String(++tokens).padStart(2, '0')}${'t'.repeat(46)}`,
    spawn: /** @type {any} */ (() => {
      const child = fakeCore(state.fail ? () => null : state.answer);
      if (state.fail) setImmediate(() => child.emit('error', new Error('spawn core ENOENT')));
      children.push(child);
      return child;
    }),
    hold: async (port, address) => {
      assert.equal(address, platform === 'win32' ? '127.0.0.2' : '127.0.0.1', 'held where the tabs point');
      holds.push(`hold ${port}`);
      return { close: async () => { holds.push(`release ${port}`); } };
    },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
  });
  return { service, children, timers, holds, logs, activity, connections, statuses, state };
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
  assert.deepEqual(opens.map((/** @type {any} */ r) => [r.scope, r.address, r.upstream]), [['a:1', '127.0.0.2', null], ['b:2', '127.0.0.2', null]]);
  assert.notEqual(opens[0].token, opens[1].token);
  assert.equal(a.env.HTTPS_PROXY, `http://wt:${opens[0].token}@127.0.0.2:4100`);
  assert.equal(a.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(b.env.HTTPS_PROXY, `http://wt:${opens[1].token}@127.0.0.2:4101`);
  assert.deepEqual(h.service.coverage('a'), { reason: 'recording', watched: true, capability: { path: 'core-local', environment: 'tabs', level: 'observe', state: 'active' } });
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

test('finished connections become activity events with the worktree, the outcome and the core\'s decision', async () => {
  const h = harness();
  const a = await h.service.open(tab('a'), {});
  const recorded = (/** @type {object} */ matched) => ({ action: 'allow', reason: 'monitor', mode: 'strict', rule: null, scope: 'app',
    addresses: [], unresolved: false, approval: null, via: null, matched });
  const send = (/** @type {object} */ event) => h.children[0].stdout.write(`${JSON.stringify({ event: 'finished', scope: 'a:1', via: 'direct', ...event })}\n`);
  send({ method: 'CONNECT', host: 'registry.npmjs.org', port: 443, ip: '104.16.0.1', outcome: 'ok', reason: null, up: 10, down: 20, ms: 30, token: 'valid',
    challenged: true, decision: { ...recorded({ action: 'allow', reason: 'rule-allow', rule: 'npm' }), rule: 'npm', addresses: ['104.16.0.1'] } });
  send({ method: 'HTTP', host: 'example.com', port: 80, ip: null, outcome: 'rejected', reason: 'token_missing', up: 0, down: 0, ms: 1, token: 'missing',
    decision: recorded({ action: 'deny', reason: 'not-allowed', rule: null }) });
  send({ method: 'SOCKS5', host: 'git.example', port: 22, outcome: 'ok', reason: null, up: 1, down: 1, ms: 1, token: 'valid', via: 'upstream',
    decision: { ...recorded({ action: 'allow', reason: 'default-allow', rule: null }), via: 'upstream-proxy', unresolved: true } });
  send({ method: 'CONNECT', host: 'blocked.example', port: 443, outcome: 'rejected', reason: 'policy_denied', up: 0, down: 0, ms: 1, token: 'valid',
    enforced: true, decision: { ...recorded(undefined), action: 'deny', reason: 'rule-deny', rule: 'no', matched: undefined } });
  send({ method: 'UNKNOWN', host: null, port: null, outcome: 'error', reason: 'header_timeout' });
  send({ method: 'CONNECT', host: 'x.example', port: 443, scope: 'nobody:9', outcome: 'ok', decision: recorded(null) });
  send({ method: 'CONNECT', host: 'bad host', port: 443, outcome: 'ok', decision: recorded(null) });
  send({ method: 'CONNECT', host: 'no-decision.example', port: 443, outcome: 'ok' });
  h.children[0].stdout.write('{"event":"stats","conns":[]}\n');
  await tick();
  // A connection that ends after its tab still has the tab's worktree.
  a?.close();
  send({ method: 'CONNECT', host: 'late.example', port: 8443, outcome: 'closed', reason: 'client_reset', up: 0, down: 0, ms: 9, token: 'valid',
    decision: recorded({ action: 'allow', reason: 'default-allow', rule: null }) });
  await tick();
  const events = h.activity.recent();
  assert.deepEqual(events.map((e) => [e.path, e.protocol, e.host, e.port, e.kind, e.action, e.reason, e.mode]), [
    ['core-local', 'https', 'registry.npmjs.org', 443, 'connect', 'allow', 'monitor', 'strict'],
    ['core-local', 'http', 'example.com', 80, 'http', 'deny', 'monitor', 'strict'],
    ['core-local', 'tcp', 'git.example', 22, 'socks', 'allow', 'monitor', 'strict'],
    ['core-local', 'https', 'blocked.example', 443, 'connect', 'deny', 'rule-deny', 'strict'],
    ['core-local', 'tcp', 'late.example', 8443, 'connect', 'allow', 'monitor', 'strict'],
  ]);
  assert.deepEqual(events[0].source, { kind: 'workload', worktree: 'C:/repo-a', repository: 'C:/repo' });
  assert.deepEqual(events[0].matched, { action: 'allow', reason: 'rule-allow', rule: 'npm' });
  assert.deepEqual(events[1].matched, { action: 'deny', reason: 'not-allowed', rule: null });
  assert.deepEqual(events[0].outcome, { result: 'ok', reason: null, up: 10, down: 20, ms: 30, token: 'valid', challenged: true });
  assert.equal(events[1].outcome?.reason, 'token_missing');
  assert.deepEqual([events[2].via, events[2].unresolved], ['upstream-proxy', true]);
  assert.equal(events[3].outcome?.reason, 'policy_denied');
});

test('the core gets the rules before any scope, again when they change, and scopes that only record', async () => {
  const h = harness({ rules: '{"version":1,"mode":"strict"}' });
  assert.ok(await h.service.open(tab('a'), {}));
  const requests = () => h.children[0].requests.map((/** @type {any} */ r) => r.op);
  assert.deepEqual(requests(), ['hello', 'setRules', 'openScope']);
  const [rules, open] = h.children[0].requests.slice(1);
  assert.deepEqual([rules.rules, rules.hostAddresses], ['{"version":1,"mode":"strict"}', ['192.168.1.5']]);
  assert.deepEqual([open.enforce, open.source], [false, { kind: 'workload', worktree: 'C:/repo-a', repository: 'C:/repo' }]);
  h.state.rules = null;
  h.service.rulesChanged();
  await tick();
  assert.deepEqual(h.children[0].requests.at(-1), { op: 'setRules', id: 4, rules: null, hostAddresses: ['192.168.1.5'] });
  // This machine's addresses changed: the core's next stats tick sends them, and only then.
  const stats = () => h.children[0].stdout.write(`${JSON.stringify({ event: 'stats', conns: 0, dropped: 0 })}\n`);
  stats();
  await tick();
  assert.equal(h.children[0].requests.length, 4, 'nothing changed, nothing sent');
  h.state.hosts = ['192.168.1.5', '203.0.113.7'];
  stats();
  await tick();
  assert.deepEqual(h.children[0].requests.at(-1), { op: 'setRules', id: 5, rules: null, hostAddresses: ['192.168.1.5', '203.0.113.7'] });
  // A core that refuses the rules applies none; the app says so in its log.
  const refusing = harness({ answer: (r) => (r.op === 'setRules' ? { ok: false, code: 'bad-rules', error: 'the rules are invalid' } : undefined) });
  assert.ok(await refusing.service.open(tab('a'), {}));
  assert.match(refusing.logs.join('\n'), /the rules were not applied \(the rules are invalid\)/);
});

test('a connection the core holds is asked about, and the answer goes back to the core', async () => {
  /** @type {any[]} */
  const asked = [];
  /** @type {((answer: 'allowOnce' | 'deny') => void)[]} */
  const answers = [];
  const h = harness({ ask: (question) => { asked.push(question); return new Promise((resolve) => answers.push(resolve)); } });
  assert.ok(await h.service.open(tab('a'), {}));
  const push = (/** @type {object} */ event) => h.children[0].stdout.write(`${JSON.stringify(event)}\n`);
  const sent = () => h.children[0].requests.filter((/** @type {any} */ r) => r.op === 'answer').map((/** @type {any} */ r) => [r.pending, r.answer]);
  push({ event: 'pending', id: 'pending-1', scope: 'a:1', protocol: 'https', host: 'new.example', port: 443, timeoutMs: 60000 });
  await tick();
  assert.deepEqual([asked[0].tabId, asked[0].destination, asked[0].timeoutMs], ['a', { protocol: 'https', host: 'new.example', port: 443 }, 60000]);
  answers[0]('allowOnce');
  await tick();
  assert.deepEqual(sent(), [['pending-1', 'allowOnce']]);
  // A question that ended before the user answered is withdrawn, and its answer is not sent.
  push({ event: 'pending', id: 'pending-2', scope: 'a:1', protocol: 'https', host: 'new.example', port: 443, timeoutMs: 60000 });
  await tick();
  push({ event: 'pendingEnded', id: 'pending-2', result: 'expired' });
  await tick();
  assert.equal(asked[1].signal.aborted, true);
  answers[1]('allowOnce');
  await tick();
  assert.deepEqual(sent(), [['pending-1', 'allowOnce']]);
  // A scope the app does not know is never asked about.
  push({ event: 'pending', id: 'pending-3', scope: 'nobody:1', protocol: 'https', host: 'new.example', port: 443 });
  await tick();
  assert.equal(asked.length, 2);
  assert.deepEqual(sent().at(-1), ['pending-3', 'deny']);
  // Without a way to ask, the answer is no.
  const silent = harness();
  assert.ok(await silent.service.open(tab('a'), {}));
  silent.children[0].stdout.write(`${JSON.stringify({ event: 'pending', id: 'pending-1', scope: 'a:1', protocol: 'https', host: 'x.example', port: 443 })}\n`);
  await tick();
  assert.deepEqual(silent.children[0].requests.at(-1), { op: 'answer', id: 4, pending: 'pending-1', answer: 'deny' });
});

test('of two open connections, a finished one is told by the key its open one had', async () => {
  /** @type {(string | null)[]} */
  const keys = [];
  const h = harness({ first: (/** @type {any} */ _event, /** @type {string | null} */ connection) => { keys.push(connection); return keys.length === 2; } });
  assert.ok(await h.service.open(tab('a'), {}));
  const send = (/** @type {object} */ event) => h.children[0].stdout.write(`${JSON.stringify({ scope: 'a:1', method: 'CONNECT', host: 'x.example', port: 443, ...event })}\n`);
  for (const conn of [1, 2]) {
    send({ event: 'opened', conn });
    send({ event: 'dest', conn });
  }
  await tick();
  const [one, two] = h.connections.list().map((item) => item.key);
  for (const conn of [2, 1]) {
    send({ event: 'finished', conn, via: 'direct', outcome: 'ok', reason: null, up: 1, down: 1, ms: 1, token: 'valid',
      decision: { action: 'allow', reason: 'monitor', mode: 'monitor', rule: null, scope: 'app', addresses: [], unresolved: false, approval: null, via: null } });
  }
  await tick();
  assert.deepEqual(keys, [two, one]);
  assert.deepEqual(h.activity.recent().map((event) => event.first), [false, true]);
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
  assert.equal(await holdPort(port, '127.0.0.1'), null, 'a port someone holds cannot be held');
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  const held = await holdPort(port, '127.0.0.1');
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

test('open connections follow the core\'s reports, and a restarted core neither duplicates nor keeps them', async () => {
  const h = harness();
  assert.ok(await h.service.open(tab('a'), {}));
  const push = (/** @type {any} */ child, /** @type {object} */ event) => child.stdout.write(`${JSON.stringify(event)}\n`);
  const [first] = h.children;
  push(first, { event: 'opened', conn: 1, scope: 'a:1', client: '127.0.0.1:5000' });
  push(first, { event: 'dest', conn: 1, method: 'CONNECT', host: 'registry.npmjs.org', port: 443, token: 'valid' });
  push(first, { event: 'opened', conn: 2, scope: 'a:1', client: '127.0.0.1:5001' });
  push(first, { event: 'dest', conn: 2, method: 'CONNECT', host: 'new.example', port: 443, token: 'valid' });
  push(first, { event: 'pending', id: 'pending-1', conn: 2, scope: 'a:1', protocol: 'https', host: 'new.example', port: 443, timeoutMs: 60000 });
  // One that never shows its token is not listed, and a scope the app does not know is not either.
  push(first, { event: 'opened', conn: 3, scope: 'a:1', client: '127.0.0.1:5002' });
  push(first, { event: 'opened', conn: 4, scope: 'nobody:1', client: '127.0.0.1:5003' });
  push(first, { event: 'dest', conn: 4, method: 'CONNECT', host: 'x.example', port: 443, token: 'valid' });
  push(first, { event: 'stats', conns: [{ conn: 1, up: 100, down: 2000 }, { conn: 2, up: 0, down: 0 }], dropped: 0 });
  await tick();
  assert.deepEqual(h.connections.list().map((item) => [item.key, item.host, item.protocol, item.kind, item.up, item.down, item.pending]), [
    ['1:1', 'registry.npmjs.org', 'https', 'connect', 100, 2000, false],
    ['1:2', 'new.example', 'https', 'connect', 0, 0, true],
  ]);
  assert.deepEqual(h.connections.list()[0].source, { kind: 'workload', worktree: 'C:/repo-a', repository: 'C:/repo' });
  push(first, { event: 'pendingEnded', id: 'pending-1', result: 'expired' });
  push(first, { event: 'finished', conn: 1, scope: 'a:1', method: 'CONNECT', host: 'registry.npmjs.org', port: 443, via: 'direct', outcome: 'ok',
    reason: null, up: 100, down: 2000, ms: 50, token: 'valid', decision: { action: 'allow', reason: 'monitor', mode: 'monitor', rule: null, scope: 'app',
      addresses: [], unresolved: false, approval: null, via: null, matched: { action: 'allow', reason: 'default-allow', rule: null } } });
  await tick();
  assert.deepEqual(h.connections.list().map((item) => [item.key, item.pending]), [['1:2', false]]);
  assert.equal(h.activity.recent().length, 1);
  // The core exits with a connection open: it was reset, so it goes; the new core starts its
  // numbers again, and its first connection is a new one.
  // Each change of the core's state is told, with or without traffic.
  assert.deepEqual(h.statuses, ['active', 'active']);
  first.emit('exit', 1);
  await tick();
  assert.deepEqual(h.connections.list(), []);
  assert.equal(h.statuses.at(-1), 'interrupted');
  h.timers[0].fn();
  await tick();
  await tick();
  assert.equal(h.statuses.at(-1), 'active');
  const second = h.children[1];
  push(second, { event: 'opened', conn: 1, scope: 'a:1', client: '127.0.0.1:5004' });
  push(second, { event: 'dest', conn: 1, method: 'HTTP', host: 'example.com', port: 80, token: 'valid' });
  // A late line from the old process changes nothing.
  push(first, { event: 'stats', conns: [{ conn: 2, up: 9, down: 9 }], dropped: 0 });
  await tick();
  assert.deepEqual(h.connections.list().map((item) => [item.key, item.host, item.protocol, item.kind]), [['2:1', 'example.com', 'http', 'http']]);
});

test('a program that goes around the core is listed while it is connected, and recorded with its name when it ends', async () => {
  const h = harness();
  const opened = await h.service.open(tab('a'), {});
  opened?.watch(4242);
  await tick();
  const [first] = h.children;
  const push = (/** @type {any} */ child, /** @type {object} */ event) => child.stdout.write(`${JSON.stringify(event)}\n`);
  const watches = (/** @type {any} */ child) => child.requests.filter((/** @type {any} */ r) => r.op === 'watch').map((/** @type {any} */ r) => [r.scope, r.pid]);
  assert.deepEqual(watches(first), [['a:1', 4242]]);
  const direct = { scope: 'a:1', process: 'sync tool.exe', protocol: 'tcp', host: '203.0.113.24', port: 443,
    parents: ['bash.exe', 'C:\\x\\y.exe'], command: 'sync tool.exe now', sameAs: 'Example.com', extra: 'x' };
  const known = { parents: ['bash.exe'], command: 'sync tool.exe now', sameAs: 'example.com' };
  push(first, { event: 'bypassOpened', conn: 1, ...direct });
  push(first, { event: 'bypassOpened', conn: 2, ...direct, protocol: 'udp', host: null, port: null });
  push(first, { event: 'bypassOpened', conn: 3, ...direct, scope: 'nobody:1' });
  // The core's list of what is open names them without bytes.
  push(first, { event: 'stats', conns: [{ conn: 1 }, { conn: 2 }], dropped: 0 });
  await tick();
  assert.deepEqual(h.connections.list().map((item) => [item.path, item.protocol, item.host, item.port, item.source.process]),
    [['core-bypass', 'https', '203.0.113.24', 443, 'sync tool.exe'], ['core-bypass', 'udp', null, null, 'sync tool.exe']]);
  assert.deepEqual(h.connections.list()[0].source.direct, known);
  push(first, { event: 'bypassEnded', conn: 1, ...direct, ms: 4000 });
  push(first, { event: 'bypassEnded', conn: 2, ...direct, protocol: 'udp', host: null, port: null, ms: 900 });
  await tick();
  assert.deepEqual(h.connections.list(), []);
  const [tcp, udp] = h.activity.recent();
  assert.deepEqual([tcp.path, tcp.host, tcp.port, tcp.action, tcp.reason, tcp.matched, tcp.source], ['core-bypass', '203.0.113.24', 443, 'allow', 'bypass', null,
    { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a', process: 'sync tool.exe', direct: known }]);
  // Its bytes were not measured, which is not 0.
  assert.deepEqual([tcp.outcome?.up, tcp.outcome?.down, tcp.outcome?.ms], [null, null, 4000]);
  assert.deepEqual([udp.protocol, udp.host, udp.port], ['udp', null, null]);

  // A restarted core is told again which process to watch.
  first.emit('exit', 1);
  await tick();
  h.timers[0].fn();
  await tick();
  await tick();
  assert.deepEqual(watches(h.children[1]), [['a:1', 4242]]);
});

test('coverage says when connections around the core cannot be seen, and when they can again', async () => {
  const h = harness();
  const opened = await h.service.open(tab('a'), {});
  opened?.watch(4242);
  await tick();
  const push = (/** @type {object} */ event) => h.children[0].stdout.write(`${JSON.stringify(event)}\n`);
  assert.equal(h.service.coverage('a').watched, true);
  const told = h.statuses.length;
  push({ event: 'bypassWatch', ok: false, error: 'Access is denied' });
  await tick();
  assert.equal(h.service.coverage('a').watched, false);
  assert.equal(h.statuses.length, told + 1, 'the view hears of it without traffic');
  assert.match(h.logs.join('\n'), /connections around it are not seen \(Access is denied\)/);
  push({ event: 'bypassWatch', ok: true, error: null });
  await tick();
  assert.equal(h.service.coverage('a').watched, true);

  const refused = harness({ answer: (request) => request.op === 'watch' ? { ok: false, code: 'unsupported', error: 'no' } : undefined });
  (await refused.service.open(tab('a'), {}))?.watch(1);
  await tick();
  await tick();
  assert.equal(refused.service.coverage('a').watched, false);
});

const allowed = { action: 'allow', reason: 'default-allow', mode: 'standard', rule: null, scope: 'app', addresses: [], unresolved: true, approval: null, via: null };
const question = /** @type {const} */ ({ kind: 'connection', source: { kind: 'app' }, destination: { protocol: 'https', host: 'example.com', port: 443 } });
const answering = (/** @type {any} */ request) => (request.op === 'query' ? { ok: true, decision: allowed } : undefined);

test('with recording off, the core starts for the first decision and goes when no mode blocks any more', async () => {
  const h = harness({ enabled: false, blocks: true, answer: answering });
  assert.equal(h.children.length, 0);
  assert.deepEqual(await h.service.decide(question), allowed);
  assert.deepEqual(await h.service.decide({ kind: 'handoff', source: { kind: 'app' } }), allowed);
  assert.equal(h.children.length, 1);
  // The rules go first, and new addresses go before the question they matter to.
  h.state.hosts = ['203.0.113.7'];
  await h.service.decide(question);
  const requests = h.children[0].requests;
  assert.deepEqual(requests.map((/** @type {any} */ r) => r.op), ['hello', 'setRules', 'query', 'query', 'setRules', 'query']);
  assert.deepEqual(requests[2].request, { source: { kind: 'app' }, destination: question.destination });
  assert.deepEqual([requests[3].kind, requests[3].source], ['handoff', { kind: 'app' }]);
  assert.deepEqual(requests[4].hostAddresses, ['203.0.113.7']);
  // Recording is still off for the tabs.
  assert.equal(await h.service.open(tab('a'), {}), null);
  assert.equal(h.service.status().state, 'off');
  h.state.blocks = false;
  h.service.rulesChanged();
  await new Promise((resolve) => h.children[0].once('exit', resolve));
  assert.equal(h.timers.length, 0);
});

test('a tab that is recorded keeps the core when no mode blocks any more', async () => {
  const h = harness({ blocks: true, answer: answering });
  const opened = await h.service.open(tab('a'), {});
  h.state.enabled = false;
  h.state.blocks = false;
  h.service.rulesChanged();
  await tick();
  assert.equal(h.service.status().state, 'active');
  opened?.close();
  await new Promise((resolve) => h.children[0].once('exit', resolve));
});

test('a core that cannot start denies at once until the next try, without a process per request', async () => {
  const h = harness({ enabled: false, blocks: true, fail: true, answer: answering });
  await assert.rejects(h.service.decide(question));
  await assert.rejects(h.service.decide(question), /could not start/);
  assert.equal(h.children.length, 1);
  h.state.fail = false;
  h.timers[0].fn();
  await tick();
  assert.deepEqual(await h.service.decide(question), allowed);
  assert.equal(h.children.length, 2);
});

test('an answer that is no decision is refused', async () => {
  const h = harness({ enabled: false, blocks: true, answer: (request) => (request.op === 'query' ? { ok: true } : undefined) });
  await assert.rejects(h.service.decide(question), /no decision/);
});
