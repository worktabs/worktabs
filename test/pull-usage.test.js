const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./support');
const { createGithubClient } = require('../src/repos/github-client');
const { mergedPullsQuery, readMergedPulls } = require('../src/repos/github-queries');
const { PullUsage, ghStatus, pullOf, FILE, TTL } = require('../src/usage/pull-usage');
const { pullRows, usageData, keyOf } = require('../src/usage/usage-view');
const { TokenUsage, dayOf } = require('../src/usage/token-usage');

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

// A PullUsage over a fake GitHub that records what it was asked.
function pullUsage(dir, { clock = { now }, answers = {}, remote = async () => ({ url: 'https://github.com/o/app', slug: 'o/app' }) } = {}) {
  const asked = [];
  const usage = new PullUsage({
    dataDir: dir, now: () => clock.now, remote,
    mergedPulls: async (target, branches, options) => {
      asked.push({ target, branches, folder: options.folder });
      if (answers.error) throw answers.error;
      return new Map(branches.map((branch) => [branch, { pulls: answers[branch] || [], since: null }]));
    },
  });
  return { usage, asked };
}

const wanted = (branches) => new Map([[keyOf(repo), { folder: repo, branches: new Map(Object.entries(branches)) }]]);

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

test('PR rows attribute tokens through the branch, also of removed worktrees, and keep the rest apart', async (t) => {
  const { usage } = pullUsage(tempDir(t), { answers: { 'feat/a': [pull(10, '2026-12-05', 'First'), pull(20, '2026-12-15', 'Second')] } });
  const counts = (n) => ({ claude: { m: [n, 0, 0, 0, 1] }, codex: { g: [0, n, 0, 0, 1] } });
  const days = {
    '2026-12-04': { [removed]: { 'feat/a': counts(1) } },
    '2026-12-10': { [repo]: { 'feat/a': counts(2), '': counts(3) } },
    '2026-12-18': { [repo]: { 'feat/a': counts(4) }, [other]: { main: counts(5) } },
  };
  // The removed worktree is placed by what was saved when it existed.
  const places = new Map([[removed, { repo, worktree: removed }], [repo, { repo, worktree: repo }]]);
  const active = { repo, folder: repo };
  const before = pullRows(days, places, active, usage);
  assert.deepEqual(before.list, []);
  assert.deepEqual(before.rows.map((row) => [row[3], row[4]]), [[-1, 2], [-1, 10], [-1, 8], [-1, 10]]);
  assert.deepEqual([...usage.wanted.get(keyOf(repo)).branches], [['feat/a', '2026-12-18']]);
  assert.equal(usage.wanted.has(keyOf(other)), false, 'a folder outside any repository is not asked about');
  await usage.refresh();
  const data = pullRows(days, places, active, usage);
  assert.deepEqual(data.repos, ['app']);
  assert.deepEqual(data.list, [
    { key: `${keyOf(repo)}#10`, repo: 0, number: 10, title: 'First', merged: '2026-12-05' },
    { key: `${keyOf(repo)}#20`, repo: 0, number: 20, title: 'Second', merged: '2026-12-15' },
  ]);
  assert.deepEqual(data.rows, [
    ['2026-12-04', 0, 1, 0, 2],
    ['2026-12-10', 0, 3, 1, 4],
    ['2026-12-10', 0, 3, -1, 6],
    // After the last merge: no pull request yet.
    ['2026-12-18', 0, 3, -1, 8],
    ['2026-12-18', -1, 0, -1, 10],
  ]);
  assert.deepEqual(data.status, [{ repo: 0, status: 'ok', checkedAt: now }]);
  assert.deepEqual(usage.shown.get(`${keyOf(repo)}#20`), { folder: repo, number: 20 });
});

test('usageData sends the PR rows with the usage', async (t) => {
  const dir = tempDir(t);
  const tokens = new TokenUsage({ dataDir: dir, sources: () => [], now: () => now });
  tokens.state.days[dayOf(now)] = { [repo]: { 'feat/a': { claude: { m: [1, 2, 3, 4, 1] } } } };
  const { usage } = pullUsage(dir);
  const data = await usageData(tokens, { known: [{ folder: repo, repo }], active: { repo, folder: repo }, pulls: usage });
  assert.deepEqual(data.pulls.rows, [[dayOf(now), 0, 3, -1, 10]]);
  assert.equal(data.pulls.asking, false);
  assert.deepEqual([...usage.wanted.keys()], [keyOf(repo)]);
  assert.equal((await usageData(tokens, { known: [], active: null })).pulls, undefined);
});
