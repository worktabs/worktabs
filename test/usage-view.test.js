const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { git, inZone, makeRepo, tempDir } = require('./support');
const { runGit } = require('../src/commands');
const { placeFolders, gitPlace, guessRepo, usageRows, timeRows, usageData, within, keyOf, repoName } = require('../src/usage/usage-view');
const { TokenUsage, dayOf } = require('../src/usage/token-usage');
const { ActivityLog } = require('../src/conversations/activity-log');
const usageModel = require('../src/harness-view/usage-model');
const timeModel = require('../src/harness-view/time-model');

const root = path.resolve('/work');
const repo = path.join(root, 'app');
const sibling = path.join(root, 'app-issue1');
const other = path.join(root, 'lib');

test('folders are placed by the known folders, what was found before, git and a removed worktree name', async () => {
  const known = [
    { folder: repo, repo },
    { folder: sibling, repo },
    { folder: path.join(repo, '.claude', 'worktrees', 'x'), repo },
    { folder: other, repo: other },
  ];
  const nested = path.join(repo, '.claude', 'worktrees', 'y');
  const removed = path.join(repo, '.claude', 'worktrees', 'z');
  const saved = {
    [keyOf(path.join(root, 'gone'))]: { repo: other, worktree: path.join(root, 'gone') },
    // An agent's worktree git placed before it was removed: not the main worktree that holds it.
    [keyOf(removed)]: { repo, worktree: removed },
  };
  const asked = [];
  const misses = new Set();
  const exists = (folder) => !folder.endsWith('missing') && folder !== removed;
  const place = async (folder) => {
    asked.push(folder);
    if (folder.startsWith(nested)) return { repo, worktree: nested };
    return folder.endsWith('elsewhere') ? { repo: path.join(root, 'outside'), worktree: folder } : null;
  };
  const folders = [
    path.join(repo, 'src'), path.join(repo, '.claude', 'worktrees', 'x', 'pkg'), sibling.toUpperCase(),
    path.join(root, 'gone'), path.join(root, 'elsewhere'), path.join(root, 'plain'),
    path.join(root, 'app-issue2-missing'), path.join(root, 'home', '.codex', 'worktrees', 'abcd', 'lib-missing'), '',
    path.join(nested, 'src'), removed,
  ];
  const { places, changed } = await placeFolders(folders, { known, saved, gitPlace: place, exists, misses });
  const shown = Object.fromEntries([...places].map(([folder, item]) => [folder, [item.repo, item.worktree]]));
  assert.deepEqual(shown, {
    [path.join(repo, 'src')]: [repo, repo],
    [path.join(repo, '.claude', 'worktrees', 'x', 'pkg')]: [repo, path.join(repo, '.claude', 'worktrees', 'x')],
    [sibling.toUpperCase()]: [repo, sibling],
    [path.join(root, 'gone')]: [other, path.join(root, 'gone')],
    [path.join(root, 'elsewhere')]: [path.join(root, 'outside'), path.join(root, 'elsewhere')],
    [path.join(root, 'plain')]: ['', path.join(root, 'plain')],
    [path.join(root, 'app-issue2-missing')]: [repo, path.join(root, 'app-issue2-missing')],
    [path.join(root, 'home', '.codex', 'worktrees', 'abcd', 'lib-missing')]: ['', path.join(root, 'home', '.codex', 'worktrees', 'abcd', 'lib-missing')],
    '': ['', ''],
    // A worktree Worktabs has not read yet, inside a known one: git places it, not the known folder.
    [path.join(nested, 'src')]: [repo, nested],
    [removed]: [repo, removed],
  });
  assert.equal(changed, true);
  // Git is asked for existing folders that are not known exactly, and not for the removed worktree.
  assert.deepEqual(asked, [
    path.join(repo, 'src'), path.join(repo, '.claude', 'worktrees', 'x', 'pkg'),
    path.join(root, 'elsewhere'), path.join(root, 'plain'), path.join(nested, 'src'),
  ]);
  // Found by git or by the known folders: kept for when the folder is gone. Not asked again.
  assert.deepEqual(saved[keyOf(path.join(root, 'elsewhere'))], { repo: path.join(root, 'outside'), worktree: path.join(root, 'elsewhere') });
  assert.ok(saved[keyOf(sibling)]);
  assert.equal(saved[keyOf(path.join(root, 'plain'))], undefined);
  assert.deepEqual(saved[keyOf(path.join(nested, 'src'))], { repo, worktree: nested });
  // A known folder's place inside it is not saved: once Worktabs reads that worktree, it is exact.
  assert.equal(saved[keyOf(path.join(repo, 'src'))], undefined);
  const again = await placeFolders([path.join(root, 'plain'), path.join(repo, 'src')], { known, saved, gitPlace: place, exists, misses });
  assert.equal(again.changed, false);
  assert.equal(asked.length, 5);
});

