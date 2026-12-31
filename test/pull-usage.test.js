const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { inZone, tempDir } = require('./support');
const { createGithubClient } = require('../src/repos/github-client');
const { activityArgs, mergedPullsQuery, readMergedPulls, readPushes, readRework, reworkQuery } = require('../src/repos/github-queries');
const { PullUsage, ghStatus, pullOf, settled, FILE, SETTLE, TTL } = require('../src/usage/pull-usage');
const { pullRows, usageData, keyOf } = require('../src/usage/usage-view');
const { TokenUsage, dayOf } = require('../src/usage/token-usage');
const pullModel = require('../src/harness-view/pull-model');

const root = path.resolve('/work');
const repo = path.join(root, 'app');
const removed = path.join(root, 'app-issue7');
const other = path.join(root, 'plain');
const now = new Date(2026, 11, 20, 12).getTime();
const day = 24 * 60 * 60 * 1000;
const at = (date, hour = 12) => new Date(`${date}T${String(hour).padStart(2, '0')}:00:00`).getTime();
const pull = (number, merged, title = `PR ${number}`) => ({ number, title, url: `https://github.com/o/app/pull/${number}`, mergedAt: at(merged), createdAt: null });

test('a day of a branch goes to the first PR merged on that day or later, and none after the last merge', () => {
  // The branch name was used for two pull requests.
  const pulls = [pull(10, '2026-12-05'), pull(20, '2026-12-15')];
  assert.equal(pullOf({ pulls }, '2026-12-01')?.number, 10);
  assert.equal(pullOf({ pulls }, '2026-12-05')?.number, 10, 'the merge day itself');
  assert.equal(pullOf({ pulls }, '2026-12-06')?.number, 20);
  assert.equal(pullOf({ pulls }, '2026-12-16'), null);
  assert.equal(pullOf({ pulls: [] }, '2026-12-01'), null);
  // GitHub gave only the newest: days before the oldest of them may belong to one left out.
  const since = at('2026-12-03');
  assert.equal(pullOf({ pulls, since }, '2026-12-02'), null);
  assert.equal(pullOf({ pulls, since }, '2026-12-03')?.number, 10);
});

for (const [zone, merged, clock, day] of [
  ['Asia/Tokyo', '2026-12-31T15:30:00Z', 'Jan 01 2027 00:30:00 GMT+0900', '2027-01-01'],
  ['America/New_York', '2027-01-01T04:30:00Z', 'Dec 31 2026 23:30:00 GMT-0500', '2026-12-31'],
]) {
  test(`a PR merged at ${merged} counts as merged on ${day} in ${zone}`, async (t) => {
    inZone(t, zone);
    const time = Date.parse(merged);
    assert.ok(new Date(time).toString().includes(clock));
    const answer = { pulls: [{ ...pull(10, '2026-12-05'), mergedAt: time }] };
    assert.equal(pullOf(answer, day)?.number, 10);
    assert.equal(pullOf({ ...answer, since: time }, day)?.number, 10);
    assert.equal(settled(answer, day), true);
    const { usage } = pullUsage(tempDir(t), { clock: { now: time }, answers: { 'feat/a': answer.pulls } });
    const rows = () => pullRows({ [day]: { [repo]: { 'feat/a': { claude: { m: [1, 0, 0, 0, 1] } } } } }, new Map([[repo, { repo, worktree: repo }]]), null, usage, { roundsSince: time });
    // The first call says which branches GitHub is asked about.
    rows();
    await usage.refresh();
    const { list, roundsFrom } = rows();
    assert.deepEqual(list.map((item) => [item.number, item.merged, item.counted]), [[10, day, true]]);
    assert.equal(roundsFrom, day);
  });
}

