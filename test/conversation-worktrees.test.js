const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');

const main = path.resolve('test-repos', 'repo');
const one = path.resolve('test-repos', 'repo-one');
const two = path.resolve('test-repos', 'repo-two');
const MINUTE = 60 * 1000;

function fixture() {
  const clock = { now: 1000000 };
  const store = new ConversationStore({ now: () => clock.now });
  store.handle('tab', { hook_event_name: 'UserPromptSubmit', session_id: 'chat', cwd: main, prompt: 'go' }, '1');
  const work = (folder, id = 'chat') => {
    clock.now += 1;
    return store.worked(id, folder, clock.now);
  };
  const shown = () => store.displayRows('tab')[0].workFolders;
  return { store, clock, work, shown };
}

test('the worktrees of a conversation show newest first, and going back to one does not reorder them', () => {
  const { store, work, shown } = fixture();
  assert.equal(shown(), undefined);
  const changes = [];
  store.on('change', (tab) => changes.push(tab));
  assert.equal(work(main), true);
  assert.equal(work(one), true);
  assert.equal(work(two), true);
  // The same folder in another spelling.
  assert.equal(work(one.toUpperCase() + path.sep), false);
  assert.deepEqual(shown(), [two, one, main]);
  assert.deepEqual(changes, ['tab', 'tab', 'tab']);
  assert.equal(store.conversations('tab')[0].cwd, main, 'the working folder is left alone');
});

test('a conversation works in the worktree it worked in last, or did so in the last ten minutes', () => {
  const { store, clock, work } = fixture();
  work(one);
  work(two);
  assert.equal(store.worksIn('chat', one), true, 'just now');
  clock.now += 11 * MINUTE;
  assert.equal(store.worksIn('chat', one), false);
  assert.equal(store.worksIn('chat', two), true, 'the last one');
  work(one);
  clock.now += 11 * MINUTE;
  assert.equal(store.worksIn('chat', one), true);
  assert.equal(store.worksIn('chat', two), false);
  assert.equal(store.worksIn('chat', main), false);
  assert.equal(store.worksIn('gone', one), false);
  work(path.join(two, 'vendor', 'lib'));
  assert.equal(store.worksIn('chat', two), true, 'in a repository inside it');
});

test('a Codex subagent\'s worktrees count for its parent\'s row', () => {
  const store = new ConversationStore({ now: () => 10 });
  const event = (threadId, extra) => store.handleCodex('tab', { threadId, state: 'working', conversation: true, cwd: main, ...extra }, '1');
  event('parent', {});
  event('child', { subagent: true, parentThreadId: 'parent' });
  store.worked('codex:tab:parent', one, 1);
  store.worked('codex:tab:child', two, 2);
  store.worked('codex:tab:child', one, 3);
  const [parent] = store.displayRows('tab');
  assert.deepEqual(parent.workFolders, [two, one]);
});

test('the worktrees survive a restart, keeping the twenty first worked in most recently', () => {
  const { store, clock, work } = fixture();
  for (let i = 0; i < 22; i++) work(`${one}-${i}`);
  const [saved] = store.history('tab');
  assert.equal(saved.worktrees.length, 20);
  const restored = new ConversationStore({ now: () => clock.now });
  restored.restoreHistory('tab', [JSON.parse(JSON.stringify(saved))]);
  assert.deepEqual(restored.displayRows('tab')[0].workFolders, store.displayRows('tab')[0].workFolders);
  assert.equal(restored.displayRows('tab')[0].workFolders[0], `${one}-21`);
});

test('a saved row\'s worktrees are checked, and an older file without them loads', () => {
  const store = new ConversationStore({ now: () => 100 });
  store.restoreHistory('tab', [{ sessionId: 'old', cwd: main }, { sessionId: 'bad', cwd: main, worktrees: 'nope' }, {
    sessionId: 'mixed', cwd: main, worktrees: [null, 1, { folder: 3, first: 1, last: 1 }, { folder: two, first: -1, last: 1 },
      { folder: two, first: 1.5, last: 2 }, { folder: 'x'.repeat(5000), first: 1, last: 1 }, { folder: one, first: 5, last: 10 ** 9 }],
  }]);
  assert.deepEqual(store.displayRows('tab').map((row) => row.workFolders), [undefined, undefined, [one]]);
  assert.equal(store.history('tab')[2].worktrees[0].last, 100);
});