test('a removed worktree is guessed from its name next to the repository, or Codex\'s worktree folder', () => {
  const repos = [repo, path.join(root, 'app-core'), other];
  assert.equal(guessRepo(path.join(root, 'app-core-fix'), repos), path.join(root, 'app-core'));
  assert.equal(guessRepo(path.join(root, 'app.wt'), repos), repo);
  assert.equal(guessRepo(path.join(root, 'apple'), repos), '');
  assert.equal(guessRepo(path.join(root, 'deeper', 'app-x'), repos), '');
  assert.equal(guessRepo(path.join(root, '.codex', 'worktrees', '1a2b', 'lib'), repos), other);
  assert.equal(guessRepo(path.join(root, '.codex', 'worktrees', '1a2b', 'lib'), [...repos, path.join(root, 'b', 'lib')]), '');
  assert.equal(within(keyOf(repo), keyOf(root) + path.sep), true);
  assert.equal(within('x', ''), false);
  assert.equal(repoName(path.join(root, 'bare.git')), 'bare');
});

test('git places a worktree in its repository', async (t) => {
  const dir = tempDir(t);
  const main = makeRepo(dir, 'demo');
  const worktree = path.join(dir, 'demo-feature');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  fs.mkdirSync(path.join(worktree, 'src'));
  assert.deepEqual(await gitPlace(path.join(worktree, 'src'), runGit), { repo: main, worktree });
  assert.deepEqual(await gitPlace(main, runGit), { repo: main, worktree: main });
  assert.equal(await gitPlace(dir, async () => ''), null);
});

test('rows are summed by day, repository, model and agent, with the active tab\'s scopes', () => {
  const now = new Date(2026, 11, 20, 12).getTime();
  const counts = (n) => [n, n * 2, n * 10, n, 1];
  const days = {
    '2025-11-30': { [repo]: { '': { claude: { m: counts(9) } } } },
    '2026-01-01': { [repo]: { main: { claude: { m: counts(1) } } } },
    '2026-12-20': {
      [path.join(repo, 'src')]: { a: { claude: { m: counts(1) } }, b: { codex: { g: counts(2) } } },
      [repo]: { '': { claude: { m: counts(1) } }, main: { claude: { m: counts(2) } } },
      [sibling]: { '': { claude: { m: counts(4) } } },
      [path.join(root, 'x', 'app')]: { '': { claude: { m: counts(5) } } },
      [path.join(root, 'plain')]: { '': { claude: { m: counts(6) } } },
    },
  };
  const places = new Map([
    [path.join(repo, 'src'), { repo, worktree: repo }], [repo, { repo, worktree: repo }], [sibling, { repo, worktree: sibling }],
    [path.join(root, 'x', 'app'), { repo: path.join(root, 'x', 'app'), worktree: path.join(root, 'x', 'app') }],
  ]);
  const data = usageRows(days, places, { repo, folder: sibling }, now);
  assert.equal(data.today, '2026-12-20');
  assert.deepEqual(data.repos, ['work/app', 'x/app']);
  assert.deepEqual(data.models, ['m', 'g']);
  assert.deepEqual(data.rows, [
    ['2026-01-01', 0, 0, 0, 1, 1, 2, 10, 1],
    ['2026-12-20', 0, 0, 0, 1, 4, 8, 40, 4],
    ['2026-12-20', 0, 1, 1, 1, 2, 4, 20, 2],
    ['2026-12-20', 0, 0, 0, 3, 4, 8, 40, 4],
    ['2026-12-20', 1, 0, 0, 0, 5, 10, 50, 5],
    ['2026-12-20', -1, 0, 0, 0, 6, 12, 60, 6],
  ]);
  assert.deepEqual(usageRows(days, places, null, now).rows.map((row) => row[4]), [0, 0, 0, 0, 0]);
});

test('the page shows days from the first of the month eleven months back', () => {
  const days = ['2025-12-31', '2026-01-01', '2026-01-31', '2026-02-01'];
  const places = new Map([[repo, { repo, worktree: repo }]]);
  const shown = (/** @type {Date} */ now) => {
    const usage = usageRows(Object.fromEntries(days.map((day) => [day, { [repo]: { '': { claude: { m: [1, 1, 1, 1, 1] } } } }])), places, null, now.getTime());
    const time = timeRows(days.map((day) => ({ day, folder: repo, work: 1, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] })), places, null, now.getTime());
    assert.deepEqual(time.rows.map((row) => row[0]), usage.rows.map((row) => row[0]));
    return usage.rows.map((row) => row[0]);
  };
  assert.deepEqual(shown(new Date(2026, 11, 31, 23, 59)), ['2026-01-01', '2026-01-31', '2026-02-01']);
  assert.deepEqual(shown(new Date(2027, 0, 1)), ['2026-02-01']);
});