test('merged PRs are asked by head branch, without forks, the first merged first', () => {
  const { query, variables } = mergedPullsQuery({ url: 'https://github.com/o/app', slug: 'o/app' }, ['feat/a', 'main']);
  assert.match(query, /b0: pullRequests\(headRefName: \$b0, states: MERGED/);
  assert.match(query, /\$b1: String!/);
  assert.deepEqual(variables, { owner: 'o', name: 'app', b0: 'feat/a', b1: 'main' });
  const node = (number, mergedAt, extra = {}) => ({ number, title: `T${number}`, url: `https://github.com/o/app/pull/${number}`, mergedAt, createdAt: '2026-12-01T00:00:00Z', isCrossRepository: false, ...extra });
  const found = readMergedPulls({ data: { repository: { b0: { nodes: [
    node(9, '2026-12-10T00:00:00Z'), node(4, '2026-12-02T00:00:00Z'), node(5, '2026-12-03T00:00:00Z', { isCrossRepository: true }),
    node(6, null), null, node(7, '2026-12-04T00:00:00Z', { url: 'javascript:alert(1)' }),
  ] }, b1: null } } }, ['feat/a', 'main']);
  const { pulls, since } = found.get('feat/a');
  assert.deepEqual(pulls.map((item) => item.number), [4, 7, 9]);
  assert.equal(since, null);
  assert.equal(pulls[1].url, '');
  assert.deepEqual(pulls[0], { number: 4, title: 'T4', url: 'https://github.com/o/app/pull/4', mergedAt: Date.parse('2026-12-02T00:00:00Z'), createdAt: Date.parse('2026-12-01T00:00:00Z') });
  assert.deepEqual(found.get('main'), { pulls: [], since: null });
  // More than one page: the answer says how far back it goes.
  const older = readMergedPulls({ data: { repository: { b0: { pageInfo: { hasNextPage: true }, nodes: [
    node(30, '2026-12-10T00:00:00Z', { createdAt: '2026-12-08T00:00:00Z' }), node(29, '2026-12-07T00:00:00Z', { createdAt: '2026-12-06T00:00:00Z' }),
  ] } } } }, ['release']);
  assert.equal(older.get('release').since, Date.parse('2026-12-06T00:00:00Z'));
});

test('the client asks gh where the repository is, a hundred branches at a time', async () => {
  const calls = [];
  const github = createGithubClient({
    runAt: async (...args) => { calls.push(args); return '{"data":{"repository":{}}}'; }, runGit: async () => '', mainRemote: async () => 'origin',
    currentBranch: async () => 'main', defaultBranch: async () => 'main',
  });
  const branches = Array.from({ length: 150 }, (_, i) => `b${i}`);
  const found = await github.mergedPulls({ url: 'https://github.example.com/o/app', slug: 'o/app' }, branches, { folder: '\\\\wsl.localhost\\Ubuntu\\app' });
  assert.equal(found.size, 150);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(0, 2), ['\\\\wsl.localhost\\Ubuntu\\app', 'gh']);
  assert.deepEqual(calls[0][2].slice(0, 4), ['api', 'graphql', '--hostname', 'github.example.com']);
});

test('gh failures say what is missing', () => {
  assert.equal(ghStatus(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })), 'no-gh');
  assert.equal(ghStatus(Object.assign(new Error('exit 127'), { code: 127 })), 'no-gh');
  assert.equal(ghStatus(Object.assign(new Error('failed'), { stderr: 'To get started with GitHub CLI, please run:  gh auth login' })), 'signed-out');
  assert.equal(ghStatus(Object.assign(new Error('failed'), { stderr: 'gh: Bad credentials (HTTP 401)' })), 'signed-out');
  assert.equal(ghStatus(new Error('timed out')), 'error');
});

// A PullUsage over a fake GitHub that records what it was asked. `rework`: number -> its answer
// ({ ci, pushes, retry }), with `error` to fail.
function pullUsage(dir, { clock = { now }, answers = {}, rework = null, remote = async () => ({ url: 'https://github.com/o/app', slug: 'o/app' }) } = {}) {
  const asked = [];
  const reworkAsked = [];
  const usage = new PullUsage({
    dataDir: dir, now: () => clock.now, remote,
    mergedPulls: async (target, branches, options) => {
      asked.push({ target, branches, folder: options.folder });
      if (answers.error) throw answers.error;
      return new Map(branches.map((branch) => [branch, { pulls: answers[branch] || [], since: null }]));
    },
    ...(rework ? {
      pullRework: async (target, pulls, options) => {
        reworkAsked.push({ numbers: pulls.map((item) => [item.number, item.branch]), folder: options.folder });
        if (rework.error) throw rework.error;
        return new Map(pulls.filter((item) => rework[item.number]).map((item) => [item.number, rework[item.number]]));
      },
    } : {}),
  });
  return { usage, asked, reworkAsked };
}

