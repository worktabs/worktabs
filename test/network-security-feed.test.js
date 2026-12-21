'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createActivity } = require('../src/network/activity');
const { createConnections } = require('../src/network/connections');
const { createSecurityFeed, environmentOf } = require('../src/network/security-feed');

/** @param {Partial<import('../src/network/policy').Decision>} fields */
const decision = (fields = {}) => /** @type {import('../src/network/policy').Decision} */ ({
  action: 'allow', reason: 'default-allow', mode: 'standard', rule: null, scope: 'app', addresses: [], unresolved: false, approval: null, via: null, ...fields,
});
const tree = (/** @type {string} */ worktree) => /** @type {const} */ ({ kind: 'workload', worktree, repository: 'C:/repo', launch: 'x' });
const npm = { protocol: 'https', host: 'registry.npmjs.org', port: 443 };

function setup(state = { value: 'active' }) {
  const activity = createActivity({ now: () => 5000 });
  const connections = createConnections({ now: () => 4000 });
  /** @type {(() => void)[]} */
  const timers = [];
  /** @type {any[]} */
  const sent = [];
  const feed = createSecurityFeed({
    activity, connections, environmentOf: (source) => environmentOf(source, 'win32'), recording: () => ({ state: state.value }),
    send: (type, data) => sent.push([type, data]), schedule: (fn) => timers.push(fn),
  });
  const flush = () => { for (const fn of timers.splice(0)) fn(); };
  return { activity, connections, feed, sent, flush, timers };
}

test('each decision becomes a row with its outcome, and bytes only where they were measured', () => {
  const { activity, feed } = setup();
  // Electron: allowed is OK, denied is REJECTED, a link is a HANDOFF; none of them has bytes.
  activity.record({ path: 'electron-app', source: { kind: 'app' }, destination: npm, decision: decision() });
  activity.record({ path: 'electron-tabs', source: tree('C:/repo-a'), destination: npm, decision: decision({ action: 'prompt', reason: 'not-allowed', mode: 'strict' }) });
  activity.record({ path: 'external-links', source: { kind: 'unknown' }, destination: { protocol: 'mailto', host: null, port: null }, decision: decision(), handoff: 'app' });
  // The core: its own outcome, with bytes; through the user's proxy it is a HANDOFF unless refused or failed.
  const outcome = { result: 'closed', reason: 'upstream_reset', up: 10, down: 20, ms: 30, token: 'valid' };
  activity.record({ path: 'core-local', source: tree('C:/repo-a'), destination: npm, decision: decision({ reason: 'monitor', matched: { action: 'deny', reason: 'rule-deny', rule: 'no-npm' } }), outcome });
  activity.record({ path: 'core-local', source: tree('C:/repo-a'), destination: npm, decision: decision({ via: 'upstream-proxy', unresolved: true }), outcome });
  activity.record({ path: 'core-local', source: tree('C:/repo-a'), destination: npm, decision: decision({ via: 'upstream-proxy' }), outcome: { ...outcome, result: 'error', reason: 'connect_timeout' } });
  const { records, open, core } = feed.snapshot();
  assert.deepEqual(records.map((row) => [row.id, row.outcome, row.bytesUp, row.bytesDown, row.duration, row.result]), [
    [1, 'ok', null, null, null, null],
    [2, 'rejected', null, null, null, null],
    [3, 'handoff', null, null, null, null],
    [4, 'closed', 10, 20, 30, 'upstream_reset'],
    [5, 'handoff', 10, 20, 30, 'upstream_reset'],
    [6, 'error', 10, 20, 30, 'connect_timeout'],
  ]);
  assert.equal(records[1].prompt, 'unavailable');
  assert.deepEqual(records[3].matched, { action: 'deny', reason: 'rule-deny', rule: 'no-npm' });
  // Shared and unknown sources keep their kind; no agent or process is guessed.
  assert.deepEqual(records[0].source, { kind: 'app', repository: null, worktree: null, environment: 'windows', agent: null, process: null });
  assert.deepEqual(records[2].source.kind, 'unknown');
  assert.deepEqual(records[3].source, { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a', environment: 'windows', agent: null, process: null });
  assert.deepEqual([open, core], [[], { state: 'active' }]);
});

test('a connection that ends leaves the open list and joins the rows in one batch', () => {
  const { activity, connections, feed, sent, flush } = setup();
  connections.opened(1, 1, tree('C:/repo-a'), false);
  connections.destination(1, 1, npm, 'connect');
  flush();
  assert.deepEqual(sent.map(([, data]) => [data.records.length, data.open.length]), [[0, 1]]);
  assert.equal(sent[0][1].open[0].source.environment, 'windows');
  connections.ended(1, 1);
  activity.record({ path: 'core-local', source: tree('C:/repo-a'), destination: npm, decision: decision(),
    outcome: { result: 'ok', reason: null, up: 1, down: 2, ms: 3, token: 'valid' } });
  flush();
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[1][1].records.map((/** @type {any} */ row) => row.id), sent[1][1].open], [[1], []]);
  // Nothing else changed: the next batch leaves the open list out.
  activity.record({ path: 'electron-app', source: { kind: 'app' }, destination: npm, decision: decision() });
  flush();
  assert.equal('open' in sent[2][1], false);
  assert.deepEqual(feed.snapshot().records.map((row) => row.id), [1, 2]);
});

test('the environment is the worktree\'s: WSL, SSH or this machine', () => {
  assert.equal(environmentOf(tree('\\\\wsl.localhost\\Ubuntu\\home\\me\\repo'), 'win32'), 'wsl:Ubuntu');
  assert.equal(environmentOf(tree('ssh://dev-box/home/me/repo'), 'win32'), 'ssh:dev-box');
  assert.equal(environmentOf(tree('ssh:bad'), 'win32'), 'ssh:?');
  assert.equal(environmentOf(tree('C:/repo'), 'win32'), 'windows');
  assert.equal(environmentOf({ kind: 'app' }, 'darwin'), 'macos');
  assert.equal(environmentOf({ kind: 'unknown' }, 'linux'), 'linux');
});

test('a change of the recording state alone reaches the page', () => {
  const state = { value: 'active' };
  const { feed, sent, flush } = setup(state);
  assert.equal(feed.snapshot().core.state, 'active');
  // Nothing changed: nothing to send.
  feed.refresh();
  flush();
  assert.deepEqual(sent, []);
  // The core exits with no connection open, then comes back.
  state.value = 'interrupted';
  feed.refresh();
  flush();
  assert.deepEqual(sent.map(([, data]) => [data.core.state, data.records.length, 'open' in data]), [['interrupted', 0, false]]);
  feed.refresh();
  flush();
  assert.equal(sent.length, 1);
  state.value = 'active';
  feed.refresh();
  flush();
  assert.equal(sent.at(-1)[1].core.state, 'active');
});
