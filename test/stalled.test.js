const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');
const {
  DAY, FACTS_TTL, createPullMemo, createStalledFeed, lastTouch, readChanges, readWorktreeCounts, readWorktreeFacts, selectStalled, stalledDays, statusFiles,
} = require('../src/repos/stalled');
const stalledModel = require('../src/harness-view/stalled-model');
const { createVisualizer } = require('../src/window/visualizer');
const { createSettingsActions } = require('../src/window/settings-actions');
const { translator } = require('../src/i18n/translate');

const NOW = Date.UTC(2026, 11, 20, 12);
const daysAgo = (days) => NOW - days * DAY;
const runGit = (folder, args) => new Promise((resolve, reject) => {
  execFile('git', ['-C', folder, ...args], { encoding: 'utf8' }, (error, out) => (error ? reject(error) : resolve(out)));
});
const stat = (file) => fs.promises.stat(file);

test('the period is a whole number of days from 1 to 365, else 7', () => {
  assert.equal(stalledDays(14), 14);
  for (const value of [undefined, 0, 366, 2.5, '14', null]) assert.equal(stalledDays(value), 7);
});

test('git status entries count every change and keep the paths whose times can be read', () => {
  const modes = '100644 100644 100644';
  const out = [`1 .M N... ${modes} h1 h1 a.js`, `2 R. N... ${modes} h2 h2 R100 new.js`, 'old.js', `1 .D N... ${modes} h3 h3 gone.js`,
    '? notes/', '? D x.js', `1 A. N... ${modes} h0 h4 b c.js`, `1 MM N... ${modes} h5 h6 two parts.js`,
    `u UU N... 100644 ${modes} h7 h8 h9 both.js`, ''].join('\0');
  assert.deepEqual(statusFiles(out), { count: 8, files: ['a.js', 'new.js', 'notes/', 'D x.js', 'b c.js', 'two parts.js', 'both.js'],
    deleted: ['gone.js'], staged: ['h6 two parts.js'] });
  assert.deepEqual(statusFiles(''), { count: 0, files: [], deleted: [], staged: [] });
});

test('times are read where the worktree is: here, in WSL or on an SSH host', async () => {
  const asked = [];
  const deps = { git: async () => '1 .M N... 100644 100644 100644 h1 h1 src/a.js\0', stat: async (file) => { asked.push(file); return { mtimeMs: 5 }; } };
  for (const folder of ['ssh://server/home/me/repo', '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo', path.join('work', 'repo')]) {
    assert.equal((await readChanges(folder, deps)).changeAt, 5);
  }
  assert.deepEqual(asked, ['ssh://server/home/me/repo/src/a.js', '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo\\src\\a.js', path.join('work', 'repo', 'src', 'a.js')]);
});

test('content staged without touching the file shows, and staging the file as it is does not', async (t) => {
  const dir = tempDir(t);
  const repo = makeRepo(dir);
  const read = () => readChanges(repo, { git: runGit, stat });
  fs.writeFileSync(path.join(repo, 'README.md'), 'reviewed\n');
  const reviewed = await read();
  git(repo, 'add', 'README.md');
  assert.deepEqual(await read(), reviewed);
  const other = path.join(dir, 'other.txt');
  fs.writeFileSync(other, 'not reviewed\n');
  const blob = git(repo, 'hash-object', '-w', other).trim();
  git(repo, 'update-index', '--cacheinfo', `100644,${blob},README.md`);
  assert.deepEqual(await read(), { ...reviewed, staged: [`${blob} README.md`] });
});

test('background reads leave the index alone, so a git command of the user can lock it (#776)', async (t) => {
  const repo = makeRepo(tempDir(t));
  // A file with a new time and the same content makes git status write the index, if it may.
  const later = new Date(Date.now() + 60 * 1000);
  fs.utimesSync(path.join(repo, 'README.md'), later, later);
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
  const index = path.join(repo, '.git', 'index');
  const before = fs.readFileSync(index);
  assert.deepEqual((await readChanges(repo, { git: runGit, stat })).files, ['new.txt']);
  assert.equal((await readWorktreeFacts(repo, { git: runGit, stat })).uncommitted, 1);
  assert.equal((await readWorktreeCounts(repo, runGit)).uncommitted, 1);
  assert.deepEqual(fs.readFileSync(index), before);
});