const wanted = (branches) => new Map([[keyOf(repo), { folder: repo, branches: new Map(Object.entries(branches)) }]]);

test('a branch named like what every object has gets its pull request, across a restart', async (t) => {
  for (const name of ['constructor', '__proto__']) {
    const dir = tempDir(t);
    // As JSON.parse gives them: an own key, for __proto__ too.
    const days = { '2026-12-18': { [repo]: Object.fromEntries([[name, { claude: { m: [5, 0, 0, 0, 1] } }]]) } };
    const rounds = { '2026-12-18': { [repo]: Object.fromEntries([[name, { claude: 2 }]]) } };
    const places = new Map([[repo, { repo, worktree: repo }]]);
    const answers = Object.fromEntries([['main', []], [name, [pull(10, '2026-12-19')]]]);
    const { usage, asked } = pullUsage(dir, { answers });
    // The repository is known from another branch, and this one has no answer yet.
    usage.want(wanted({ main: '2026-12-18' }));
    await usage.refresh();
    const read = (from = usage) => pullRows(days, places, null, from, { rounds }).rows;
    assert.deepEqual(read(), [['2026-12-18', 0, 0, -1, 5, 2]]);
    await usage.refresh();
    assert.deepEqual(asked.map((item) => item.branches), [['main'], [name]]);
    assert.deepEqual(read(), [['2026-12-18', 0, 0, 0, 5, 2]]);
    const { usage: again, asked: askedAgain } = pullUsage(dir, { answers });
    assert.deepEqual(read(again), [['2026-12-18', 0, 0, 0, 5, 2]]);
    await again.refresh();
    assert.deepEqual(askedAgain, []);
  }
});

test('GitHub is asked once per TTL, a settled branch not again, and Refresh asks everything', async (t) => {
  const dir = tempDir(t);
  const clock = { now };
  const { usage, asked } = pullUsage(dir, { clock, answers: { 'feat/a': [pull(10, '2026-12-19')] } });
  usage.want(wanted({ 'feat/a': '2026-12-18', main: '2026-12-20' }));
  assert.equal(await usage.refresh(), true);
  assert.deepEqual(asked.map((item) => [item.branches, item.folder, item.target.slug]), [[['feat/a', 'main'], repo, 'o/app']]);
  assert.equal(usage.repo(keyOf(repo)).status, 'ok');
  assert.equal(usage.repo(keyOf(repo)).branches['feat/a'].pulls[0].number, 10);
  // Within the TTL: nothing is asked, unless a branch is new.
  assert.equal(await usage.refresh(), false);
  usage.want(wanted({ 'feat/a': '2026-12-18', main: '2026-12-20', 'fix/b': '2026-12-20' }));
  await usage.refresh();
  assert.deepEqual(asked.at(-1).branches, ['fix/b']);
  // After the TTL: only branches without a merge since their last tokens.
  clock.now += TTL;
  await usage.refresh();
  assert.deepEqual(asked.at(-1).branches, ['main', 'fix/b']);
  await usage.refresh({ force: true });
  assert.deepEqual(asked.at(-1).branches, ['feat/a', 'main', 'fix/b']);
  // Saved for the next start.
  const again = pullUsage(dir, { clock });
  assert.equal(again.usage.repo(keyOf(repo)).branches['feat/a'].pulls[0].number, 10);
  again.usage.want(wanted({ 'feat/a': '2026-12-18' }));
  assert.equal(await again.usage.refresh(), false);
  // Answers about branches whose tokens are long gone are dropped.
  clock.now += 500 * day;
  again.usage.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).repos[keyOf(repo)].branches, {});
});

