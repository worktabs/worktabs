const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createActivity } = require('../src/network/activity');
const { createElectronOutbound } = require('../src/network/electron-outbound');
const { Approvals, parsePolicy } = require('../src/network/policy');
const { createPrompts } = require('../src/network/prompts');

const TAB = { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a', launch: 'tab-1:7' };
const STRICT = parsePolicy(JSON.stringify({ version: 1, mode: 'strict' })).policy;

// A session whose webRequest listeners the test calls itself, as Chromium would.
function fakeSession() {
  const session = new EventEmitter();
  const listeners = {};
  session.webRequest = Object.fromEntries(['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived', 'onCompleted', 'onErrorOccurred']
    .map(name => [name, (_filter, listener) => { listeners[name] = listener; }]));
  let id = 0;
  const request = (url) => {
    const details = { id: ++id, url, webContentsId: 7, resourceType: 'xhr' };
    return { details, answer: new Promise(resolve => listeners.onBeforeRequest(details, resolve)) };
  };
  return { session, listeners, request };
}

// Public addresses unless a test says otherwise: no test looks a name up for real.
function setup({ policy = STRICT, source = TAB, resolve = async () => ['93.184.216.34'] } = {}) {
  let clock = 1000;
  const state = { policy };
  const activity = createActivity({ now: () => clock });
  const prompts = createPrompts({ schedule: () => 0, cancel: () => {}, now: () => clock });
  const approvals = new Approvals();
  const outbound = createElectronOutbound({
    rules: () => ({ policy: state.policy }), activity, sourceOf: () => source, localServices: () => [], hostAddresses: () => [],
    prompts, approvals, now: () => clock, resolve,
  });
  const fake = fakeSession();
  outbound.attach(fake.session, 'tabs');
  const events = [];
  activity.subscribe(event => events.push(event));
  const ends = [];
  activity.onEnd((seq, end) => ends.push([seq, end]));
  return { ...fake, outbound, prompts, approvals, events, ends, state, tick: (ms) => { clock += ms; } };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('in Strict a tab’s request to a new destination waits for the user, and allow once lets that request alone through', async () => {
  const { request, prompts, events, approvals } = setup();
  const first = request('https://api.example.com/v1?token=secret');
  const second = request('https://api.example.com/other');
  await flush();
  // Both attempts wait on one prompt; nothing is recorded until it ends.
  assert.equal(prompts.list().length, 1);
  assert.equal(prompts.list()[0].attempts, 2);
  assert.equal(events.length, 0);
  prompts.respond(prompts.list()[0].id, 'allow-once');
  assert.deepEqual(await first.answer, {});
  // One click allows one request: the other is still held, until it gets its own answer.
  assert.equal(prompts.list()[0].attempts, 1);
  prompts.respond(prompts.list()[0].id, 'allow-once');
  assert.deepEqual(await second.answer, {});
  assert.deepEqual(events.map(event => [event.action, event.reason, event.prompt]), [['allow', 'approval', 'allowed'], ['allow', 'approval', 'allowed']]);
  // Each waiter's approval was used for it, and none is left for a later request.
  assert.equal(approvals.grants.size, 0);
  const later = request('https://api.example.com/v1');
  await flush();
  assert.equal(prompts.list().length, 1);
  prompts.respond(prompts.list()[0].id, 'deny');
  assert.deepEqual(await later.answer, { cancel: true });
  assert.deepEqual([events.at(-1).action, events.at(-1).prompt], ['deny', 'denied']);
});

test('an expired, dismissed or ended prompt denies, and a saved rule decides the request again', async () => {
  const { request, prompts, events, state } = setup();
  const held = request('https://cdn.example.com/a');
  await flush();
  prompts.dismiss(prompts.list()[0].id);
  assert.deepEqual(await held.answer, { cancel: true });
  assert.equal(events.at(-1).prompt, 'dismissed');
  const ended = request('https://cdn.example.com/b');
  await flush();
  prompts.endLaunch(TAB.launch);
  assert.deepEqual(await ended.answer, { cancel: true });
  assert.equal(events.at(-1).prompt, 'ended');
  // The rule is saved while the request waits; the answer from the view is allow-rule.
  const ruled = request('https://cdn.example.com/c');
  await flush();
  state.policy = parsePolicy(JSON.stringify({ version: 1, mode: 'strict', rules: [{ id: 'cdn', action: 'allow', host: 'cdn.example.com' }] })).policy;
  prompts.respond(prompts.list()[0].id, 'allow-rule');
  assert.deepEqual(await ruled.answer, {});
  assert.deepEqual([events.at(-1).reason, events.at(-1).rule, events.at(-1).prompt], ['rule-allow', 'cdn', 'allowed']);
  // allow-rule without the rule in place allows nothing.
  state.policy = STRICT;
  const unruled = request('https://cdn.example.com/d');
  await flush();
  prompts.respond(prompts.list()[0].id, 'allow-rule');
  assert.deepEqual(await unruled.answer, { cancel: true });
});

test('a request allowed once that becomes a download is not cancelled; the next download of it asks again', async () => {
  const { session, request, prompts, approvals, state, tick } = setup();
  const download = (url) => {
    const item = { cancelled: false, getURLChain: () => [url], cancel() { this.cancelled = true; } };
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    session.emit('will-download', event, item, { id: 7 });
    return [event.prevented, item.cancelled];
  };
  const held = request('https://files.example.com/report.zip');
  await flush();
  prompts.respond(prompts.list()[0].id, 'allow-once');
  assert.deepEqual(await held.answer, {});
  assert.deepEqual(download('https://files.example.com/report.zip'), [false, false]);
  assert.equal(approvals.grants.size, 0);
  // Used up: the same download again is decided as any other.
  assert.deepEqual(download('https://files.example.com/report.zip'), [true, true]);
  // Another address, a later check or a deny saved since then is not covered.
  const again = request('https://files.example.com/report.zip');
  await flush();
  prompts.respond(prompts.list()[0].id, 'allow-once');
  await again.answer;
  assert.deepEqual(download('https://files.example.com/other.zip'), [true, true]);
  tick(11 * 1000);
  assert.deepEqual(download('https://files.example.com/report.zip'), [true, true]);
  const last = request('https://files.example.com/report.zip');
  await flush();
  prompts.respond(prompts.list()[0].id, 'allow-once');
  await last.answer;
  state.policy = parsePolicy(JSON.stringify({ version: 1, mode: 'strict', rules: [{ id: 'no-files', action: 'deny', host: 'files.example.com' }] })).policy;
  assert.deepEqual(download('https://files.example.com/report.zip'), [true, true]);
});

test('allow once looks the name up first: an internal or unknown address is denied, and the approval is gone', async () => {
  const answers = { 'intranet.example.com': ['10.0.0.5'], 'evil.localhost': ['127.0.0.1'], 'mixed.example.com': ['93.184.216.34', '192.168.1.9'] };
  const { request, prompts, events, approvals } = setup({ resolve: async (host) => {
    if (!(host in answers)) throw new Error('ENOTFOUND');
    return answers[host];
  } });
  for (const url of ['https://intranet.example.com/', 'http://evil.localhost:8080/', 'https://mixed.example.com/', 'https://nowhere.example.com/']) {
    const held = request(url);
    await flush();
    prompts.respond(prompts.list()[0].id, 'allow-once');
    assert.deepEqual(await held.answer, { cancel: true }, url);
  }
  // The user allowed each; the reason says why it was still denied, not "you denied it".
  assert.deepEqual(events.map(event => [event.action, event.reason, event.prompt]),
    [['deny', 'internal-address', 'allowed'], ['deny', 'internal-address', 'allowed'], ['deny', 'internal-address', 'allowed'], ['deny', 'not-allowed', 'allowed']]);
  const { recordInput } = require('../src/network/security-service');
  assert.equal(recordInput(events[0], { environment: 'app' }).reason, 'internal-address');
  assert.equal(approvals.grants.size, 0);
});

test('a request with no launch to bind an answer to is denied at once, as before', async () => {
  const { request, prompts, events } = setup({ source: [{ kind: 'unknown' }, TAB] });
  const held = request('https://api.example.com/');
  assert.deepEqual(await held.answer, { cancel: true });
  assert.equal(prompts.list().length, 0);
  assert.equal(events.at(-1).prompt, null);
});

test('how an allowed request ended reaches the activity with its duration', async () => {
  const policy = parsePolicy(JSON.stringify({ version: 1, mode: 'standard' })).policy;
  const { request, listeners, events, ends, tick } = setup({ policy });
  const done = request('https://a.example.com/');
  const aborted = request('https://b.example.com/');
  const failed = request('https://c.example.com/');
  await Promise.all([done.answer, aborted.answer, failed.answer]);
  tick(250);
  listeners.onCompleted(done.details);
  listeners.onErrorOccurred({ ...aborted.details, error: 'net::ERR_ABORTED' });
  listeners.onErrorOccurred({ ...failed.details, error: 'net::ERR_NAME_NOT_RESOLVED' });
  // An end heard twice, or of a request never recorded, is ignored.
  listeners.onCompleted(done.details);
  listeners.onCompleted({ id: 99, url: 'https://x.example.com/' });
  assert.deepEqual(ends, [[events[0].seq, { outcome: 'ok', duration: 250 }], [events[1].seq, { outcome: 'closed', duration: 250 }], [events[2].seq, { outcome: 'error', duration: 250 }]]);
});

test('a redirect ends the hop before it, so each hop is finished once', async () => {
  const policy = parsePolicy(JSON.stringify({ version: 1, mode: 'standard' })).policy;
  const { listeners, events, ends, tick } = setup({ policy });
  const hop = (url) => new Promise(resolve => listeners.onBeforeRequest({ id: 5, url, webContentsId: 7, resourceType: 'mainFrame' }, resolve));
  await hop('https://a.example.com/start');
  tick(100);
  await hop('https://b.example.com/landing');
  tick(50);
  listeners.onCompleted({ id: 5, url: 'https://b.example.com/landing' });
  assert.deepEqual(ends, [[events[0].seq, { outcome: 'ok', duration: 100 }], [events[1].seq, { outcome: 'ok', duration: 50 }]]);
});