test('a worktree\'s facts come from git and the times of its changed files', async (t) => {
  const dir = tempDir(t);
  const repo = makeRepo(dir);
  const folder = path.join(dir, 'repo-topic');
  git(repo, 'worktree', 'add', '-q', '-b', 'topic', folder);
  git(folder, 'commit', '-q', '--allow-empty', '-m', 'second');
  const changed = path.join(folder, 'README.md');
  fs.writeFileSync(changed, 'changed\n');
  const when = new Date(Date.UTC(2026, 0, 2));
  fs.utimesSync(changed, when, when);
  // A file edited in an old untracked folder counts with its own time.
  const notes = path.join(folder, 'notes');
  fs.mkdirSync(notes);
  fs.writeFileSync(path.join(notes, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(notes, 'b.txt'), 'b\n');
  const older = new Date(Date.UTC(2025, 0, 1));
  fs.utimesSync(path.join(notes, 'a.txt'), older, older);
  fs.utimesSync(path.join(notes, 'b.txt'), when, when);
  fs.utimesSync(notes, older, older);
  const facts = await readWorktreeFacts(folder, { git: runGit, stat });
  assert.equal(facts.uncommitted, 3);
  assert.equal(facts.changeAt, when.getTime());
  assert.ok(Math.abs(facts.commitAt - Date.now()) < 60 * 60 * 1000);
  // Without a remote nothing could have been pushed.
  assert.equal(facts.unpushed, null);
  assert.deepEqual(await readWorktreeCounts(folder, runGit), { uncommitted: 3, unpushed: null });

  const remote = path.join(dir, 'remote.git');
  git(dir, 'init', '-q', '--bare', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  const pushed = await readWorktreeFacts(folder, { git: runGit, stat });
  assert.equal(pushed.unpushed, 1);
  // Projects counts staged and unstaged edits to one file once, even on a branch with no upstream.
  git(folder, 'add', 'README.md');
  fs.appendFileSync(changed, 'more');
  assert.deepEqual(await readWorktreeCounts(folder, runGit), { uncommitted: 3, unpushed: 1 });
  assert.deepEqual(await readWorktreeCounts(repo, runGit), { uncommitted: 0, unpushed: 0 });
  git(folder, 'push', '-q', 'origin', 'HEAD:other');
  assert.deepEqual(await readWorktreeCounts(folder, runGit), { uncommitted: 3, unpushed: 0 });
  // A clean worktree has no change time.
  const clean = await readWorktreeFacts(repo, { git: runGit, stat });
  assert.deepEqual([clean.uncommitted, clean.changeAt, clean.unpushed], [0, 0, 0]);
});

test('the last touch is the latest of the last prompt, commit and file change', () => {
  assert.deepEqual(lastTouch(5, null), { at: 5, by: 'prompt' });
  assert.deepEqual(lastTouch(5, { commitAt: 9, changeAt: 7, uncommitted: 0, unpushed: 0 }), { at: 9, by: 'commit' });
  assert.deepEqual(lastTouch(5, { commitAt: 3, changeAt: 8, uncommitted: 1, unpushed: 0 }), { at: 8, by: 'change' });
  assert.deepEqual(lastTouch(0, undefined), { at: 0, by: 'prompt' });
});

// Repository /r with worktrees a (old), b (recent), c (the active tab's), and its main worktree.
function scene() {
  const repo = path.resolve('/r');
  const at = (name) => path.join(path.resolve('/w'), name);
  const worktrees = [
    { folder: repo, repo, branch: 'main', main: true },
    { folder: at('a'), repo, branch: 'feat/a', main: false },
    { folder: at('b'), repo, branch: 'feat/b', main: false },
    { folder: at('c'), repo, branch: 'feat/c', main: false },
    { folder: at('x'), repo: path.resolve('/other'), branch: 'feat/x', main: false },
    { folder: at('d'), repo, branch: 'feat/d', main: false },
  ];
  const facts = new Map([
    [at('a'), { commitAt: daysAgo(12), changeAt: daysAgo(9), uncommitted: 3, unpushed: 0 }],
    [at('b'), { commitAt: daysAgo(2), changeAt: 0, uncommitted: 0, unpushed: 1 }],
    [at('c'), { commitAt: daysAgo(30), changeAt: 0, uncommitted: 0, unpushed: 0 }],
    [at('x'), { commitAt: daysAgo(40), changeAt: 0, uncommitted: 0, unpushed: 0 }],
    [at('d'), { commitAt: daysAgo(60), changeAt: 0, uncommitted: 0, unpushed: 0 }],
    [repo, { commitAt: daysAgo(50), changeAt: 0, uncommitted: 0, unpushed: 0 }],
  ]);
  const card = (key, extra) => ({ key, repo: 'r', branch: 'feat/a', provider: 'claude', title: key, state: 'idle', sameRepo: true, lastPromptAt: daysAgo(20), ...extra });
  const conversations = [
    { card: card('old'), tabId: 't1', sessionId: 's1', folder: at('a'), repo },
    // Busy conversations, and so their worktree d, are left out.
    { card: card('busy', { state: 'working', branch: 'feat/d' }), tabId: 't5', sessionId: 's2', folder: at('d'), repo },
    { card: card('asking', { state: 'waiting', branch: 'feat/d' }), tabId: 't5', sessionId: 's3', folder: at('d'), repo },
    { card: card('terminal', { branch: 'feat/d' }), tabId: 't5', sessionId: 's4', folder: at('d'), repo, background: true },
    { card: card('primary', { branch: 'main' }), tabId: 't0', sessionId: 's5', folder: repo, repo },
    { card: card('here', { branch: 'feat/c' }), tabId: 't2', sessionId: 's6', folder: at('c'), repo },
    { card: card('fresh', { branch: 'feat/b', lastPromptAt: daysAgo(30) }), tabId: 't3', sessionId: 's7', folder: at('b'), repo },
    { card: card('loose', { repo: 'notes', branch: '', lastPromptAt: daysAgo(8), sameRepo: false }), tabId: 't4', sessionId: 's8', folder: path.resolve('/notes'), repo: null },
  ];
  return { repo, at, worktrees, facts, conversations, active: { folder: at('c'), repo } };
}

test('stalled items leave out the main and current worktrees, busy conversations and recent touches', () => {
  const { repo, at, worktrees, facts, conversations, active } = scene();
  const pulls = createPullMemo();
  pulls.remember(repo, ['feat/a', 'feat/b'], { pulls: { 'feat/a': { number: 431, state: 'open', title: 'x' } } });
  const items = selectStalled({ now: NOW, days: 7, active, worktrees, conversations, facts: (folder) => facts.get(folder), pull: pulls.pull });
  assert.deepEqual(items.map((item) => [item.kind, item.key]), [
    ['conversation', 'loose'], ['worktree', at('a')], ['conversation', 'old'], ['worktree', at('x')],
  ]);
  const [loose, worktree, old, other] = items;
  // A worktree counts its newest file change; its conversation counts it too.
  assert.deepEqual([worktree.at, worktree.by, worktree.name, worktree.repoName, worktree.sameRepo], [daysAgo(9), 'change', 'feat/a', 'r', true]);
  assert.deepEqual(worktree.holds, { uncommitted: 3, unpushed: 0, pull: { number: 431, state: 'open' } });
  assert.deepEqual([old.at, old.by, old.holds.pull], [daysAgo(9), 'change', { number: 431, state: 'open' }]);
  // A folder outside git goes by its last prompt alone and holds nothing known.
  assert.deepEqual([loose.by, loose.holds], ['prompt', null]);
  assert.equal(other.sameRepo, false);
  // A branch without a pull request read, or never read, has none.
  assert.equal(pulls.pull(repo, 'feat/b'), null);
  assert.equal(pulls.pull(repo, 'feat/z'), undefined);

  // A longer period lists fewer; a worktree that is touched by a prompt is not stalled.
  const longer = selectStalled({ now: NOW, days: 10, active, worktrees, conversations, facts: (folder) => facts.get(folder), pull: () => undefined });
  assert.deepEqual(longer.map((item) => item.key), [at('x')]);
  const prompted = conversations.map((entry) => (entry.card.key === 'old' ? { ...entry, card: { ...entry.card, lastPromptAt: daysAgo(1) } } : entry));
  const touched = selectStalled({ now: NOW, days: 7, active, worktrees, conversations: prompted, facts: (folder) => facts.get(folder), pull: () => undefined });
  assert.ok(!touched.some((item) => item.key === at('a')));
  // A worktree not read is not listed.
  const unread = selectStalled({ now: NOW, days: 7, active, worktrees, conversations: [], facts: () => undefined, pull: () => undefined });
  assert.deepEqual(unread, []);
});

test('the card shows the items of the scope and the chips of what each one holds', () => {
  const items = [{ key: 'a', sameRepo: true }, { key: 'b', sameRepo: false, current: true }];
  assert.deepEqual(stalledModel.visible(items, 'all').map((item) => item.key), ['a', 'b']);
  assert.deepEqual(stalledModel.visible(items, 'repo').map((item) => item.key), ['a']);
  assert.deepEqual(stalledModel.visible(items, 'worktree').map((item) => item.key), ['b']);
  assert.equal(stalledModel.ageDays(daysAgo(9) - 1000, NOW), 9);

  const { chips, chipText } = stalledModel;
  assert.deepEqual(chips(null), []);
  assert.deepEqual(chips({ uncommitted: 3, unpushed: 2, pull: { number: 431, state: 'open' } }),
    [{ kind: 'uncommitted', count: 3 }, { kind: 'unpushed', count: 2 }, { kind: 'pull', number: 431, state: 'open' }]);
  assert.deepEqual(chips({ uncommitted: 0, unpushed: 0, pull: null }), [{ kind: 'clean' }]);
  // Without a remote, "nothing left" is not known.
  assert.deepEqual(chips({ uncommitted: 0, unpushed: null, pull: null }), []);
  assert.deepEqual(chips({ uncommitted: 0, unpushed: 0, pull: { number: 9, state: 'merged' } }), [{ kind: 'pull', number: 9, state: 'merged' }]);

  const en = translator();
  assert.equal(chipText({ kind: 'uncommitted', count: 1 }, en), '1 uncommitted file');
  assert.equal(chipText({ kind: 'unpushed', count: 5 }, en), '5 unpushed commits');
  assert.equal(chipText({ kind: 'pull', number: 431, state: 'draft' }, en), 'PR #431 draft');
  assert.equal(chipText({ kind: 'clean' }, en), 'Nothing left behind');
  const ja = translator(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'i18n', 'ja.json'), 'utf8')));
  assert.equal(chipText({ kind: 'uncommitted', count: 3 }, ja), '未コミット 3 ファイル');
  assert.equal(chipText({ kind: 'pull', number: 431, state: 'open' }, ja), 'PR #431 オープン');
});

