'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createListeners } = require('../src/network/listeners');

test('listeners run at once and in order with what was sent, once each, also when one of them fails', () => {
  /** @type {import('../src/network/listeners').Listeners<[string, number]>} */
  const { subscribe, emit } = createListeners();
  /** @type {unknown[]} */
  const calls = [];
  const second = (/** @type {unknown[]} */ ...args) => { calls.push(['second', ...args]); };
  subscribe((...args) => {
    calls.push(['first', ...args]);
    throw new Error('fails');
  });
  subscribe(second);
  subscribe(second);
  emit('a', 1);
  assert.deepEqual(calls, [['first', 'a', 1], ['second', 'a', 1]]);
});

test('an unsubscribed listener is not called, also when it leaves during a call', () => {
  /** @type {import('../src/network/listeners').Listeners<[]>} */
  const { subscribe, emit } = createListeners();
  /** @type {string[]} */
  const calls = [];
  const stopFirst = subscribe(() => {
    calls.push('first');
    stopFirst();
    stopLast();
  });
  subscribe(() => { calls.push('middle'); });
  const stopLast = subscribe(() => { calls.push('last'); });
  emit();
  assert.deepEqual(calls, ['first', 'middle']);
  // Unsubscribing again changes nothing for the others.
  stopFirst();
  emit();
  assert.deepEqual(calls, ['first', 'middle', 'middle']);
});

test('two sources do not share listeners', () => {
  /** @type {import('../src/network/listeners').Listeners<[]>} */
  const one = createListeners();
  /** @type {import('../src/network/listeners').Listeners<[]>} */
  const other = createListeners();
  let calls = 0;
  one.subscribe(() => { calls++; });
  other.emit();
  assert.equal(calls, 0);
});