test('without GitHub, gh or a sign-in the status says so, and a failure is not retried before the TTL', async (t) => {
  const clock = { now };
  const notGithub = pullUsage(tempDir(t), { clock, remote: async () => null });
  notGithub.usage.want(wanted({ main: '2026-12-20' }));
  await notGithub.usage.refresh();
  assert.equal(notGithub.usage.repo(keyOf(repo)).status, 'not-github');
  assert.equal(notGithub.asked.length, 0);

  const answers = { 'feat/a': [pull(10, '2026-12-19')] };
  const { usage, asked } = pullUsage(tempDir(t), { clock, answers });
  usage.want(wanted({ 'feat/a': '2026-12-18' }));
  await usage.refresh();
  answers.error = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  usage.want(wanted({ 'feat/a': '2026-12-18', 'fix/b': '2026-12-20' }));
  await usage.refresh();
  const known = usage.repo(keyOf(repo));
  assert.equal(known.status, 'no-gh');
  assert.equal(known.branches['feat/a'].pulls[0].number, 10, 'earlier answers stay');
  const count = asked.length;
  await usage.refresh();
  assert.equal(asked.length, count, 'not run again each minute');
  clock.now += TTL;
  answers.error = Object.assign(new Error('failed'), { stderr: 'gh auth login' });
  await usage.refresh();
  assert.equal(known.status, 'signed-out');

  // The repository's folder is gone: the address GitHub had is used.
  delete answers.error;
  usage.remote = async () => { throw new Error('not a git repository'); };
  await usage.refresh({ force: true });
  assert.equal(known.status, 'ok');
  assert.equal(asked.at(-1).target.slug, 'o/app');
  const gone = pullUsage(tempDir(t), { clock, remote: async () => { throw new Error('gone'); } });
  gone.usage.want(wanted({ main: '2026-12-20' }));
  await gone.usage.refresh();
  assert.equal(gone.usage.repo(keyOf(repo)).status, 'error');
});

test('PR rows attribute tokens and fix rounds through the branch, also of removed worktrees, and keep the rest apart', async (t) => {
  const { usage } = pullUsage(tempDir(t), {
    answers: { 'feat/a': [pull(10, '2026-12-05', 'First'), pull(20, '2026-12-15', 'Second')] },
    rework: { 10: { ci: 2, pushes: 6, retry: false }, 20: { ci: 0, pushes: null, retry: false } },
  });
  const counts = (n) => ({ claude: { m: [n, 0, 0, 0, 1] }, codex: { g: [0, n, 0, 0, 1] } });
  const days = {
    '2026-12-04': { [removed]: { 'feat/a': counts(1) } },
    '2026-12-10': { [repo]: { 'feat/a': counts(2), '': counts(3) } },
    '2026-12-18': { [repo]: { 'feat/a': counts(4) }, [other]: { main: counts(5) } },
  };
  // The removed worktree is placed by what was saved when it existed.
  const places = new Map([[removed, { repo, worktree: removed }], [repo, { repo, worktree: repo }]]);
  const active = { repo, folder: repo };
  // Fix rounds counted from 12-05: PR 10 has tokens from before then, so its fix rounds are not
  // known. A prompt whose reply came the next day has a row of its own.
  const counted = {
    rounds: {
      '2026-12-04': { [removed]: { 'feat/a': { claude: 1 } } },
      '2026-12-10': { [repo]: { 'feat/a': { claude: 2, codex: 1 } } },
      '2026-12-11': { [repo]: { 'feat/a': { claude: 1 } } },
    },
    roundsSince: at('2026-12-05', 9),
  };
  const before = pullRows(days, places, active, usage, counted);
  assert.deepEqual(before.list, []);
  assert.deepEqual(before.rows.map((row) => [row[3], row[4], row[5]]), [[-1, 2, 1], [-1, 10, 3], [-1, 0, 1], [-1, 8, 0], [-1, 10, 0]]);
  assert.deepEqual([...usage.wanted.get(keyOf(repo)).branches], [['feat/a', '2026-12-18']]);
  assert.equal(before.roundsFrom, '2026-12-05');
  assert.equal(usage.wanted.has(keyOf(other)), false, 'a folder outside any repository is not asked about');
  await usage.refresh();
  const data = pullRows(days, places, active, usage, counted);
  assert.deepEqual(data.repos, ['app']);
  assert.deepEqual(data.list, [
    { key: `${keyOf(repo)}#10`, repo: 0, number: 10, title: 'First', merged: '2026-12-05', counted: false, ci: 2, pushes: 6 },
    { key: `${keyOf(repo)}#20`, repo: 0, number: 20, title: 'Second', merged: '2026-12-15', counted: true, ci: 0, pushes: null },
  ]);
  assert.deepEqual(data.rows, [
    ['2026-12-04', 0, 1, 0, 2, 1],
    ['2026-12-10', 0, 3, 1, 4, 3],
    ['2026-12-10', 0, 3, -1, 6, 0],
    ['2026-12-11', 0, 3, 1, 0, 1],
    // After the last merge: no pull request yet.
    ['2026-12-18', 0, 3, -1, 8, 0],
    ['2026-12-18', -1, 0, -1, 10, 0],
  ]);
  assert.deepEqual(data.status, [{ repo: 0, status: 'ok', checkedAt: now }]);
  assert.deepEqual(usage.shown.get(`${keyOf(repo)}#20`), { folder: repo, number: 20 });
});