function feedSetup(overrides = {}) {
  const { at, worktrees, facts, conversations, active } = scene();
  const calls = [];
  let now = NOW;
  const reads = [];
  const feed = createStalledFeed({
    days: () => 7, worktrees: () => worktrees, conversations: () => conversations,
    readFacts: async (folder) => {
      reads.push(folder);
      if (!facts.has(folder)) throw new Error('not a worktree');
      return facts.get(folder);
    },
    canRead: () => true, pull: () => undefined,
    openTab: (folder) => calls.push(['open', folder]),
    confirmRemoveWorktree: async (folder, repo) => { calls.push(['confirmRemove', folder, repo]); },
    archiveSession: (tabId, sessionId) => calls.push(['archive', tabId, sessionId]),
    openPull: (repo, number) => calls.push(['pull', repo, number]),
    openSettings: () => calls.push(['settings']),
    now: () => now,
    ...overrides,
  });
  return { feed, calls, reads, at, active, conversations, advance: (ms) => { now += ms; } };
}

test('the feed reads each worktree once per few minutes, and never where it cannot', async () => {
  const { feed, reads, at, active, advance } = feedSetup();
  const first = await feed.data(active);
  assert.equal(first.days, 7);
  assert.ok(first.items.length > 0);
  // The main worktree is not read; the active tab's is, as the active tab may change.
  assert.ok(!reads.includes(path.resolve('/r')));
  assert.ok(reads.includes(at('c')));
  const count = reads.length;
  await feed.data(active);
  assert.equal(reads.length, count);
  advance(FACTS_TTL);
  await feed.data(active);
  assert.equal(reads.length, count * 2);

  // Unread worktrees are not listed; their conversations go by their last prompt, with no chips.
  const none = feedSetup({ canRead: () => false });
  const items = (await none.feed.data(none.active)).items;
  assert.deepEqual(items.map((item) => [item.key, item.holds]), [['loose', null], ['old', null], ['fresh', null]]);
  assert.deepEqual(none.reads, []);
});

