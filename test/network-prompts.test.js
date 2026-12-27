'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MAX_CARDS, createPrompts } = require('../src/network/prompts');

function setup() {
  const clock = { now: 1000 };
  /** @type {Map<number, () => void>} */
  const timers = new Map();
  let next = 0;
  /** @type {any[]} */
  const added = [];
  /** @type {any[][]} */
  const changes = [];
  const prompts = createPrompts({
    now: () => clock.now,
    schedule: (fn) => { timers.set(++next, fn); return next; },
    cancel: (id) => { timers.delete(id); },
    id: () => `card-${next + 1}-${added.length}`,
    added: (view) => added.push(view),
  });
  prompts.subscribe((list) => changes.push(list));
  // Runs the timers that are due: each was set for the question's time.
  const expire = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  return { prompts, clock, timers, added, changes, expire };
}

/** @param {{ tabId?: number, launch?: string, host?: string, timeoutMs?: number, signal?: AbortSignal }} [options] */
function question({ tabId = 1, launch = 'L1', host = 'pypi.org', timeoutMs = 60000, signal = new AbortController().signal } = {}) {
  return {
    tabId, timeoutMs, signal,
    source: { kind: /** @type {'workload'} */ ('workload'), repository: 'C:/repos/api', worktree: 'C:/repos/api-fix', launch },
    destination: { protocol: 'https', host, port: 443 },
  };
}
const context = { environment: 'windows', mode: 'strict', scope: 'worktree' };

test('questions from one launch to one destination share a card; an answer lets each of them through', async () => {
  const { prompts, added, changes } = setup();
  const first = prompts.ask(question(), context);
  const second = prompts.ask(question(), context);
  const other = prompts.ask(question({ host: 'files.pythonhosted.org' }), context);
  const list = prompts.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].attempts, 2);
  assert.deepEqual(list[0].source, { kind: 'workload', repository: 'C:/repos/api', worktree: 'C:/repos/api-fix', environment: 'windows' });
  assert.equal(list[0].mode, 'strict');
  assert.equal(list[0].scope, 'worktree');
  assert.equal(list[0].expiresAt, 61000);
  // The page never sees the launch the card is bound to.
  assert.ok(!JSON.stringify(list).includes('L1'));
  // The notification is for a new card, not for each question.
  assert.equal(added.length, 2);
  assert.equal(prompts.answer(list[0].id, 'allowOnce'), 2);
  assert.deepEqual(await Promise.all([first, second]), ['allowOnce', 'allowOnce']);
  assert.equal(prompts.get(list[0].id), null);
  assert.equal(prompts.list().length, 1);
  assert.equal(prompts.answer(list[1].id, 'deny'), 1);
  assert.equal(await other, 'deny');
  assert.equal(changes.at(-1).length, 0);
});

test('another launch of the tab gets its own card', () => {
  const { prompts } = setup();
  prompts.ask(question(), context);
  prompts.ask(question({ launch: 'L2' }), context);
  assert.equal(prompts.list().length, 2);
});

test('only an answer in time allows: expiry, withdrawal and a late answer deny', async () => {
  const { prompts, clock, expire } = setup();
  // Expired by its own timer.
  const expired = prompts.ask(question(), context);
  expire();
  assert.equal(await expired, 'deny');
  assert.equal(prompts.list().length, 0);
  // Withdrawn by the core (its launch ended, or the core's own timeout).
  const controller = new AbortController();
  const withdrawn = prompts.ask(question({ signal: controller.signal }), context);
  controller.abort();
  assert.equal(await withdrawn, 'deny');
  assert.equal(prompts.list().length, 0);
  // An answer after the time is up, before the timer ran, still grants nothing.
  const late = prompts.ask(question({ timeoutMs: 5000 }), context);
  const id = prompts.list()[0].id;
  clock.now += 5000;
  assert.equal(prompts.answer(id, 'allowOnce'), 0);
  assert.equal(await late, 'deny');
  // Already over, or with no time at all: denied at once, with no card.
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await prompts.ask(question({ signal: aborted.signal }), context), 'deny');
  assert.equal(await prompts.ask(question({ timeoutMs: 0 }), context), 'deny');
  assert.equal(prompts.list().length, 0);
});

test('anything but a known card and one of the two answers is ignored', async () => {
  const { prompts } = setup();
  prompts.ask(question(), context);
  const id = prompts.list()[0].id;
  assert.equal(prompts.answer('nope', 'allowOnce'), 0);
  assert.equal(prompts.answer(id, 'allow'), 0);
  assert.equal(prompts.answer(id, undefined), 0);
  assert.equal(prompts.answer(42, 'allowOnce'), 0);
  assert.equal(prompts.get(42), null);
  assert.equal(prompts.list().length, 1);
});

test('a waiter that runs out leaves the card to the others, with the next expiry', async () => {
  const { prompts, clock, timers } = setup();
  const short = prompts.ask(question({ timeoutMs: 10000 }), context);
  clock.now += 2000;
  const long = prompts.ask(question({ timeoutMs: 60000 }), context);
  assert.equal(prompts.list()[0].expiresAt, 11000);
  // The first timer is the short question's.
  const [firstId, fn] = [...timers][0];
  timers.delete(firstId);
  fn();
  assert.equal(await short, 'deny');
  assert.equal(prompts.list()[0].attempts, 1);
  assert.equal(prompts.list()[0].expiresAt, 63000);
  prompts.answer(prompts.list()[0].id, 'allowOnce');
  assert.equal(await long, 'allowOnce');
});

test('at most as many cards as the core can hold; one more is denied', async () => {
  const { prompts } = setup();
  for (let i = 0; i < MAX_CARDS; i++) prompts.ask(question({ host: `h${i}.example` }), context);
  assert.equal(await prompts.ask(question({ host: 'one-more.example' }), context), 'deny');
  assert.equal(prompts.list().length, MAX_CARDS);
});
