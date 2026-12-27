const assert = require('node:assert/strict');
const test = require('node:test');
const timeModel = require('../src/harness-view/time-model');

const { summarize, median, HOUR } = timeModel;
const minute = 60 * 1000;

// [day, repository, flags, work, approval wait, prompt wait, approvals, prompts, approval s, prompt s]
const time = {
  repos: ['app', 'lib'],
  rows: [
    ['2026-12-20', 0, 3, 2 * HOUR, 10 * minute, 30 * minute, 2, 1, [60, 540], [1800]],
    ['2026-12-19', 1, 0, HOUR, 0, 60 * minute, 0, 2, [], [600, 3000]],
    ['2026-12-01', -1, 0, HOUR, 20 * minute, 0, 1, 0, [1200], []],
    ['2026-11-15', 0, 1, 4 * HOUR, 0, 0, 0, 0, [], []],
    ['2025-12-31', 0, 1, 9 * HOUR, 0, 0, 0, 0, [], []],
  ],
};

test('medians take the middle value, or the mean of the two in the middle', () => {
  assert.equal(median([]), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test('tiles, columns and repositories follow the period and the scope', () => {
  const daily = summarize(time, '2026-12-20');
  assert.equal(daily.columns.length, 30);
  assert.deepEqual(daily.columns.at(-1).values, [2, 10 / 60, 0.5]);
  assert.deepEqual(daily.series.map((item) => [item.id, item.slot]), [['work', 0], ['approval', 1], ['prompt', 3]]);
  assert.equal(daily.tiles.work, 4 * HOUR);
  assert.equal(daily.tiles.workPerDay, 4 * HOUR / 30);
  assert.equal(daily.tiles.waiting, 2 * HOUR);
  assert.equal(daily.tiles.waitingShare, 0.5);
  // The approval durations 60, 540 and 1200 s; the prompt ones 600, 1800 and 3000 s.
  assert.equal(daily.tiles.approvalMedian, 540);
  assert.equal(daily.tiles.approvalsPerDay, 3 / 30);
  assert.equal(daily.tiles.promptMedian, 1800);
  assert.deepEqual(daily.repos.map((item) => [item.name, item.waiting / minute, item.share]), [['lib', 60, 1], ['app', 40, 1 / 3], [null, 20, 1 / 3]]);
  assert.deepEqual(daily.ticks, [0, 1, 2, 3]);

  const monthly = summarize(time, '2026-12-20', { period: 'monthly' });
  assert.equal(monthly.columns.length, 12);
  assert.equal(monthly.columns.at(-2).work, 4 * HOUR);
  assert.equal(monthly.tiles.work, 8 * HOUR, 'the last 12 months, not December 2025');

  const worktree = summarize(time, '2026-12-20', { scope: 'worktree' });
  assert.equal(worktree.tiles.work, 2 * HOUR);
  assert.equal(summarize(time, '2026-12-20', { scope: 'repo', period: 'monthly' }).tiles.work, 6 * HOUR);
});

test('daily and monthly totals include both ends of a range across New Year', () => {
  const data = {
    repos: ['app'],
    rows: ['2024-01-31', '2024-02-01', '2024-12-02', '2024-12-03', '2024-12-31', '2025-01-01', '2025-01-02']
      .map((day) => [day, 0, 3, HOUR, 0, 0, 0, 0, [], []]),
  };

  const daily = summarize(data, '2025-01-01');
  assert.equal(daily.keys[0], '2024-12-03');
  assert.deepEqual(daily.keys.slice(-2), ['2024-12-31', '2025-01-01']);
  assert.equal(daily.tiles.workPerDay, 3 * HOUR / 30);

  const monthly = summarize(data, '2025-01-01', { period: 'monthly' });
  assert.equal(monthly.keys[0], '2024-02');
  assert.deepEqual(monthly.keys.slice(-2), ['2024-12', '2025-01']);
  assert.equal(monthly.columns.at(-2).work, 3 * HOUR);
  assert.equal(monthly.columns.at(-1).work, HOUR);
  assert.equal(monthly.tiles.workPerDay, 5 * HOUR / 336);
});

test('no time gives empty tiles without dividing by zero', () => {
  const view = summarize({ repos: [], rows: [] }, '2026-12-20');
  assert.equal(view.empty, true);
  assert.equal(view.tiles.waitingShare, null);
  assert.equal(view.tiles.approvalMedian, null);
  assert.deepEqual(view.repos, []);
  assert.deepEqual(view.ticks, [0]);
});
