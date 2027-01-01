// Subagents whose end never arrives (#457): the side bar tells a stall from live work, settles a
// child only on a record that names it, and lets the user dismiss what nobody has heard from.
const assert = require('node:assert/strict');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { taskEnds } = require('../src/conversations/claude-events');
const { claudeProgress } = require('../src/conversations/activity-recovery');
const { sessionRisks } = require('../src/conversations/session-risks');
const { activityText } = require('../src/sidebar/time');

const MINUTE = 60 * 1000;
const notification = (id, status) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>`;

function fixture() {
  let now = 1_000_000;
  const store = new ConversationStore({ now: () => now });
  const send = (event, fields = {}) =>
    store.handle('tab', { session_id: 's', hook_event_name: event, prompt_id: 'p1', ...fields }, '100');
  const child = (event, agent, fields = {}) => send(event, { agent_id: agent, ...fields });
  const display = () => store.displayRows('tab')[0].display;
  const text = () => activityText(display(), now);
  const session = () => store.sessions.get('s');
  return { store, send, child, display, text, session, advance: (ms) => { now += ms; }, now: () => now };
}

// A parent that started three children, saw one stop, and ended its own turn.
function finishedParent() {
  const f = fixture();
  f.send('UserPromptSubmit');
  for (const id of ['a1', 'a2', 'a3']) f.child('SubagentStart', id);
  f.child('SubagentStop', 'a1');
  f.send('Stop');
  return f;
}

test('taskEnds reads the status each task ended in', () => {
  assert.deepEqual(taskEnds(notification('a1', 'completed') + notification('a2', 'failed')),
    [{ id: 'a1', status: 'completed' }, { id: 'a2', status: 'failed' }]);
  assert.deepEqual(taskEnds('<task-id>a1</task-id><status>completed</status>'), []);
});

test('a finished parent with only silent children shows its result, not a spinner', () => {
  const { store, display, text, advance } = finishedParent();
  // Within the stall window the children may still work: the row keeps working.
  assert.equal(display().state, 'working');
  assert.equal(display().settled, false);
  assert.equal(display().children, 2);
  assert.equal(store.tabState('tab'), 'working');

  advance(11 * MINUTE);
  assert.equal(display().state, 'done');
  assert.equal(display().settled, true);
  assert.equal(display().possibleStall, false);
  assert.equal(display().quietChildren, 2);
  assert.equal(display().children, 0);
  assert.equal(text().label, 'Done');
  assert.match(text().detail, /Subagents not confirmed to end: 2 \(last heard 11 min ago\)/);
  assert.match(text().detail, /Whether they succeeded is unknown\./);
  assert.equal(store.tabState('tab'), 'done');
  assert.deepEqual(store.inState('working', ['tab']), []);
  // Underneath the session still works: stopping the tab still warns, and nothing is settled.
  assert.equal(store.conversations('tab')[0].state, 'working');
  assert.equal(sessionRisks(store.conversations('tab')).length, 1);
  assert.equal(store.sessions.get('s').lastOutcome, undefined);
});

test('a stall stops the spinner until progress resumes, and decisions stay visible', () => {
  const { send, display, advance } = fixture();
  send('UserPromptSubmit');
  send('PreToolUse', { tool_name: 'Bash', tool_use_id: 't1' });
  advance(11 * MINUTE);
  assert.equal(display().state, 'working');
  assert.equal(display().possibleStall, true);

  send('PostToolUse', { tool_name: 'Bash', tool_use_id: 't1' });
  assert.equal(display().possibleStall, false);

  advance(11 * MINUTE);
  send('PermissionRequest', { tool_name: 'Bash', tool_use_id: 't2' });
  assert.equal(display().state, 'waiting');
  assert.equal(display().possibleStall, false);
});

test('an active sibling keeps the parent working and the details tell the children apart', () => {
  const { child, display, text, advance } = finishedParent();
  advance(9 * MINUTE);
  child('PreToolUse', 'a3', { tool_name: 'Read', tool_use_id: 'r1' });
  advance(2 * MINUTE);
  assert.equal(display().state, 'working');
  assert.equal(display().settled, false);
  assert.equal(display().children, 1);
  assert.equal(display().quietChildren, 1);
  assert.match(text().detail, /^Active subagents: 1 · Subagents not responding: 1/);
});

test('late and duplicate stops settle each child once, and the last one ends the turn', () => {
  const { child, display, session, advance } = finishedParent();
  advance(11 * MINUTE);
  child('SubagentStop', 'a2');
  child('SubagentStop', 'a2');
  assert.equal(display().quietChildren, 1);
  child('SubagentStop', 'a3');
  assert.equal(session().state, 'done');
  assert.equal(session().lastOutcome.status, 'completed');
  assert.equal(display().settled, false);
});

test('the parent\'s Agent result settles a foreground child whose stop went missing', () => {
  const { send, child, session } = fixture();
  send('UserPromptSubmit');
  child('SubagentStart', 'a1');
  send('PostToolUse', { tool_name: 'Agent', tool_use_id: 't1', tool_response: { agentId: 'a1', status: 'completed' } });
  assert.equal(session().children.size, 0);
  // Late events of the settled child change nothing, before or after the parent's Stop.
  child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  send('Stop');
  child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r2' });
  assert.equal(session().state, 'done');
});

test('a hook of a subagent whose start went missing does not count it', () => {
  const { send, child, display } = fixture();
  send('UserPromptSubmit');
  child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  assert.equal(display().children, 0);
});

test('a background child\'s start is not its end, and its notification settles it', () => {
  const { store, send, child, display, text, session, advance } = fixture();
  send('UserPromptSubmit');
  child('SubagentStart', 'a1');
  child('SubagentStart', 'a2');
  for (const id of ['a1', 'a2']) {
    send('PostToolUse', { tool_name: 'Agent', tool_use_id: `t-${id}`, tool_response: { agentId: id, status: 'async_launched' } });
  }
  send('Stop');
  assert.equal(session().children.size, 2);

  // Mid-turn, the transcript's queued notification is the only end signal.
  store.endTasks(session(), [{ id: 'a1', status: 'failed' }]);
  assert.equal(session().children.size, 1);
  advance(11 * MINUTE);
  assert.equal(display().settled, true);
  assert.match(text().detail, /Failed subagents: 1/);

  store.endTasks(session(), [{ id: 'a2', status: 'completed' }]);
  assert.equal(session().state, 'done');
});

test('a notification that becomes the next prompt settles the child it names', () => {
  const { send, child, session } = finishedParent();
  send('UserPromptSubmit', { prompt_id: 'p2', prompt: notification('a2', 'completed') + notification('a3', 'killed') });
  assert.equal(session().children.size, 0);
  assert.equal(session().failedChildren, null);
  child('SubagentStop', 'a2');
  assert.equal(session().state, 'working');
});

test('a successful retry under another ID does not settle the original child', () => {
  const { send, child, display, advance } = fixture();
  send('UserPromptSubmit');
  child('SubagentStart', 'a1');
  send('Stop');
  send('UserPromptSubmit', { prompt_id: 'p2' });
  child('SubagentStart', 'b1', { prompt_id: 'p2' });
  child('SubagentStop', 'b1', { prompt_id: 'p2' });
  send('PostToolUse', { prompt_id: 'p2', tool_name: 'Agent', tool_use_id: 't2', tool_response: { agentId: 'b1', status: 'completed' } });
  send('Stop', { prompt_id: 'p2' });
  advance(11 * MINUTE);
  // The child outlived the prompt that started it: it is still unconfirmed.
  assert.equal(display().settled, true);
  assert.equal(display().quietChildren, 1);
});

test('dismissing hides quiet children without stopping or settling them, until they are heard again', () => {
  const { store, child, display, text, session, advance } = finishedParent();
  assert.equal(store.dismissQuietChildren('tab', 's'), false);
  advance(11 * MINUTE);
  assert.equal(store.dismissQuietChildren('other', 's'), false);
  assert.equal(store.dismissQuietChildren('tab', 's'), true);
  assert.equal(display().settled, true);
  assert.equal(display().quietChildren, 0);
  assert.equal(display().hiddenChildren, 2);
  assert.match(text().detail, /Dismissed subagents: 2/);
  assert.equal(session().state, 'working');
  assert.equal(sessionRisks(store.conversations('tab')).length, 1);
  assert.equal(store.dismissQuietChildren('tab', 's'), false);

  child('PreToolUse', 'a2', { tool_name: 'Read', tool_use_id: 'r1' });
  assert.equal(display().state, 'working');
  assert.equal(display().children, 1);
  assert.equal(display().hiddenChildren, 1);
});

test('a transcript record from a quiet child makes it active again', () => {
  const { display, session, advance, now } = finishedParent();
  advance(11 * MINUTE);
  assert.equal(display().settled, true);
  session().work ??= { items: new Map(), generalSince: 0, lastProgressAt: 0 };
  claudeProgress(session(), 's', { type: 'assistant', sessionId: 's', promptId: 'p1', agentId: 'a2',
    timestamp: new Date(now() - MINUTE).toISOString() }, now());
  assert.equal(display().settled, false);
  assert.equal(display().children, 1);
  assert.equal(display().quietChildren, 1);
});

test('only a newer transcript record renews when a child was heard from, and shows a dismissed child again', () => {
  const { store, display, session, advance, now } = finishedParent();
  const heard = now();
  advance(11 * MINUTE);
  session().work ??= { items: new Map(), generalSince: 0, lastProgressAt: 0 };
  const record = (agentId, at) => claudeProgress(session(), 's', { type: 'assistant', sessionId: 's', promptId: 'p1', agentId,
    timestamp: new Date(at).toISOString() }, now());
  for (const agent of ['a2', 'a3']) {
    record(agent, heard - MINUTE);
    record(agent, now() + MINUTE);
  }
  assert.equal(display().progress, heard);
  record('a2', heard + MINUTE / 2);
  assert.equal(display().progress, heard + MINUTE / 2);
  assert.equal(store.dismissQuietChildren('tab', 's'), true);
  record('a2', now() - MINUTE);
  assert.equal(display().children, 1);
  assert.equal(display().hiddenChildren, 1);
});

test('settling a child takes the decisions it waited for, so the session does not stay waiting', () => {
  const { store, send, child, session } = fixture();
  send('UserPromptSubmit');
  child('SubagentStart', 'a1');
  send('PostToolUse', { tool_name: 'Agent', tool_use_id: 't1', tool_response: { agentId: 'a1', status: 'async_launched' } });
  send('Stop');
  child('PermissionRequest', 'a1', { tool_name: 'Bash', tool_use_id: 'b1' });
  assert.equal(session().state, 'waiting');
  store.endTasks(session(), [{ id: 'a1', status: 'failed' }]);
  assert.equal(session().requests.size, 0);
  assert.equal(session().state, 'done');

  // The same through a hook: the parent's Agent result ends a foreground child that waited.
  const f = fixture();
  f.send('UserPromptSubmit');
  f.child('SubagentStart', 'c1');
  f.child('PermissionRequest', 'c1', { tool_name: 'Bash', tool_use_id: 'b2' });
  assert.equal(f.session().state, 'waiting');
  f.send('PostToolUse', { tool_name: 'Agent', tool_use_id: 't2', tool_response: { agentId: 'c1', status: 'completed' } });
  assert.equal(f.session().state, 'working');
  f.send('Stop');
  assert.equal(f.session().state, 'done');
});
