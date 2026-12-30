const assert = require('node:assert/strict');
const test = require('node:test');
const { groupStopMessage, nextActive, openAmong } = require('../src/tabs/tab-close');

test('openAmong keeps the open tabs, in the order they opened, once each', () => {
  assert.deepEqual(openAmong(['a', 'b', 'c', 'd'], ['d', 'b', 'x', 'b']), ['b', 'd']);
  assert.deepEqual(openAmong(['a'], []), []);
  assert.deepEqual(openAmong([], ['a']), []);
});

test('nextActive leaves the tab in front where it stays open', () => {
  assert.equal(nextActive(['a', 'b', 'c'], 'a', ['b', 'c']), 'a');
  assert.equal(nextActive(['a', 'b'], null, ['a']), null);
});

test('nextActive goes on to the first tab after the one in front that stays open', () => {
  // b and c are the repository's, d is not: c is never brought to the front on the way.
  assert.equal(nextActive(['a', 'b', 'c', 'd', 'e'], 'b', ['b', 'c']), 'd');
  assert.equal(nextActive(['a', 'b', 'c', 'd'], 'b', ['a', 'b', 'c']), 'd');
});

test('nextActive goes back to the last tab before it when none after it stays open', () => {
  assert.equal(nextActive(['a', 'b', 'c', 'd'], 'c', ['c', 'd']), 'b');
  assert.equal(nextActive(['a', 'b', 'c', 'd'], 'c', ['b', 'c', 'd']), 'a');
});

test('nextActive leaves no tab in front when all of them close', () => {
  assert.equal(nextActive(['a', 'b'], 'a', ['a', 'b']), null);
  assert.equal(nextActive(['a'], 'a', ['a']), null);
});

test('nextActive picks for one tab what the × of the tab in front always picked', () => {
  const order = ['a', 'b', 'c', 'd'];
  for (const [index, id] of order.entries()) {
    const rest = order.filter((other) => other !== id);
    assert.equal(nextActive(order, id, [id]), rest[Math.min(index, rest.length - 1)]);
  }
});

test('a group close that ended early says which tab failed, which closed and which were left', () => {
  const tabs = (...names) => names.map((name) => ({ name }));
  const [failed] = tabs('c');
  const partial = groupStopMessage({ failed, error: new Error('offline'), closed: tabs('a', 'b'), restarted: tabs('r'), untouched: tabs('d', 'e') });
  assert.equal(partial.message, 'Could not confirm that the SSH editor of c stopped.');
  assert.deepEqual(partial.detail.split('\n'), ['offline', '', 'Closed: a, b', 'Restarted after the stop and still open: r',
    'Not attempted and still open: d, e', '', 'To try again, close the remaining tabs.']);
  const first = groupStopMessage({ failed, error: null, closed: [], restarted: [], untouched: [] });
  assert.deepEqual(first.detail.split('\n').slice(0, 4), ['Its tab restarted or was opened again during the stop.', '', 'No tab was closed.', '']);
});