test('the card\'s actions go through the existing paths, for listed items only', async () => {
  const { feed, calls, at, active, conversations } = feedSetup();
  // Nothing is listed before the first read.
  await feed.command({ type: 'stalled-remove', key: at('a') }, active);
  assert.deepEqual(calls, []);
  await feed.data(active);
  await feed.command({ type: 'stalled-remove', key: at('a') }, active);
  await feed.command({ type: 'stalled-remove', key: at('b') }, active);
  await feed.command({ type: 'stalled-remove', key: 'old' }, active);
  await feed.command({ type: 'stalled-open', key: at('a') }, active);
  await feed.command({ type: 'stalled-archive', key: 'old' }, active);
  await feed.command({ type: 'stalled-archive', key: 'busy' }, active);
  await feed.command({ type: 'stalled-archive', key: at('a') }, active);
  await feed.command({ type: 'stalled-settings' }, active);
  assert.deepEqual(calls, [
    // Removal is only asked for, through its confirmation.
    ['confirmRemove', at('a'), path.resolve('/r')],
    ['open', at('a')],
    ['archive', 't1', 's1'],
    ['settings'],
  ]);
  // A conversation that started working since the list was read is not archived.
  calls.length = 0;
  const old = conversations.find((entry) => entry.card.key === 'old');
  old.card.state = 'working';
  await feed.command({ type: 'stalled-archive', key: 'old' }, active);
  old.card.state = 'idle';
  old.background = true;
  await feed.command({ type: 'stalled-archive', key: 'old' }, active);
  assert.deepEqual(calls, []);
});