// At each of these times the UTC date is in another month and year. The dates are written out so
// that a date mistake in the code cannot also be in the expectation.
for (const [zone, now, clock, today, first, before] of [
  ['Asia/Tokyo', '2026-12-31T15:30:00Z', 'Jan 01 2027 00:30:00 GMT+0900', '2027-01-01', '2026-02-01', '2026-01-31'],
  ['America/New_York', '2027-01-01T04:30:00Z', 'Dec 31 2026 23:30:00 GMT-0500', '2026-12-31', '2026-01-01', '2025-12-31'],
]) {
  test(`the page shows the days from ${first} to ${today}, the local date in ${zone}`, async (t) => {
    inZone(t, zone);
    const time = Date.parse(now);
    assert.ok(new Date(time).toString().includes(clock));
    const usage = new TokenUsage({ dataDir: tempDir(t), sources: () => [], now: () => time });
    for (const day of [before, first, today]) usage.state.days[day] = { [repo]: { '': { claude: { m: [1, 1, 1, 1, 1] } } } };
    const data = await usageData(usage, { known: [{ folder: repo, repo }], active: null });
    assert.equal(data.today, today);
    assert.deepEqual(data.rows.map((row) => row[0]), [first, today]);
    // Without the logs, the Time view still needs the date.
    assert.equal((await usageData(undefined, { known: [], active: null, now: time })).today, today);
  });
}

test('usageData places the recorded folders and keeps what it found', async (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 11, 20, 12).getTime();
  const usage = new TokenUsage({ dataDir: dir, sources: () => [], now: () => now });
  usage.state.days[dayOf(now)] = { [repo]: { main: { claude: { m: [1, 2, 3, 4, 1] } } } };
  const data = await usageData(usage, { known: [{ folder: repo, repo }], active: { repo, folder: repo } });
  assert.deepEqual(data.rows, [[dayOf(now), 0, 0, 0, 3, 1, 2, 3, 4]]);
  assert.equal(data.reading, false);
  assert.equal(usage.dirty, true);
  usage.save();
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'token-usage.json'), 'utf8')).folders[keyOf(repo)]);
});

test('time rows are summed by day and repository, with the active tab\'s scopes and the waits\' durations', () => {
  const now = new Date(2026, 11, 20, 12).getTime();
  const entry = (day, folder, work, times = []) => ({ day, folder, work, approval: 1, prompt: 2, approvals: times.length, prompts: 1, approvalTimes: times, promptTimes: [9] });
  const places = new Map([[repo, { repo, worktree: repo }], [sibling, { repo, worktree: sibling }]]);
  const data = timeRows([
    entry('2026-12-20', sibling, 5, [3]), entry('2025-11-30', repo, 99), entry('2026-12-20', sibling, 7, [4, 6]),
    entry('2026-12-19', repo, 1), entry('2026-12-20', path.join(root, 'plain'), 2),
  ], places, { repo, folder: sibling }, now);
  assert.deepEqual(data.repos, ['app']);
  assert.deepEqual(data.rows, [
    ['2026-12-19', 0, 1, 1, 1, 2, 0, 1, [], [9]],
    ['2026-12-20', 0, 3, 12, 2, 4, 3, 2, [3, 4, 6], [9, 9]],
    ['2026-12-20', -1, 0, 2, 1, 2, 0, 1, [], [9]],
  ]);
});

test('usageData adds the Time view\'s rows when Activity is recorded, placing their folders too', async (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 11, 20, 12).getTime();
  const usage = new TokenUsage({ dataDir: dir, sources: () => [], now: () => now });
  const activity = new ActivityLog({ dataDir: dir, now: () => now, schedule: () => null });
  activity.sync([{ id: 'a', folder: sibling, state: 'working' }], now - 60000);
  const data = await usageData(usage, { known: [{ folder: repo, repo }, { folder: sibling, repo }], active: { repo, folder: repo }, activity });
  assert.deepEqual(data.time, { repos: ['app'], rows: [[dayOf(now), 0, 1, 60000, 0, 0, 0, 0, [], []]] });
  assert.equal((await usageData(usage, { known: [], active: null })).time, undefined);
});

