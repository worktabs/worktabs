const assert = require('node:assert/strict');
const test = require('node:test');
const { createActivity } = require('../src/network/activity');

const decision = (fields = {}) => ({
  action: 'deny', reason: 'rule-deny', mode: 'standard', rule: 'r1', scope: 'app', addresses: ['192.0.2.1'],
  unresolved: false, approval: null, via: null, ...fields,
});
const destination = { protocol: 'https', host: 'example.com', port: 443 };

test('an event keeps where the connection went and what was decided, and nothing it sent', () => {
  let clock = 1000;
  const activity = createActivity({ now: () => clock++ });
  const event = activity.record(/** @type {any} */ ({
    path: 'electron-tabs',
    source: { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a', launch: 'secret-launch' },
    destination: { ...destination, path: '/token?key=SECRET', headers: { Authorization: 'SECRET' } },
    decision: decision({ matched: { action: 'deny', reason: 'rule-deny', rule: 'r1' } }),
    kind: 'xhr', url: 'https://example.com/token?key=SECRET',
  }));
  assert.deepEqual(event, {
    seq: 1, time: 1000, path: 'electron-tabs', source: { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a' },
    protocol: 'https', host: 'example.com', port: 443, action: 'deny', reason: 'rule-deny', rule: 'r1', mode: 'standard', scope: 'app',
    matched: { action: 'deny', reason: 'rule-deny', rule: 'r1' }, via: null, unresolved: false, prompt: null, handoff: null, kind: 'xhr',
  });
  assert.ok(!JSON.stringify(activity.recent()).includes('SECRET'));
  assert.ok(!JSON.stringify(activity.recent()).includes('secret-launch'));
});

test('a decision that would ask is recorded as denied, with no place to ask', () => {
  const activity = createActivity();
  const event = activity.record({ path: 'electron-tabs', source: { kind: 'workload', worktree: 'w', launch: 'l' }, destination,
    decision: /** @type {any} */ (decision({ action: 'prompt', reason: 'not-allowed' })) });
  assert.equal(event.action, 'deny');
  assert.equal(event.prompt, 'unavailable');
  assert.equal(activity.record({ path: 'p', source: { kind: 'app' }, destination, decision: /** @type {any} */ (decision({ action: 'allow' })), handoff: 'browser', kind: 'not a kind!' }).kind, null);
  // A link to another app keeps its scheme alone, and only a scheme's name.
  const app = { protocol: 'mailto', host: null, port: null };
  assert.deepEqual(['protocol', 'host', 'port', 'handoff'].map(key => activity.record({ path: 'external-links', source: { kind: 'app' }, destination: app,
    decision: /** @type {any} */ (decision({ action: 'allow' })), handoff: 'app' })[key]), ['mailto', null, null, 'app']);
  assert.equal(activity.record({ path: 'p', source: { kind: 'app' }, destination: { ...app, protocol: 'mailto:a@b.c' }, decision: /** @type {any} */ (decision()) }).protocol, 'invalid');
  // An app or unknown source carries no scope of a tab.
  assert.deepEqual(activity.record({ path: 'p', source: /** @type {any} */ ({ kind: 'unknown', worktree: 'w' }), destination, decision: /** @type {any} */ (decision()) }).source, { kind: 'unknown' });
});

test('the history is bounded, oldest out first, and listeners are told of each event', () => {
  const activity = createActivity({ limit: 3 });
  const told = [];
  const unsubscribe = activity.subscribe(event => told.push(event.seq));
  activity.subscribe(() => { throw new Error('a broken listener'); });
  for (let i = 0; i < 5; i++) activity.record({ path: 'p', source: { kind: 'app' }, destination, decision: /** @type {any} */ (decision()) });
  assert.deepEqual(activity.recent().map(event => event.seq), [3, 4, 5]);
  assert.deepEqual(told, [1, 2, 3, 4, 5]);
  unsubscribe();
  activity.record({ path: 'p', source: { kind: 'app' }, destination, decision: /** @type {any} */ (decision()) });
  assert.equal(told.length, 5);
  activity.recent().length = 0;
  assert.equal(activity.recent().length, 3);
  activity.clear();
  assert.deepEqual(activity.recent(), []);
});

test('an asked decision records how its approval ended, and an end reaches its listeners', () => {
  const activity = createActivity({ now: () => 5 });
  const destination = { protocol: 'https', host: 'api.example.com', port: 443 };
  const source = { kind: 'workload', worktree: 'C:/w', launch: 't1:2' };
  const decision = { action: 'prompt', reason: 'not-allowed', rule: null, mode: 'strict', scope: 'app', matched: null, via: null, unresolved: false };
  const asks = [
    [{ answer: 'allow-once', by: 'user' }, 'allow', 'allowed'], [{ answer: 'deny', by: 'user' }, 'deny', 'denied'],
    [{ answer: 'deny', by: 'expired' }, 'deny', 'expired'], [{ answer: 'deny', by: 'ended' }, 'deny', 'ended'],
    // Allowed by the user, then refused (an internal address): not the user's denial.
    [{ answer: 'allow-once', by: 'user' }, 'deny', 'allowed'],
  ];
  for (const [asked, action, prompt] of asks) assert.equal(activity.record({ path: 'electron-tabs', source, destination, decision, action, asked }).prompt, prompt);
  assert.equal(activity.record({ path: 'electron-tabs', source, destination, decision }).prompt, 'unavailable');
  const ends = [];
  const stop = activity.onEnd((seq, end) => ends.push([seq, end]));
  activity.finish(2, { outcome: 'closed', duration: 40 });
  stop();
  activity.finish(3, { outcome: 'ok', duration: 1 });
  assert.deepEqual(ends, [[2, { outcome: 'closed', duration: 40 }]]);
});