test('PRs are numbered by their first day, and each branch is asked about with all its days', async (t) => {
  const lib = path.join(root, 'lib');
  const idle = path.join(root, 'idle');
  const { usage } = pullUsage(tempDir(t), { answers: {
    'feat/z': [pull(30, '2026-12-08')], 'feat/a': [pull(10, '2026-12-03'), pull(20, '2026-12-09')], main: [],
  } });
  const tokens = (n) => ({ claude: { m: [n, 0, 0, 0, 1] } });
  const days = {
    // Out of order, as a file merged from two scans can be.
    '2026-12-07': { [lib]: { 'feat/a': tokens(8) }, [repo]: { 'feat/a': tokens(16) } },
    '2026-12-02': { [idle]: { main: tokens(0) }, [repo]: { 'feat/z': tokens(1), 'feat/a': tokens(2), main: tokens(4) } },
  };
  // A prompt sent before midnight on 12-08, whose tokens came the next day: nothing but its round.
  const rounds = { '2026-12-08': { [repo]: { 'feat/z': { claude: 1 } } }, '2026-12-09': { [repo]: { main: { claude: 0 } } } };
  const places = new Map([repo, lib, idle].map((folder) => [folder, { repo: folder, worktree: folder }]));
  // Counted from PR 20's first day: known for it, and not for the PRs with earlier days.
  const counted = { rounds, roundsSince: at('2026-12-07', 9) };
  pullRows(days, places, null, usage, counted);
  await usage.refresh();
  const data = pullRows(days, places, null, usage, counted);
  // A repository without tokens still has its place among the names.
  assert.deepEqual(data.repos, ['idle', 'app', 'lib']);
  assert.deepEqual(data.list.map((item) => [item.key, item.repo, item.counted]), [
    [`${keyOf(repo)}#30`, 1, false], [`${keyOf(repo)}#10`, 1, false], [`${keyOf(lib)}#20`, 2, true], [`${keyOf(repo)}#20`, 1, true],
  ]);
  assert.deepEqual(data.rows, [
    ['2026-12-02', 1, 0, 0, 1, 0], ['2026-12-02', 1, 0, 1, 2, 0], ['2026-12-02', 1, 0, -1, 4, 0],
    ['2026-12-07', 2, 0, 2, 8, 0], ['2026-12-07', 1, 0, 3, 16, 0], ['2026-12-08', 1, 0, 0, 0, 1],
  ]);
  assert.deepEqual([...usage.shown], data.list.map((item) => [item.key, { folder: item.repo === 1 ? repo : lib, number: item.number }]));
  // The last day of each branch, and all of them. A day with neither tokens nor rounds asks nothing.
  assert.deepEqual([...usage.wanted], [
    [keyOf(repo), { folder: repo, branches: new Map([['feat/z', '2026-12-08'], ['feat/a', '2026-12-07'], ['main', '2026-12-02']]),
      days: new Map([['feat/z', new Set(['2026-12-02', '2026-12-08'])], ['feat/a', new Set(['2026-12-02', '2026-12-07'])], ['main', new Set(['2026-12-02'])]]) }],
    [keyOf(lib), { folder: lib, branches: new Map([['feat/a', '2026-12-07']]), days: new Map([['feat/a', new Set(['2026-12-07'])]]) }],
  ]);
  assert.deepEqual(data.status.map((item) => item.repo), [1, 2]);
});