test('the page reads each field of the rows where usageRows puts it', () => {
  const counts = (/** @type {number} */ n) => [n, n * 10, n * 100, n * 1000, 1];
  const days = {
    '2026-12-10': {
      [repo]: { main: { claude: { m: counts(1), unused: counts(0) }, codex: { g: counts(2) } } },
      [sibling]: { '': { claude: { m: counts(3) } } },
      [path.join(root, 'plain')]: { '': { codex: { g: counts(4) } } },
    },
    '2026-12-20': { [repo]: { main: { claude: { m: counts(5) } } } },
  };
  const places = new Map([[repo, { repo, worktree: repo }], [sibling, { repo, worktree: sibling }]]);
  const sent = JSON.parse(JSON.stringify(usageRows(days, places, { repo, folder: sibling }, new Date(2026, 11, 20, 12).getTime())));
  const read = (/** @type {string} */ scope, /** @type {'daily' | 'monthly'} */ period = 'daily') => {
    const { tiles, columns, models, repos } = usageModel.summarize(sent, { scope, period, breakdown: 'repo' });
    const { input, output, cacheRead, cacheWrite, agents } = tiles.recent;
    return {
      parts: [input, output, cacheRead, cacheWrite], agents, today: tiles.today.total,
      columns: columns.filter((column) => column.total).map((column) => [column.key, column.values]),
      models: models.map((item) => [item.name, item.provider, item.total]), repos: repos.map((item) => [item.name, item.total]),
    };
  };
  assert.deepEqual(read('all'), {
    parts: [15, 150, 1500, 15000], agents: { claude: 9999, codex: 6666 }, today: 5555,
    columns: [['2026-12-10', [6666, 4444]], ['2026-12-20', [5555, 0]]],
    models: [['m', 'claude', 9999], ['g', 'codex', 6666]], repos: [['app', 12221], [null, 4444]],
  });
  assert.deepEqual(read('repo', 'monthly'), {
    parts: [11, 110, 1100, 11000], agents: { claude: 9999, codex: 2222 }, today: 5555,
    columns: [['2026-12', [12221]]], models: [['m', 'claude', 9999], ['g', 'codex', 2222]], repos: [['app', 12221]],
  });
  assert.deepEqual(read('worktree'), {
    parts: [3, 30, 300, 3000], agents: { claude: 3333, codex: 0 }, today: 0,
    columns: [['2026-12-10', [3333]]], models: [['m', 'claude', 3333]], repos: [['app', 3333]],
  });
});

test('the page reads each field of the rows where timeRows puts it', () => {
  const minute = 60 * 1000;
  const places = new Map([[repo, { repo, worktree: repo }], [sibling, { repo, worktree: sibling }]]);
  const sent = JSON.parse(JSON.stringify(timeRows([
    { day: '2026-12-10', folder: repo, work: 240 * minute, approval: 10 * minute, prompt: 30 * minute, approvals: 2, prompts: 1, approvalTimes: [60, 640], promptTimes: [1800] },
    { day: '2026-12-20', folder: sibling, work: 60 * minute, approval: 5 * minute, prompt: 0, approvals: 1, prompts: 0, approvalTimes: [300], promptTimes: [] },
    { day: '2026-12-20', folder: path.join(root, 'plain'), work: 0, approval: 0, prompt: 20 * minute, approvals: 1, prompts: 2, approvalTimes: [900], promptTimes: [400, 800] },
  ], places, { repo, folder: sibling }, new Date(2026, 11, 20, 12).getTime())));
  const read = (/** @type {string} */ scope, /** @type {'daily' | 'monthly'} */ period = 'daily') => {
    const { tiles, columns, repos } = timeModel.summarize(sent, '2026-12-20', { scope, period });
    return {
      work: tiles.work / minute, waiting: tiles.waiting / minute, medians: [tiles.approvalMedian, tiles.promptMedian],
      approvals: Math.round(tiles.approvalsPerDay * (period === 'daily' ? 30 : 354)),
      columns: columns.filter((column) => column.total).map((column) => [column.key, column.work / minute, column.approval / minute, column.prompt / minute]),
      repos: repos.map((item) => [item.name, item.waiting / minute]),
    };
  };
  assert.deepEqual(read('all'), {
    work: 300, waiting: 65, medians: [470, 800], approvals: 4,
    columns: [['2026-12-10', 240, 10, 30], ['2026-12-20', 60, 5, 20]], repos: [['app', 45], [null, 20]],
  });
  assert.deepEqual(read('repo', 'monthly'), {
    work: 300, waiting: 45, medians: [300, 1800], approvals: 3, columns: [['2026-12', 300, 15, 30]], repos: [['app', 45]],
  });
  assert.deepEqual(read('worktree'), {
    work: 60, waiting: 5, medians: [300, null], approvals: 1, columns: [['2026-12-20', 60, 5, 0]], repos: [['app', 5]],
  });
});
