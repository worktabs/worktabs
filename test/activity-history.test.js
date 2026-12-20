const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { ActivityHistory, MAX_ROWS, MAX_INTERVALS, WINDOW_MS } = require('../src/conversations/activity-history');
const { sessionOverview } = require('../src/window/session-overview');

const minute = 60000;
function fixture() {
  let now = 0;
  const store = new ConversationStore({ now: () => now });
  const set = (time) => { now = time * minute; };
  const rows = (tab = 'a') => store.displayRows(tab, { timeline: true });
  const claude = (time, hook_event_name, extra = {}) => {
    set(time);
    store.handle('a', { session_id: 'chat', hook_event_name, ...extra }, '1');
  };
  const codex = (time, threadId, state, extra = {}, tab = 'a') => {
    set(time);
    store.handleCodex(tab, { threadId, state, conversation: true, ...extra }, '2');
  };
  return { store, set, rows, claude, codex };
}

test('hidden activity records only observed intervals and preserves a disconnect gap', () => {
  const { store, set, rows, claude } = fixture();
  const emitted = [];
  store.on('state', (_tab, _id, state) => emitted.push(state));
  claude(5, 'UserPromptSubmit', { prompt: 'private' });
  claude(12, 'PermissionRequest', { tool_use_id: 'x' });
  claude(13, 'PermissionRequest', { tool_use_id: 'y' });
  claude(14, 'PostToolUse', { tool_use_id: 'x' });
  claude(16, 'PostToolUse', { tool_use_id: 'y' });
  set(22);
  store.endProc('1');
  claude(27, 'UserPromptSubmit');
  set(30);
  const { timeline } = rows()[0];
  assert.deepEqual(timeline, { completedAt: null, spans: [
    { state: 'working', start: 5 * minute, end: 12 * minute },
    { state: 'waiting', start: 12 * minute, end: 16 * minute },
    { state: 'working', start: 16 * minute, end: 22 * minute },
    { state: 'working', start: 27 * minute, end: null },
  ] });
  assert.equal(store.tabState('a'), 'working');
  assert.equal(store.hasUnread('a'), false);
  assert.deepEqual(emitted, ['working', 'waiting', 'working', 'working']);
  assert.equal('timeline' in store.displayRows('a')[0], false);
  assert.equal('timeline' in store.history('a')[0], false);
  assert.equal('timeline' in store.snapshot()[0], false);
  // A quiet live interval can be longer than the entire window.
  set(24 * 60 + 30);
  assert.equal(rows()[0].since, 27 * minute);
  assert.deepEqual(rows()[0].timeline.spans, [timeline.spans[3]]);
  assert.equal(rows()[0].display.possibleStall, true);
  const restart = new ConversationStore();
  restart.restoreHistory('a', store.history('a'));
  assert.deepEqual(restart.displayRows('a', { timeline: true })[0].timeline.spans, []);
});

test('rapid changes, duplicate and late samples are bounded and reads cannot change the history', () => {
  const history = new ActivityHistory();
  for (let i = 0; i < 10000; i++) history.observe(1, i % 2 ? 'waiting' : 'working', i);
  const snapshot = history.read(1, 10000);
  assert.equal(snapshot.spans.length, MAX_INTERVALS);
  for (let i = 0; i < 10000; i++) history.observe(1, 'waiting', 10000 + i);
  history.observe(1, 'done', 9999);
  assert.deepEqual(history.read(1, 20000), snapshot);
  snapshot.spans[0].start = 0;
  assert.ok(history.read(1, 20000).spans[0].start > 0);
  history.observe(1, 'done', 20000);
  assert.equal(history.read(1, 20000).completedAt, 20000);
  assert.deepEqual(history.read(1, 20001 + WINDOW_MS), { spans: [], completedAt: null });
  assert.equal(history.tracks.size, 0);
  history.observe(0, 'waiting', 2 * WINDOW_MS);
  history.observe(0, 'idle', 2 * WINDOW_MS + 1);
  history.observe(2, 'working', 4 * WINDOW_MS);
  assert.equal(history.tracks.has(0), false);
  for (let i = 0; i < MAX_ROWS * 2; i++) history.observe(i, 'working', 4 * WINDOW_MS + i);
  assert.equal(history.tracks.size, MAX_ROWS);
  assert.equal(history.read(1, 15).spans.length, 0);
});