test('the page reads each field of the rows where pullRows puts it', async (t) => {
  const { usage } = pullUsage(tempDir(t), { answers: { 'feat/a': [pull(10, '2026-12-05')] } });
  const tokens = (/** @type {number} */ n) => ({ claude: { m: [n, 0, 0, 0, 1] } });
  const days = {
    // Before the period: PR 10's all the same.
    '2026-11-01': { [removed]: { 'feat/a': tokens(42) } },
    '2026-12-05': { [repo]: { 'feat/a': tokens(1) } },
    '2026-12-10': { [repo]: { 'feat/a': tokens(4) }, [other]: { main: tokens(8) } },
  };
  const rounds = { '2026-11-01': { [removed]: { 'feat/a': { claude: 2 } } }, '2026-12-05': { [repo]: { 'feat/a': { claude: 1 } } } };
  const places = new Map([[removed, { repo, worktree: removed }], [repo, { repo, worktree: repo }]]);
  const read = () => JSON.parse(JSON.stringify(pullRows(days, places, { repo, folder: repo }, usage, { rounds })));
  read();
  await usage.refresh();
  const sent = read();
  // PR index 0 and none (-1), in and out of the repository and the worktree.
  assert.deepEqual(sent.rows, [
    ['2026-11-01', 0, 1, 0, 42, 2], ['2026-12-05', 0, 3, 0, 1, 1], ['2026-12-10', 0, 3, -1, 4, 0], ['2026-12-10', -1, 0, -1, 8, 0],
  ]);
  const summary = (/** @type {any} */ pulls, /** @type {string} */ scope) => {
    const { merged, tiles, repos } = pullModel.summarize(pulls, '2026-12-20', { scope });
    return { merged: merged.map((item) => [item.number, item.tokens, item.rounds]), outside: tiles.outside, share: tiles.outsideShare, repos: repos.map((item) => [item.name, item.count]) };
  };
  // PR 10 has all its 43 tokens; the period has the 1 on its merge day, and those in no PR.
  assert.deepEqual(summary(sent, 'all'), { merged: [[10, 43, 3]], outside: 12, share: 12 / 13, repos: [['app', 1], [null, 0]] });
  assert.deepEqual(summary(sent, 'repo'), { merged: [[10, 43, 3]], outside: 4, share: 4 / 5, repos: [['app', 1]] });
  assert.deepEqual(summary(sent, 'worktree'), { merged: [[10, 1, 1]], outside: 4, share: 4 / 5, repos: [['app', 1]] });
  // Rows without a count of fix rounds add none.
  const uncounted = { ...sent, rows: sent.rows.map((/** @type {any[]} */ row) => row.slice(0, 5)) };
  assert.deepEqual(summary(uncounted, 'all').merged, [[10, 43, 0]]);
});

test('usageData sends the PR rows with the usage', async (t) => {
  const dir = tempDir(t);
  const tokens = new TokenUsage({ dataDir: dir, sources: () => [], now: () => now });
  tokens.state.days[dayOf(now)] = { [repo]: { 'feat/a': { claude: { m: [1, 2, 3, 4, 1] } } } };
  const { usage } = pullUsage(dir);
  const data = await usageData(tokens, { known: [{ folder: repo, repo }], active: { repo, folder: repo }, pulls: usage });
  assert.deepEqual(data.pulls.rows, [[dayOf(now), 0, 3, -1, 10, 0]]);
  // A new file counts fix rounds from the start.
  assert.equal(data.pulls.roundsFrom, '');
  assert.equal(data.pulls.asking, false);
  assert.deepEqual([...usage.wanted.keys()], [keyOf(repo)]);
  assert.equal((await usageData(tokens, { known: [], active: null })).pulls, undefined);
});

