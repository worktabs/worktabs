const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { harnessViewData, harnessRepos, hookSince, recordedRepos, repoLabel } = require('../src/harness/harness-view-data');
const model = require('../src/harness-view/model');
const { buildHarness, skillUse } = model;
const { createCommandRunner } = require('../src/commands');
const { git, inZone, makeRepo, tempDir } = require('./support');

test('the picker keeps recorded repositories first and includes unopened ones without a record', () => {
  const first = { repo: '/owner/one', label: 'owner/one', last: '2026-01-01' };
  assert.deepEqual(harnessRepos([first], [null, '/owner/one', '/owner/two', '/owner/two']), [
    first, { repo: '/owner/two', label: 'owner/two' },
  ]);
});

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('a repository is named by its last two folders', () => {
  assert.equal(repoLabel(path.join('C:', 'ghq', 'github.com', 'acme', 'app')), 'acme/app');
  assert.equal(repoLabel('\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\github.com\\acme\\app'), 'acme/app');
  assert.equal(repoLabel('/app'), 'app');
});

test('a hook dates from the commit that added it, else from when its file changed', async () => {
  const design = { nodes: [
    { id: 'hook:Stop\tnode a.js', lane: 'hooks', scope: 'repo', command: 'node a.js' },
    { id: 'hook:Stop\tnode b.js', lane: 'hooks', scope: 'local', command: 'node b.js' },
    { id: 'hook:Stop\tnode c.js', lane: 'hooks', scope: 'user', command: 'node c.js' },
    { id: 'skill:x', lane: 'skills', scope: 'repo', name: 'x' },
  ] };
  const asked = [];
  const runGit = async (folder, args) => {
    asked.push(args);
    return args.includes('-Snode a.js') ? '2026-11-20\n2026-12-01\n' : '';
  };
  const stat = async (file) => {
    if (file.endsWith('settings.local.json')) return { mtime: new Date(2026, 11, 5, 23, 30) };
    throw new Error('ENOENT');
  };
  const since = await hookSince('/repo', design, { runGit, stat });
  assert.deepEqual(since, { 'hook:Stop\tnode a.js': '2026-11-20', 'hook:Stop\tnode b.js': '2026-12-05' });
  assert.deepEqual(asked.map((args) => args.at(-1)), ['.claude/settings.json', '.claude/settings.local.json'], 'the user\'s hooks are not in the repository');
  // git that fails and a file that cannot be read leave the hook without a day.
  assert.deepEqual(await hookSince('/repo', design, { runGit: async () => { throw new Error('no git'); }, stat: async () => { throw new Error('gone'); } }), {});
});