test('a day of intervals is kept for every period, and older ones are dropped', () => {
  const day = 24 * 60 * minute;
  assert.equal(WINDOW_MS, day);
  const history = new ActivityHistory();
  history.observe(1, 'working', 0);
  history.observe(1, 'waiting', minute);
  history.observe(1, 'working', 2 * minute);
  history.observe(1, 'idle', 3 * minute);
  // A busy day: work and waits that switch every minute for 16 hours fit in one row.
  for (let i = 0; i < 16 * 60; i++) history.observe(2, i % 2 ? 'waiting' : 'working', 4 * minute + i * minute);
  assert.equal(history.read(2, day).spans.length, 16 * 60);
  assert.equal(history.read(1, day + minute - 1).spans.length, 3);
  assert.deepEqual(history.read(1, day + 2 * minute).spans, [{ state: 'working', start: 2 * minute, end: 3 * minute }]);
  assert.deepEqual(history.read(1, day + 3 * minute), { spans: [], completedAt: null });
  assert.equal(history.tracks.has(1), false);
});

test('Activity only links known children in the same tab, without new navigation targets', () => {
  const { store, rows, codex } = fixture();
  const repo = path.join('source', 'project');
  const tabs = ['a', 'b'].map((id) => ({ id, folder: path.join('worktrees', id), repo, server: 'running', branch: 'same' }));
  const child = { subagent: true, parentThreadId: 'parent', prompt: 'private' };
  const overview = () => sessionOverview(tabs[0], tabs, rows);
  codex(1, 'parent', 'working', { title: 'same' });
  codex(2, 'one', 'working', child);
  codex(3, 'two', 'working', child);
  codex(4, 'orphan', 'working', child, 'b');
  codex(5, 'other', 'working', { title: 'same' }, 'b');
  codex(6, 'parent', 'waiting', { pending: [{ kind: 'approval', id: 5 }] });
  const before = store.snapshot();
  const [a, b] = overview();
  assert.equal(overview().length, 2);
  assert.equal(a.card.key, JSON.stringify(['a', 'codex:a:parent']));
  assert.equal(a.card.state, 'waiting');
  assert.equal(a.card.children.length, 2);
  assert.deepEqual(a.card.children.map((c) => c.timeline.spans[0].start), [2 * minute, 3 * minute]);
  assert.equal(b.card.children.length, 0);
  assert.notEqual(a.card.key, b.card.key);
  assert.doesNotMatch(JSON.stringify(a.card.children), /private/);
  assert.deepEqual(store.snapshot(), before);
  codex(7, 'parent', 'done', { outcome: 'completed' });
  store.markUnread(a.sessionId);
  assert.equal(overview()[0].card.timeline.completedAt, 7 * minute);
  assert.equal(store.hasUnread('a'), true);
  assert.equal(store.archive('a', a.sessionId), true);
  assert.equal(overview().length, 1);
  assert.equal(store.timeline.tracks.size, 2);
  store.clearTab('b');
  assert.equal(store.timeline.tracks.size, 0);
});

test('Claude without child identities produces only parent history and a suspension gap', () => {
  const { store, claude, set, rows } = fixture();
  claude(1, 'UserPromptSubmit');
  claude(2, 'SubagentStart', { agent_id: 'private' });
  claude(3, 'Stop');
  set(4);
  store.clearTab('a', { keepRows: true });
  assert.equal(rows().length, 1);
  assert.deepEqual(rows()[0].timeline, {
    spans: [{ state: 'working', start: minute, end: 4 * minute }], completedAt: null,
  });
  claude(5, 'UserPromptSubmit');
  claude(6, 'Stop');
  const result = rows()[0].timeline;
  assert.equal(result.spans.length, 2);
  assert.equal(result.completedAt, 6 * minute);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('restored intervals are closed, bounded and never replace a row\'s own history', () => {
  const history = new ActivityHistory();
  const now = 2 * WINDOW_MS;
  const spans = Array.from({ length: MAX_INTERVALS + 3 }, (_, i) => ({ state: 'working', start: now - 1000 * minute + i * 10, end: now - 1000 * minute + i * 10 + 5 }));
  history.restore(1, { spans: [{ state: 'waiting', start: 0, end: minute }, ...spans, { state: 'working', start: now - minute, end: now + minute }], completedAt: now - 2 * minute }, now);
  const restored = history.read(1, now);
  assert.equal(restored.spans.length, MAX_INTERVALS, 'the oldest, the expired and the future ones are left out');
  assert.equal(restored.completedAt, now - 2 * minute);
  history.observe(2, 'working', now - minute);
  history.restore(2, { spans: [{ state: 'waiting', start: now - 3 * minute, end: now - 2 * minute }], completedAt: null }, now);
  assert.deepEqual(history.read(2, now).spans, [{ state: 'working', start: now - minute, end: null }]);
  history.restore(3, { spans: [{ state: 'working', start: 0, end: minute }], completedAt: null }, now);
  assert.deepEqual(history.read(3, now), { spans: [], completedAt: null });
  history.restore(4, null, now);
  // New work after a restored row starts a new interval: the gap stays.
  history.observe(1, 'working', now);
  assert.equal(history.read(1, now).spans.at(-1).end, null);
  assert.equal(history.read(1, now).spans.length, MAX_INTERVALS);
});
