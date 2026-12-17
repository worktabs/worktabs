const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { sessionOverview } = require('../src/window/session-overview');
const { sessionCards } = require('../src/sidebar/model');
const { activityText } = require('../src/sidebar/time');

function fixture() {
  let now = 10;
  const store = new ConversationStore({ now: () => now });
  const cwd = path.join('src', 'project');
  const folder = path.win32.join('\\\\wsl.localhost\\Ubuntu', 'home', 'test', 'project');
  const tabs = [cwd, folder].map((repo, i) => ({ id: String(i), folder: repo, repo, branch: 'main', server: 'running' }));
  const codex = (input) => store.handleCodex('1', {
    threadId: 'parent', state: 'working', title: 'Same title', conversation: true, ...input,
  }, '12');
  const claude = (hook_event_name, fields = {}) => store.handle('0', {
    session_id: 'first', hook_event_name, ...fields,
  }, '11');
  function read(tabId) {
    const rows = (id) => store.displayRows(id);
    const explorer = rows(tabId)[0];
    const compact = sessionCards(tabs.map((tab) => ({ ...tab, conversations: rows(tab.id) })))
      .find((card) => card.tab.id === tabId);
    const full = sessionOverview(tabs[0], tabs, rows).find((entry) => entry.tabId === tabId);
    assert.equal(compact.key, full.card.key);
    assert.equal(full.card.lastPromptAt, explorer.lastPromptAt);
    assert.equal(compact.lastPromptAt, explorer.lastPromptAt);
    assert.equal(full.sessionId, explorer.id);
    assert.equal(full.card.state, compact.state);
    assert.equal(full.card.since, compact.since);
    assert.deepEqual(full.card.display, compact.conversation.display);
    assert.deepEqual(full.card.display, explorer.display);
    assert.doesNotMatch(JSON.stringify(full.card.display), /private/);
    return activityText(explorer.display, now);
  }
  return { store, codex, claude, read, advance: (minutes) => { now += minutes * 60000; } };
}

test('all three views prioritize decisions and show time waiting separately from progress', () => {
  const { codex, claude, advance, read } = fixture();
  claude('UserPromptSubmit', { prompt: 'private' });
  claude('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'private' }, tool_use_id: 'private' });
  codex({ turnId: 'turn', activityEvent: { phase: 'start', id: 'private', kind: 'edit' } });
  assert.equal(read('0').label, 'Running command');
  assert.equal(read('1').label, 'Editing');
  advance(9);
  claude('PermissionRequest', { tool_use_id: 'private' });
  codex({ state: 'waiting', pending: [{ id: 'private', kind: 'approval' }, { id: 2, kind: 'question' }] });
  advance(2);
  assert.deepEqual(read('0'), { label: 'Approval', elapsed: '2 min', detail: '' });
  assert.deepEqual(read('1'), { label: 'Approval and question', elapsed: '2 min', detail: 'Pending decisions: 2' });
  codex({ state: 'waiting', pending: [{ id: 2, kind: 'question' }] });
  assert.equal(read('1').label, 'Question');
  codex({});
  advance(1);
  assert.deepEqual(read('1'), { label: 'Editing', elapsed: '1 min', detail: 'Last progress 12 min ago' });
  advance(9);
  assert.equal(read('1').label, 'Possible stall');
  assert.equal(read('0').label, 'Approval');
});

test('parents show active Claude and Codex children without changing the opening target', () => {
  const { store, codex, claude, advance, read } = fixture();
  claude('UserPromptSubmit');
  claude('SubagentStart', { agent_id: 'private' });
  claude('Stop');
  assert.match(read('0').detail, /Active subagents: 1/);
  codex({ state: 'done', outcome: 'completed' });
  const child = { threadId: 'child', subagent: true, parentThreadId: 'parent' };
  codex(child);
  assert.match(read('1').detail, /Active subagents: 1/);
  advance(3);
  codex({ ...child, state: 'waiting', pending: [{ id: 1, kind: 'question' }] });
  advance(2);
  assert.deepEqual(read('1'), { label: 'Question', elapsed: '2 min', detail: 'Active subagents: 1' });
  assert.equal(store.conversations('1')[0].state, 'done');
  codex({ ...child, state: 'done', outcome: 'completed' });
  assert.equal(read('1').label, 'Completed · read');
});

test('reading keeps the outcome and interruptions remain distinct from errors', () => {
  const { store, codex, read } = fixture();
  codex({ state: 'done', outcome: 'completed', turnId: 'a' });
  const id = store.snapshot()[0].id;
  store.markUnread(id);
  assert.equal(read('1').label, 'Done · unread');
  store.markSeen('1', id);
  assert.equal(read('1').label, 'Completed · read');
  assert.equal(store.snapshot()[0].lastOutcome.status, 'completed');
  codex({ turnId: 'b', started: true });
  codex({ state: 'idle', outcome: 'interrupted', turnId: 'b' });
  assert.equal(read('1').label, 'Interrupted');
  codex({ turnId: 'c', started: true });
  codex({ state: 'error', outcome: 'failed', turnId: 'c' });
  assert.equal(read('1').label, 'Error');
  assert.equal(activityText({ state: 'working' }, 0).label, 'Working');
  assert.equal(activityText({ state: 'idle' }, 0).detail, '');
});
