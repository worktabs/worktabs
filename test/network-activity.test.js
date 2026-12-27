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
    outcome: null, first: false,
  });
  assert.ok(!JSON.stringify(activity.recent()).includes('SECRET'));
  assert.ok(!JSON.stringify(activity.recent()).includes('secret-launch'));
});

test('an event says whether it is the first to its host, and is recorded though that cannot be told', () => {
  const input = /** @type {any} */ ({ path: 'core-local', source: { kind: 'workload', worktree: 'w' }, destination, decision: decision() });
  assert.equal(createActivity({ first: (event) => event.host === 'example.com' }).record(input).first, true);
  const activity = createActivity({ first: () => { throw new Error('no'); } });
  assert.equal(activity.record(input).first, false);
  assert.equal(activity.recent().length, 1);
});

test('a connection without its scope\'s token is recorded, but is not the first to a host', () => {
  const asked = /** @type {string[]} */ ([]);
  const activity = createActivity({ first: (event) => Boolean(asked.push(String(event.host))) });
  const record = (/** @type {string} */ host, /** @type {any} */ outcome) => activity.record(/** @type {any} */ ({
    path: 'core-local', source: { kind: 'workload', worktree: 'w' }, destination: { ...destination, host }, decision: decision({ action: 'allow' }), outcome,
  })).first;
  const end = { up: 0, down: 0, ms: 1, challenged: true };
  assert.equal(record('missing.example', { ...end, result: 'closed', reason: 'auth_challenge', token: 'missing' }), false);
  assert.equal(record('wrong.example', { ...end, result: 'rejected', reason: 'token_invalid', token: 'wrong' }), false);
  // Whatever ended it: the reason alone does not say that the token never came.
  assert.equal(record('slow.example', { ...end, result: 'error', reason: 'header_timeout', token: 'missing' }), false);
  assert.equal(record('tab.example', { ...end, result: 'error', reason: 'connect_timeout', token: 'valid' }), true);
  assert.deepEqual(asked, ['tab.example']);
  assert.equal(activity.recent().length, 4);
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

test('a connection outcome keeps checked codes and counts only', () => {
  const activity = createActivity();
  const record = (/** @type {any} */ outcome) => activity.record({ path: 'core-local', source: { kind: 'app' }, destination,
    decision: /** @type {any} */ (decision({ action: 'allow' })), outcome }).outcome;
  assert.deepEqual(record({ result: 'ok', reason: null, up: 10, down: 20, ms: 5, token: 'valid', challenged: true, host: 'SECRET' }),
    { result: 'ok', reason: null, up: 10, down: 20, ms: 5, token: 'valid', challenged: true });
  assert.deepEqual(record({ result: 'rejected', reason: 'token missing: SECRET', up: -1, down: 1.5, ms: 'x', token: 'other' }),
    { result: 'rejected', reason: null, up: 0, down: 0, ms: 0, token: 'missing', challenged: false });
  assert.equal(record({ result: 'whatever' }), null);
  assert.equal(record(undefined), null);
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