test('the stalled scope can include another open worktree and still protects the active one', async () => {
  const { feed, calls, at, active } = feedSetup();
  const target = { folder: at('a'), repo: active.repo };
  const otherRepo = { folder: at('x'), repo: path.resolve('/other') };
  const { items } = await feed.data(active, target);
  assert.deepEqual(stalledModel.visible(items, 'worktree').map((item) => item.key), [at('a'), 'old']);
  assert.ok(!items.some((item) => item.folder === active.folder));
  const { items: otherItems } = await feed.data(active, otherRepo);
  assert.deepEqual(stalledModel.visible(otherItems, 'repo').map((item) => item.key), [at('x')]);
  await feed.command({ type: 'stalled-remove', key: at('a') }, active, otherRepo, 'repo');
  await feed.command({ type: 'stalled-remove', key: at('a') }, target, target, 'worktree');
  await feed.command({ type: 'stalled-archive', key: 'old' }, target, target, 'all');
  assert.deepEqual(calls, [], 'stale actions cannot target an active worktree or a different scope');
  await feed.command({ type: 'stalled-remove', key: at('a') }, active, target, 'worktree');
  assert.deepEqual(calls, [['confirmRemove', at('a'), active.repo]]);
});

test('a pull request chip opens the pull request of a listed item', async () => {
  const pulls = createPullMemo();
  pulls.remember(path.resolve('/r'), ['feat/a'], { pulls: { 'feat/a': { number: 431, state: 'open' } } });
  const { feed, calls, at, active } = feedSetup({ pull: pulls.pull });
  await feed.data(active);
  await feed.command({ type: 'stalled-pull', key: at('a') }, active);
  await feed.command({ type: 'stalled-pull', key: at('x') }, active);
  assert.deepEqual(calls, [['pull', path.resolve('/r'), 431]]);
});

