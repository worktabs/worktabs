const assert = require('node:assert/strict');
const test = require('node:test');
const { createSessionDates } = require('../src/sidebar/session-dates');

test('local prompt dates split at midnight, 7 and 30 days, then by year and month', () => {
  const dates = createSessionDates('en');
  const today = dates.day(new Date(2026, 0, 8, 0, 1));
  const at = (days) => new Date(2026, 0, 8 - days, 14, 32).getTime();
  const rows = [31, 7, 1, 0, 30, 8, 396, 2].map((id) => ({ id, lastPromptAt: at(id) }));
  rows.splice(2, 0, { id: 'restored', since: at(0) }, { id: 'no time', lastPromptAt: 0 });
  const groups = dates.groups(rows, today);
  assert.deepEqual(groups.map((group) => [group.label, group.expanded, group.rows.map((row) => row.id)]), [
    ['Today', true, [0]], ['Past 7 days', true, [1, 2, 7]], ['Past 30 days', false, [8, 30]],
    ['December 2025', false, [31]], ['December 2024', false, [396]], ['Date unknown', false, ['restored', 'no time']],
  ]);
  assert.deepEqual([0, 1, 7, 30, 31].map((age) => dates.stamp(at(age), today)),
    ['14:32', 'Yesterday', '7 days ago', '30 days ago', 'Dec 8']);
  assert.equal(dates.stamp(0, today), '—');
  assert.equal(dates.stamp(new Date(2026, 0, 7, 23, 59).getTime(), today), 'Yesterday');
  assert.equal(dates.groups([], today).length, 0);
});

test('each collapsed family contributes one status and a read result leaves its group open', () => {
  const dates = createSessionDates('en');
  const rows = [{ state: 'waiting', unread: true }, { state: 'working' }, { state: 'error', unread: true }];
  const group = () => dates.groups(rows, 0)[0];
  const { waiting, working, done, key } = group();
  assert.deepEqual([waiting, working, done], [1, 1, 1]);
  dates.toggle(key);
  rows[2].unread = false;
  assert.equal(group().done, 0);
  assert.equal(group().expanded, true);
});