test('CI failures count failed check suites before the merge, reruns included, and say when capped', () => {
  const { query, variables } = reworkQuery({ url: 'https://github.com/o/app', slug: 'o/app' }, [12, 7]);
  assert.match(query, /p0: pullRequest\(number: 12\) \{ \.\.\.rework \}/);
  assert.match(query, /p1: pullRequest\(number: 7\)/);
  assert.match(query, /commits\(last: 50\)/);
  assert.match(query, /checkRuns\(first: 1, filterBy: \{checkType: ALL, conclusions: \[FAILURE, TIMED_OUT, STARTUP_FAILURE\]\}\)/);
  assert.deepEqual(variables, { owner: 'o', name: 'app' });
  const suite = (conclusion, createdAt, failed = 0) => ({ conclusion, createdAt, failed: { totalCount: failed } });
  const commit = (suites, totalCount = suites.length) => ({ commit: { checkSuites: { totalCount, nodes: suites } } });
  const found = readRework({ data: { repository: {
    p0: { number: 12, mergedAt: '2026-12-10T12:00:00Z', commits: { totalCount: 3, nodes: [
      commit([suite('FAILURE', '2026-12-10T09:00:00Z'), suite('TIMED_OUT', '2026-12-10T09:00:00Z')]),
      // Passed when run again: its failed attempt counts. Cancelled and skipped ones do not.
      commit([suite('SUCCESS', '2026-12-10T10:00:00Z', 1), suite('CANCELLED', '2026-12-10T10:00:00Z'), suite('SKIPPED', '2026-12-10T10:00:00Z')]),
      // After the merge, and a suite without a time.
      commit([suite('FAILURE', '2026-12-10T13:00:00Z'), suite('FAILURE', null), null], 2),
    ] } },
    p1: { number: 7, mergedAt: '2026-12-09T00:00:00Z', commits: { totalCount: 80, nodes: [commit([suite('SUCCESS', '2026-12-08T00:00:00Z')], 12)] } },
  } } }, [12, 7, 3]);
  assert.deepEqual(found.get(12), { ci: 3, capped: false });
  assert.deepEqual(found.get(7), { ci: 0, capped: true });
  assert.equal(found.has(3), false);
  assert.equal(readRework({ data: { repository: { p0: { number: 99, mergedAt: '2026-12-09T00:00:00Z' } } } }, [12]).size, 0);
});

test('pushes after a PR opened come from its branch activities, force pushes included', () => {
  assert.deepEqual(activityArgs({ slug: 'o/app' }, 'feat/a'), ['-X', 'GET', 'repos/o/app/activity', '-f', 'ref=refs/heads/feat/a', '-f', 'per_page=100']);
  const item = (activity_type, timestamp) => ({ activity_type, timestamp, before: 'a', after: 'b' });
  const pr = { createdAt: Date.parse('2026-12-10T10:00:00Z'), mergedAt: Date.parse('2026-12-10T18:00:00Z') };
  const activities = [
    item('branch_deletion', '2026-12-10T18:00:05Z'),
    item('push', '2026-12-10T19:00:00Z'),
    item('push', '2026-12-10T17:00:00Z'),
    item('force_push', '2026-12-10T15:00:00Z'),
    item('push', '2026-12-10T12:00:00Z'),
    item('push', '2026-12-10T09:59:00Z'),
    item('branch_creation', '2026-12-10T09:00:00Z'),
  ];
  assert.equal(readPushes(activities, pr), 3);
  // Opened and merged without another push.
  assert.equal(readPushes([item('branch_creation', '2026-12-10T09:00:00Z')], pr), 0);
  // GitHub has nothing of the branch up to the merge, or a full page cut after it opened: unknown.
  assert.equal(readPushes([], pr), null);
  assert.equal(readPushes([item('push', '2026-12-11T00:00:00Z')], pr), null);
  assert.equal(readPushes(Array.from({ length: 100 }, () => item('push', '2026-12-10T12:00:00Z')), pr), null);
  assert.equal(readPushes({ message: 'Not Found' }, pr), null);
  assert.equal(readPushes(activities, { ...pr, createdAt: null }), null);
});

