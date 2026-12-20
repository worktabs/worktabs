const assert = require('node:assert/strict');
const test = require('node:test');
const { MAX_OPEN, MAX_WAITERS, createPrompts } = require('../src/network/prompts');

function setup() {
  let clock = 1000;
  let n = 0;
  const timers = new Map();
  const prompts = createPrompts({
    timeout: 5000, now: () => clock, id: () => `p${++n}`,
    schedule: (fn, ms) => { const id = Symbol('timer'); timers.set(id, { fn, at: clock + ms }); return id; },
    cancel: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    clock += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); timer.fn(); }
  };
  return { prompts, advance };
}

const source = { kind: 'workload', repository: 'C:/repos/app', worktree: 'C:/repos/app-a', launch: 'tab-1:7' };
const destination = { protocol: 'https', host: 'pypi.org', port: 443 };

test('repeated attempts wait on one prompt; allow once lets one through, and a rule or a denial settles the rest', async () => {
  const { prompts, advance } = setup();
  const seen = [];
  prompts.subscribe((list) => seen.push(list.map((item) => item.attempts)));
  const first = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  const second = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  const third = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  const [view] = prompts.list();
  assert.equal(view.attempts, 3);
  assert.equal('launch' in view, false);
  advance(3000);
  assert.equal(prompts.respond(view.id, 'allow-once'), true);
  assert.deepEqual(await first, { answer: 'allow-once', by: 'user' });
  // The others still wait, on the same prompt with a fresh timer.
  const [rest] = prompts.list();
  assert.deepEqual([rest.id, rest.attempts, rest.expiresAt - rest.since], [view.id, 2, view.expiresAt - view.since]);
  assert.ok(rest.expiresAt > view.expiresAt);
  assert.equal(prompts.respond(view.id, 'allow-rule'), true);
  assert.deepEqual(await second, { answer: 'allow-rule', by: 'user' });
  assert.deepEqual(await third, { answer: 'allow-rule', by: 'user' });
  assert.deepEqual(seen.at(-1), []);
});

test('another worktree, launch, port or path gets its own prompt', () => {
  const { prompts } = setup();
  prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  prompts.ask({ path: 'electron-tabs', source: { ...source, worktree: 'C:/repos/app-b' }, destination, reason: 'not-allowed' });
  prompts.ask({ path: 'electron-tabs', source: { ...source, launch: 'tab-1:8' }, destination, reason: 'not-allowed' });
  prompts.ask({ path: 'electron-tabs', source, destination: { ...destination, port: 8443 }, reason: 'not-allowed' });
  prompts.ask({ path: 'electron-app', source, destination, reason: 'not-allowed' });
  assert.equal(prompts.list().length, 5);
});

test('an expired, dismissed or ended prompt denies, and a late answer grants nothing', async () => {
  const { prompts, advance } = setup();
  const expired = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  const { id } = prompts.list()[0];
  advance(5000);
  assert.deepEqual(await expired, { answer: 'deny', by: 'expired' });
  assert.equal(prompts.respond(id, 'allow-once'), false);

  const dismissed = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  assert.equal(prompts.dismiss(prompts.list()[0].id), true);
  assert.deepEqual(await dismissed, { answer: 'deny', by: 'dismissed' });

  const closed = prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  const other = prompts.ask({ path: 'electron-tabs', source: { ...source, launch: 'tab-2:9' }, destination, reason: 'not-allowed' });
  prompts.endLaunch('tab-1:7');
  assert.deepEqual(await closed, { answer: 'deny', by: 'ended' });
  assert.equal(prompts.list().length, 1);
  prompts.respond(prompts.list()[0].id, 'deny');
  assert.deepEqual(await other, { answer: 'deny', by: 'user' });
});

test('only a known prompt id and answer are accepted', () => {
  const { prompts } = setup();
  prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  const { id } = prompts.list()[0];
  assert.equal(prompts.respond('p999', 'allow-once'), false);
  assert.equal(prompts.respond(id, 'allow-forever'), false);
  assert.equal(prompts.respond({ toString: () => id }, 'allow-once'), false);
  assert.equal(prompts.list().length, 1);
});

test('too many open prompts deny at once instead of holding more requests', async () => {
  const { prompts } = setup();
  for (let i = 0; i < MAX_OPEN; i++) prompts.ask({ path: 'electron-tabs', source, destination: { ...destination, port: 1000 + i }, reason: 'not-allowed' });
  assert.deepEqual(await prompts.ask({ path: 'electron-tabs', source, destination: { ...destination, port: 9 }, reason: 'not-allowed' }), { answer: 'deny', by: 'dismissed' });
});

test('one prompt holds a bounded number of requests; more are denied at once', async () => {
  const { prompts } = setup();
  for (let i = 0; i < MAX_WAITERS; i++) prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' });
  assert.deepEqual(await prompts.ask({ path: 'electron-tabs', source, destination, reason: 'not-allowed' }), { answer: 'deny', by: 'dismissed' });
  assert.equal(prompts.list()[0].attempts, MAX_WAITERS);
});
