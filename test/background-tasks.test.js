const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { SessionTracker } = require('../src/conversations/hooks');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { endedTasks } = require('../src/conversations/claude-events');
const { sessionRisks } = require('../src/conversations/session-risks');
const { tempDir } = require('./support');

const hook = (event, fields = {}) => ({ session_id: 's1', hook_event_name: event, ...fields });
// A Bash command started with run_in_background, or moved there after its timeout.
const bash = (id) => hook('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: '', backgroundTaskId: id } });
const monitor = (id) => hook('PostToolUse', { tool_name: 'Monitor', tool_response: { taskId: id, timeoutMs: 1000 } });
// What Claude queues when a task reports. A Monitor event has no <status>.
const notification = (id, status = 'completed') =>
  `<task-notification>\n<task-id>${id}</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>done</summary>\n</task-notification>`;
const queued = (id, status) => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: 's1', content: notification(id, status) });

const background = (store) => store.displayRows('tab1')[0].display.background;

function makeObserved(t) {
  const tracker = new SessionTracker();
  t.after(() => tracker.close());
  return tracker;
}

test('endedTasks reads only notifications with a status and a valid task ID', () => {
  assert.deepEqual(endedTasks(notification('b1') + notification('b2', 'failed') + notification('b3', 'stopped')), ['b1', 'b2', 'b3']);
  assert.deepEqual(endedTasks(notification('b1', '')), []);
  assert.deepEqual(endedTasks(notification('bad id')), []);
  assert.deepEqual(endedTasks('<task-id>b1</task-id><status>completed</status>'), []);
  assert.deepEqual(endedTasks(null), []);
});

test('a finished turn keeps its outcome while its background command runs, until the notification starts the next turn', () => {
  const store = new ConversationStore();
  store.handle('tab1', hook('UserPromptSubmit', { prompt: 'Wait for CI' }));
  store.handle('tab1', bash('b1'));
  store.handle('tab1', hook('Stop'));
  assert.equal(store.tabState('tab1'), 'done');
  assert.equal(background(store), 1);
  assert.equal(store.conversations('tab1')[0].background, 1);
  assert.deepEqual(sessionRisks(store.conversations('tab1')), ['Claude is running a background command. It will stop.']);

  // Archiving would take the row, and its stop risk, off the list while the command runs.
  assert.equal(store.archive('tab1', 's1'), false);
  assert.equal(store.conversations('tab1').length, 1);

  store.handle('tab1', hook('UserPromptSubmit', { prompt: notification('b1') }));
  assert.equal(store.tabState('tab1'), 'working');
  assert.equal(background(store), 0);
  assert.equal('background' in store.conversations('tab1')[0], false);
});

test('a notification in the transcript ends a task mid-turn, and a Monitor event does not', async (t) => {
  const dir = tempDir(t);
  const transcript = path.join(dir, 's1.jsonl');
  fs.writeFileSync(transcript, '');
  const tracker = makeObserved(t);
  tracker.handle('tab1', hook('UserPromptSubmit', { transcript_path: transcript }));
  await tracker.poll();
  tracker.handle('tab1', bash('b1'));
  tracker.handle('tab1', monitor('m1'));
  assert.equal(background(tracker), 2);
  assert.deepEqual(sessionRisks(tracker.conversations('tab1')).slice(1), ['Claude is running 2 background commands. They will stop.']);

  fs.appendFileSync(transcript, `${queued('m1', '')}\n${queued('b1')}\n`);
  await tracker.poll();
  assert.equal(background(tracker), 1);
  assert.equal(tracker.tabState('tab1'), 'working');

  // Text that only mentions a notification is not one.
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', text: notification('m1') })}\n`);
  await tracker.poll();
  assert.equal(background(tracker), 1);

  fs.appendFileSync(transcript, `${queued('m1', 'completed')}\n`);
  await tracker.poll();
  assert.equal(background(tracker), 0);
});

test('TaskStop ends a task, and a start reported after its end leaves no marker', () => {
  const store = new ConversationStore();
  store.handle('tab1', hook('UserPromptSubmit'));
  store.handle('tab1', bash('b1'));
  store.handle('tab1', hook('PostToolUse', { tool_name: 'TaskStop', tool_input: { task_id: 'b1' } }));
  assert.equal(background(store), 0);

  const session = store.sessions.get('s1');
  store.endBackground(session, ['b2']);
  store.handle('tab1', bash('b2'));
  assert.equal(background(store), 0);
});

test('subagents\' tasks and background agents are not counted', () => {
  const store = new ConversationStore();
  store.handle('tab1', hook('UserPromptSubmit'));
  store.handle('tab1', { ...bash('b1'), agent_id: 'child' });
  store.handle('tab1', hook('PostToolUse', { tool_name: 'Agent', tool_response: { backgroundTaskId: 'a1' } }));
  store.handle('tab1', hook('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: 'ok' } }));
  assert.equal(background(store), 0);
});

test('the tasks end with the process that ran them, and with a new process', async (t) => {
  const tracker = makeObserved(t);
  const dead = String(spawnSync(process.execPath, ['-e', '']).pid);
  tracker.handle('tab1', hook('UserPromptSubmit'), dead);
  tracker.handle('tab1', bash('b1'), dead);
  tracker.handle('tab1', hook('Stop'), dead);
  assert.equal(background(tracker), 1);
  await tracker.poll();
  assert.equal(tracker.displayRows('tab1')[0]?.display.background ?? 0, 0);

  const store = new ConversationStore();
  store.handle('tab1', hook('UserPromptSubmit'), '100');
  store.handle('tab1', bash('b1'), '100');
  store.handle('tab1', hook('Stop'), '100');
  store.handle('tab1', hook('SessionStart', { source: 'resume' }), '200');
  assert.equal(background(store), 0);
});

test('compaction and an interruption keep the tasks running', () => {
  const store = new ConversationStore();
  store.handle('tab1', hook('UserPromptSubmit'));
  store.handle('tab1', bash('b1'));
  store.handle('tab1', hook('SessionStart', { source: 'compact' }));
  store.interrupt('s1', store.sessions.get('s1'));
  assert.equal(background(store), 1);
});