test('the client asks for CI failures twenty PRs at a time and the activities once per branch', async () => {
  const calls = [];
  const answer = (numbers) => ({ data: { repository: Object.fromEntries(numbers.map((number, i) => [`p${i}`,
    { number, mergedAt: '2026-12-10T18:00:00Z', commits: { totalCount: 0, nodes: [] } }])) } });
  const github = createGithubClient({
    runAt: async (folder, command, args) => {
      calls.push(args);
      if (args[1] === 'graphql') {
        const numbers = [...args.find((arg) => arg.startsWith('query=')).matchAll(/number: (\d+)\)/g)].map((match) => Number(match[1]));
        return JSON.stringify(answer(numbers));
      }
      if (args.includes('ref=refs/heads/gone')) throw new Error('HTTP 502');
      return JSON.stringify([{ activity_type: 'push', timestamp: '2026-12-10T12:00:00Z' }, { activity_type: 'branch_creation', timestamp: '2026-12-10T09:00:00Z' }]);
    },
    runGit: async () => '', mainRemote: async () => 'origin', currentBranch: async () => 'main', defaultBranch: async () => 'main',
  });
  const pulls = Array.from({ length: 25 }, (_, i) => ({
    number: i + 1, branch: i === 24 ? 'gone' : 'feat/a', createdAt: Date.parse('2026-12-10T10:00:00Z'), mergedAt: Date.parse('2026-12-10T18:00:00Z'),
  }));
  const found = await github.pullRework({ url: 'https://github.com/o/app', slug: 'o/app' }, pulls, { folder: repo });
  assert.equal(calls.filter((args) => args[1] === 'graphql').length, 2);
  assert.equal(calls.filter((args) => args.includes('repos/o/app/activity')).length, 2, 'one per branch');
  assert.deepEqual(found.get(1), { ci: 0, pushes: 1, retry: false });
  // A branch whose activities failed: asked again later.
  assert.deepEqual(found.get(25), { ci: 0, pushes: null, retry: true });
});

test('rework is asked for the PRs tokens went into, kept for good an hour after the merge, and unknown without an answer', async (t) => {
  const dir = tempDir(t);
  const clock = { now };
  // PR 10 merged yesterday, PR 20 a moment ago; PR 5 got no day of tokens.
  const merged = { 'feat/a': [pull(5, '2026-12-01'), { ...pull(10, '2026-12-19'), mergedAt: now - day }, { ...pull(20, '2026-12-20'), mergedAt: now - 1000 }] };
  const rework = { 10: { ci: 1, pushes: 2, retry: false }, 20: { ci: 0, pushes: 0, retry: false } };
  const { usage, reworkAsked } = pullUsage(dir, { clock, answers: merged, rework });
  const want = () => new Map([[keyOf(repo), { folder: repo, branches: new Map([['feat/a', '2026-12-20']]),
    days: new Map([['feat/a', new Set(['2026-12-18', '2026-12-20'])]]) }]]);
  usage.want(want());
  await usage.refresh();
  assert.deepEqual(reworkAsked, [{ numbers: [[10, 'feat/a'], [20, 'feat/a']], folder: repo }]);
  const known = usage.repo(keyOf(repo));
  assert.deepEqual(known.rework?.[10], { ci: 1, pushes: 2, checkedAt: now, final: true });
  assert.equal(known.rework?.[20].final, false, 'checks may still have been finishing');
  // Within the TTL nothing is asked; after it, only the PR that was not final.
  assert.equal(await usage.refresh(), false);
  clock.now += TTL;
  rework.error = new Error('HTTP 502');
  await usage.refresh();
  assert.deepEqual(reworkAsked.at(-1).numbers, [[20, 'feat/a']]);
  // A failure is kept as unknown, and asked again after the TTL.
  assert.deepEqual(known.rework?.[20], { ci: null, pushes: null, checkedAt: clock.now, final: false });
  assert.equal(known.status, 'ok', 'merged PRs are not affected');
  delete rework.error;
  clock.now += TTL;
  await usage.refresh();
  assert.equal(known.rework?.[20].final, now + 2 * TTL - merged['feat/a'][2].mergedAt >= SETTLE);
  // Saved with the merged PRs; that of a PR no branch has is dropped.
  known.rework['99'] = { ci: 0, pushes: 0, checkedAt: now, final: true };
  usage.save();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).repos[keyOf(repo)].rework;
  assert.deepEqual(Object.keys(saved), ['10', '20']);
  // Without pullRework (an older caller), nothing is asked.
  const plain = pullUsage(tempDir(t), { clock, answers: merged });
  plain.usage.want(want());
  await plain.usage.refresh();
  assert.equal(plain.usage.repo(keyOf(repo)).rework, undefined);
});
