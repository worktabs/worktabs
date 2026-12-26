'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createActivity } = require('../src/network/activity');
const { createConnections } = require('../src/network/connections');
const { createSecurityFeed, environmentOf, feedRecord } = require('../src/network/security-feed');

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

test('records the history adds, and its clearing, reach the page in the next batch', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createHistory } = require('../src/network/history');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-feed-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const activity = createActivity({ now: () => 5000 });
  const history = createHistory({ dir, now: () => 5000, schedule: () => 0, cancel() {} });
  const where = (/** @type {any} */ source) => environmentOf(source, 'win32');
  activity.subscribe((event) => history.add(feedRecord(event, where)));
  /** @type {(() => void)[]} */
  const timers = [];
  /** @type {any[]} */
  const sent = [];
  createSecurityFeed({
    activity, connections: createConnections(), history, environmentOf: where, recording: () => ({ state: 'off' }),
    send: (type, data) => sent.push(data), schedule: (fn) => timers.push(fn),
  });
  const flush = () => { for (const fn of timers.splice(0)) fn(); };
  activity.record({ path: 'electron-app', source: { kind: 'app' }, destination: npm, decision: decision() });
  flush();
  assert.deepEqual(sent[0].history.map((/** @type {any} */ row) => [row.id, row.host, row.outcome]), [[1, 'registry.npmjs.org', 'ok']]);
  assert.equal(sent[0].records.length, 1);
  // A clearing, then a new record: the page drops what it had, then adds the new one.
  history.clear();
  activity.record({ path: 'electron-app', source: { kind: 'app' }, destination: npm, decision: decision() });
  flush();
  assert.equal(sent[1].historyCleared, true);
  assert.deepEqual(sent[1].history.map((/** @type {any} */ row) => row.id), [2]);
  // A clearing alone sends no records.
  history.clear();
  flush();
  assert.deepEqual([sent[2].historyCleared, 'history' in sent[2]], [true, false]);
});

test('the approval cards and the chips reach the page in the snapshot, then only when they change', () => {
  const activity = createActivity({ now: () => 5000 });
  const connections = createConnections({ now: () => 4000 });
  /** @type {(() => void)[]} */
  const timers = [];
  /** @type {any[]} */
  const sent = [];
  /** @type {(() => void)[]} */
  const listeners = [];
  const cards = { list: [{ id: 'a' }] };
  const chips = { value: { mode: null } };
  const hosts = { list: { total: 1, last: 4, items: [] } };
  /** @type {(() => void)[]} */
  const hostListeners = [];
  const feed = createSecurityFeed({
    activity, connections, recording: () => ({ state: 'active' }),
    prompts: { list: () => /** @type {any} */ (cards.list), subscribe: (listener) => listeners.push(listener) },
    newHosts: { list: () => hosts.list, subscribe: (listener) => hostListeners.push(listener) },
    status: () => chips.value,
    send: (type, data) => sent.push([type, data]), schedule: (fn) => timers.push(fn),
  });
  const flush = () => { for (const fn of timers.splice(0)) fn(); };
  const snapshot = feed.snapshot();
  assert.deepEqual([snapshot.prompts, snapshot.status, snapshot.newHosts], [[{ id: 'a' }], { mode: null }, hosts.list]);
  // Unchanged chips are not sent again.
  feed.refresh();
  assert.equal(timers.length, 0);
  cards.list = [];
  for (const listener of listeners) listener();
  flush();
  assert.deepEqual(sent.at(-1)[1].prompts, []);
  assert.equal('status' in sent.at(-1)[1], false);
  chips.value = { mode: 'strict' };
  feed.refresh();
  flush();
  assert.deepEqual(sent.at(-1)[1].status, { mode: 'strict' });
  assert.equal('prompts' in sent.at(-1)[1], false);
  assert.equal('newHosts' in sent.at(-1)[1], false);
  hosts.list = { total: 0, last: 4, items: [] };
  for (const listener of hostListeners) listener();
  flush();
  assert.deepEqual(sent.at(-1)[1].newHosts, hosts.list);
});
