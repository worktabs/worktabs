const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { createWorkPlaces } = require('../src/conversations/work-places');
const { wireHooks } = require('../src/conversations/hook-events');
const { EventEmitter } = require('node:events');
const { repoRoot } = require('../src/repos/worktrees');
const { git, makeRepo, tempDir } = require('./support');

const main = path.resolve('test-repos', 'repo');

function fixture({ cacheSize, repo = main, now } = {}) {
  const store = new ConversationStore(now && { now });
  const prompt = (tabId) => store.handle(tabId, { hook_event_name: 'UserPromptSubmit', session_id: 'chat', cwd: main, prompt: 'go' });
  prompt('tab');
  const asked = [];
  const answers = new Map();
  const added = [];
  const places = createWorkPlaces({
    store, cacheSize, added: (tab) => added.push(tab.id),
    repoRoot: (folder) => new Promise((resolve, reject) => {
      asked.push(folder);
      answers.set(folder, { resolve, reject });
    }),
  });
  const answer = async (folder, root) => {
    await new Promise(setImmediate);
    answers.get(folder).resolve(root);
  };
  const tab = { id: 'tab', folder: main, repo };
  const worked = (...folders) => places.worked(tab, 'chat', folders);
  const shown = () => store.displayRows('tab')[0]?.workFolders;
  return { store, prompt, asked, answers, answer, added, worked, shown };
}

test('lookups apply in the order of the tool calls, whatever order they answer in', async () => {
  const { answer, worked, shown, added, store } = fixture();
  const first = worked('/a/src');
  const second = worked('/b');
  await answer('/b', '/b');
  await new Promise(setImmediate);
  assert.equal(shown(), undefined);
  await answer('/a/src', '/a');
  await Promise.all([first, second]);
  assert.deepEqual(shown(), ['/b', '/a']);
  assert.deepEqual(added, ['tab', 'tab']);
  assert.equal(store.worksIn('chat', '/a'), true);
});

test('a root is asked for once, and a folder without one is asked again', async () => {
  const { answer, worked, asked, added } = fixture();
  const both = [worked('/a'), worked('/a')];
  await answer('/a', '/a');
  await Promise.all(both);
  await worked('/a');
  assert.deepEqual(asked, ['/a']);
  assert.deepEqual(added, ['tab']);
  for (let i = 0; i < 2; i++) {
    const miss = worked('/not-yet');
    await answer('/not-yet', null);
    await miss;
  }
  assert.deepEqual(asked, ['/a', '/not-yet', '/not-yet']);
});

test('a worktree made at a folder already worked in is found once the root is half a minute old', async () => {
  let time = 1000;
  const { answer, worked, asked, shown } = fixture({ now: () => time });
  const step = async (root) => {
    const done = worked('/repo/next');
    if (root) await answer('/repo/next', root);
    await done;
  };
  await step('/repo');
  time += 29999;
  await step(null);
  assert.deepEqual([asked.length, shown()], [1, ['/repo']]);
  time += 1;
  await step('/repo/next');
  assert.deepEqual([asked.length, shown()], [2, ['/repo/next', '/repo']]);
});

test('the oldest root gives way when the cache is full', async () => {
  const { answer, worked, asked } = fixture({ cacheSize: 1 });
  for (const folder of ['/a', '/b', '/a']) {
    const done = worked(folder);
    await answer(folder, folder);
    await done;
  }
  assert.deepEqual(asked, ['/a', '/b', '/a']);
});

test('the tab\'s own folder reloads nothing, and costs no git outside Git', async () => {
  const inside = fixture();
  const done = inside.worked(main);
  await inside.answer(main, main);
  await done;
  assert.deepEqual([inside.shown(), inside.added], [[main], []]);
  const outside = fixture({ repo: null });
  await outside.worked(main);
  assert.deepEqual(outside.asked, []);
});

test('a result is dropped when the conversation is gone or has moved to another tab, and a failure harms nothing', async () => {
  for (const gone of [(f) => f.store.clearTab('tab'), (f) => f.prompt('other')]) {
    const f = fixture();
    const pending = f.worked('/a');
    gone(f);
    await f.answer('/a', '/a');
    await pending;
    assert.equal(f.store.sessions.get('chat')?.worktrees, undefined);
  }
  const f = fixture();
  const failed = f.worked('/a');
  await new Promise(setImmediate);
  f.answers.get('/a').reject(new Error('no git'));
  await failed;
  const next = f.worked('/b');
  await f.answer('/b', '/b');
  await next;
  assert.deepEqual(f.shown(), ['/b']);
});

// The real store and hooks of a tab on `folder`, `worked` gets what the hooks report.
function wired(folder, worked) {
  const store = new ConversationStore();
  const hooks = new EventEmitter();
  wireHooks({
    hooks, tabs: new Map([['tab', { id: 'tab', folder, server: 'running' }]]), sessions: store,
    accountUsage: undefined, usagePolling: undefined, pushState: () => {}, onToolUsed: () => {}, helperRegistered: () => {},
    readTheme: () => {}, reveal: () => {}, exists: () => true,
    harness: { takeHook: () => {}, takeCodex: () => {}, takeTranscript: () => {} },
    workPlaces: { worked },
  });
  return { store, hooks };
}

test('a report of a turn that is over does not say where the conversation works', () => {
  const seen = [];
  const { hooks } = wired(main, (_tab, id, folders) => seen.push([id, ...folders]));
  const folder = (name) => path.join(main, name);
  const codex = (turnId, name, extra) => hooks.emit('codex', 'tab', { threadId: 't', turnId, state: 'working', conversation: true, cwd: folder(name), ...extra }, 'p');
  codex('old', 'a', { started: true });
  codex('new', 'b', { started: true });
  codex('old', 'c');
  assert.deepEqual(seen, [['codex:tab:t', folder('a')], ['codex:tab:t', folder('b')]]);
  seen.length = 0;
  const claude = (hook_event_name, prompt_id, name) => hooks.emit('hook', 'tab',
    { hook_event_name, prompt_id, session_id: 's', prompt: 'go', tool_name: 'Bash', tool_input: { command: 'make' }, cwd: folder(name) }, 'p');
  claude('UserPromptSubmit', 'old', 'a');
  claude('UserPromptSubmit', 'new', 'a');
  claude('PostToolUse', 'old', 'c');
  claude('PostToolUse', 'new', 'b');
  assert.deepEqual(seen, [['s', folder('b')]]);
});

test('a tool call that changes into a new worktree, nested or not, puts it on the conversation', async (t) => {
  const repo = makeRepo(tempDir(t));
  const nested = path.join(repo, '.claude', 'worktrees', 'task');
  const sibling = path.join(path.dirname(repo), 'repo-task');
  git(repo, 'worktree', 'add', '-q', '-b', 'nested', nested);
  git(repo, 'worktree', 'add', '-q', '-b', 'sibling', sibling);
  const pending = [];
  let places;
  const { store, hooks } = wired(repo, (...args) => pending.push(places.worked(...args)));
  places = createWorkPlaces({ repoRoot, store, added: () => {} });
  const hook = (hook_event_name, extra) => hooks.emit('hook', 'tab', { hook_event_name, session_id: 'chat', cwd: repo, ...extra });
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'cd ../repo-task && git status' } });
  await Promise.all(pending);
  hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(nested, 'README.md') } });
  await Promise.all(pending);
  const [row] = store.displayRows('tab');
  assert.deepEqual(row.workFolders.map((folder) => path.relative(path.dirname(repo), folder)),
    [path.join('repo', '.claude', 'worktrees', 'task'), 'repo-task']);
});