test('the Dashboard asks for the stalled list and sends it again after an action', async () => {
  const events = [];
  const commands = [];
  let version = 0;
  const graph = createVisualizer({
    prepareWeb: async () => null, startWeb: () => null, send: (...args) => events.push(args),
    stalled: {
      data: async (tab) => ({ tab: tab.id, version: ++version }),
      command: async (message, tab) => { commands.push([message.type, tab.id]); },
    },
  });
  await graph.command({ type: 'stalled' });
  assert.deepEqual(events, [], 'hidden');
  graph.sync({ id: 'a' }, true);
  await graph.command({ type: 'stalled' });
  await graph.command({ type: 'stalled-archive', key: 'k' });
  assert.deepEqual(commands, [['stalled-archive', 'a']]);
  assert.deepEqual(events, [['stalled', { tab: 'a', version: 1 }], ['stalled', { tab: 'a', version: 2 }]]);
  graph.sync({ id: 'b' }, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.at(-1), ['stalled', { tab: 'b', version: 3 }]);
  await graph.refreshStalled();
  assert.deepEqual(events.at(-1), ['stalled', { tab: 'b', version: 4 }]);
});

test('Settings saves the stalled period and refreshes the Dashboard', async () => {
  const calls = [];
  const config = { agents: ['claude'], defaultAgent: 'claude', codexApprovalMode: 'manual', stalledDays: 7, file: '/cfg/config.json' };
  const actions = createSettingsActions({
    config, saveConfig: (_c, keys) => calls.push(['save', keys]), tabs: new Map(), servers: () => null, wslServers: new Map(),
    managedSettings: () => ({}), extensionSpecs: () => [], helperExtensions: () => [], refreshResolvedExtensions: () => {},
    usagePolling: { refresh: () => {} }, pushState: () => {}, messageBox: () => {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    openPath: async () => '', repositories: {}, refreshRepos: () => {}, repoRoot: async () => null,
    rememberCandidate: () => null, readVsix: () => null, localExtensions: () => [],
    dashboardChanged: () => calls.push(['dashboard']), schedule: () => {},
  });
  const same = { agents: ['claude'], defaultAgent: 'claude', codexApprovalMode: 'manual' };
  await actions.saveSettings({ ...same, stalledDays: 14 });
  assert.equal(config.stalledDays, 14);
  assert.deepEqual(calls, [['save', ['stalledDays']], ['dashboard']]);
  calls.length = 0;
  await actions.saveSettings({ ...same, stalledDays: 14 });
  assert.deepEqual(calls, [['save', []]]);
});

test('Settings saves outbound recording for the tabs started from then on', async () => {
  const calls = [];
  const config = { agents: ['claude'], defaultAgent: 'claude', branchAgent: 'default', codexApprovalMode: 'manual', stalledDays: 7, outboundRecording: false, file: '/cfg/config.json' };
  const actions = createSettingsActions({
    config, saveConfig: (_c, keys) => calls.push(keys), tabs: new Map(), servers: () => null, wslServers: new Map(),
    managedSettings: () => ({}), extensionSpecs: () => [], helperExtensions: () => [], refreshResolvedExtensions: () => {},
    usagePolling: { refresh: () => {} }, pushState: () => {}, messageBox: () => {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    openPath: async () => '', repositories: {}, refreshRepos: () => {}, repoRoot: async () => null,
    rememberCandidate: () => null, readVsix: () => null, localExtensions: () => [], schedule: () => {},
    outboundChanged: () => calls.push('security view'),
  });
  const same = { agents: ['claude'], defaultAgent: 'claude', branchAgent: 'default', codexApprovalMode: 'manual' };
  await actions.saveSettings({ ...same, outboundRecording: true });
  assert.equal(config.outboundRecording, true);
  await actions.saveSettings({ ...same, outboundRecording: 'no' });
  await actions.saveSettings({ ...same });
  assert.equal(config.outboundRecording, true, 'only a boolean changes it');
  await actions.saveSettings({ ...same, outboundRecording: false });
  assert.equal(config.outboundRecording, false);
  // The Security view is told each time, since it says whether tabs are recorded.
  assert.deepEqual(calls, [['outboundRecording'], 'security view', [], [], ['outboundRecording'], 'security view']);
});