for (const [zone, changed, clock, day] of [
  ['Asia/Tokyo', '2026-12-31T15:30:00Z', 'Jan 01 2027 00:30:00 GMT+0900', '2027-01-01'],
  ['America/New_York', '2027-01-01T04:30:00Z', 'Dec 31 2026 23:30:00 GMT-0500', '2026-12-31'],
]) {
  test(`a hook's file changed and a commit made at ${changed} are dated ${day} in ${zone}`, async (t) => {
    inZone(t, zone);
    const time = Date.parse(changed);
    assert.ok(new Date(time).toString().includes(clock));
    const repo = tempDir(t);
    write(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node a.js' }] }] } }));
    const data = await harnessViewData({
      repo, home: path.join(repo, 'home'), record: { version: 1, repo, days: {} }, stat: async () => ({ mtime: new Date(time) }),
      runGit: async (_folder, args) => args.includes('--format=%h %ct') ? `abc1234 ${time / 1000}\n` : '',
    });
    assert.deepEqual(Object.values(data.hookSince), [day]);
    assert.deepEqual(data.changes, [{ sha: 'abc1234', day }]);
  });
}

test('the repositories with a record come newest first, and broken records are left out', async (t) => {
  const dir = tempDir(t);
  assert.deepEqual(await recordedRepos(path.join(dir, 'missing')), []);
  const record = (id, repo, days) => write(path.join(dir, 'repos', id, 'harness.json'), JSON.stringify({ version: 1, repo, days }));
  record('r1', path.join(dir, 'acme', 'old'), { '2026-11-01': {} });
  record('r2', path.join(dir, 'acme', 'new'), { '2026-11-01': {}, '2026-12-10': {} });
  record('r3', path.join(dir, 'acme', 'empty'), {});
  write(path.join(dir, 'repos', 'r4', 'harness.json'), '{ broken');
  fs.mkdirSync(path.join(dir, 'repos', 'r5'));
  assert.deepEqual(await recordedRepos(dir), [
    { repo: path.join(dir, 'acme', 'new'), label: 'acme/new', last: '2026-12-10' },
    { repo: path.join(dir, 'acme', 'old'), label: 'acme/old', last: '2026-11-01' },
  ]);
});

test('the view gets the record, the design read now, and the days the hooks were added', async (t) => {
  const dir = tempDir(t);
  const repo = makeRepo(dir);
  const home = path.join(dir, 'home');
  write(path.join(repo, 'CLAUDE.md'), 'Notes.\n');
  // Quotes and backslashes are escaped in the file: the commit is found all the same.
  const command = 'node "$CLAUDE_PROJECT_DIR"/hooks/check.js C:\\tmp';
  write(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'hooks');
  // A day of its own for the file, which a command not found would fall back to.
  const old = new Date(2020, 0, 2, 12);
  fs.utimesSync(path.join(repo, '.claude', 'settings.json'), old, old);
  const record = { version: 1, repo, days: {} };
  const { runGit } = createCommandRunner();
  const data = await harnessViewData({ repo, record, home, runGit });
  assert.equal(data.repo, repo);
  assert.equal(data.record, record);
  assert.ok(data.design.nodes.some((n) => n.id === 'ctx:CLAUDE.md'));
  const hook = data.design.nodes.find((n) => n.lane === 'hooks');
  assert.equal(hook.command, command);
  const committed = git(repo, 'log', '-1', '--format=%cs').trim();
  assert.equal(data.hookSince[hook.id], committed);
  assert.deepEqual(data.changes, [{ sha: git(repo, 'rev-parse', '--short', 'HEAD').trim(), day: committed }]);
});

test('the report excludes old and mixed Claude days once without changing saved counts or Codex', async (t) => {
  const repo = tempDir(t);
  const now = new Date(2026, 11, 14, 12).getTime();
  const record = {
    rebuilt: { until: new Date(2026, 11, 10, 11).toISOString() },
    days: {
      '2026-12-09': { sessions: 10, turns: 22 },
      '2026-12-10': { sessions: 3, turns: 9, skills: { deploy: 4 }, agents: { review: 2 } },
      '2026-12-12': { sessions: 1, turns: 2, tools: { Read: 3 }, skills: { deploy: 1 } },
    },
    codexDays: { '2026-12-10': { turns: 5 } },
  };
  const original = structuredClone(record);
  const options = { repo, home: repo, record, runGit: async () => '' };
  const data = await harnessViewData(options);
  assert.deepEqual(data.excludedDays.sort(), ['2026-12-09', '2026-12-10']);
  assert.equal(data.record.rebuilt, undefined);
  const view = buildHarness(data, 7, now);
  assert.deepEqual(view.period.recorded, ['2026-12-12']);
  assert.deepEqual(view.totals, { sessions: 1, turns: 2, tools: 3 });
  assert.equal(view.lanes.commands.length, 0);
  assert.equal(skillUse(data.record, { name: 'deploy' }, 30, now).count, 1);
  assert.equal(model.activity(data.record, ['2026-12-10'], 'codex', [], data.agents).turns, 5);
  const comparison = model.aroundChange(data.record, '2026-12-11', now, 'all', [], data.agents);
  assert.equal(comparison.before.turns, 5);
  assert.equal(comparison.after.turns, 2);
  assert.deepEqual(record, original);

  record.rebuilt.until = new Date(2026, 11, 10).toISOString();
  assert.deepEqual((await harnessViewData(options)).excludedDays, ['2026-12-09']);
  record.rebuilt.until = 'invalid';
  assert.deepEqual((await harnessViewData(options)).excludedDays, []);
});
