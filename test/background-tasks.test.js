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

const MONITOR_MS = 30 * 60 * 1000;
const hook = (event, fields = {}) => ({ session_id: 's1', hook_event_name: event, ...fields });
// A Bash command started with run_in_background, or moved there after its timeout.
const bash = (id) => hook('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: '', backgroundTaskId: id } });
const monitor = (id) => hook('PostToolUse', { tool_name: 'Monitor', tool_response: { taskId: id, timeoutMs: MONITOR_MS, persistent: false } });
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

// Claude reports it as one more event, with no <status> (#659).
const expiry = (id) => `<task-notification>\n<task-id>${id}</task-id>\n<summary>Monitor event: "CI"</summary>\n` +
  '<event>[Monitor expired after 30m with 4 events delivered. Re-arm it if you still need the watch.]</event>\n</task-notification>';

test('a Monitor whose time ran out is no longer counted, and no longer a stop risk', async (t) => {
  const clock = { now: 1_000_000 };
  const tracker = new SessionTracker({ now: () => clock.now });
  t.after(() => tracker.close());
  let changes = 0;
  tracker.on('change', () => changes++);
  tracker.handle('tab1', hook('UserPromptSubmit', { prompt: 'Watch CI' }));
  tracker.handle('tab1', monitor('m1'));
  tracker.handle('tab1', bash('b1'));
  tracker.handle('tab1', hook('Stop'));

  clock.now += MONITOR_MS - 1;
  await tracker.poll();
  assert.equal(background(tracker), 2);

  // Idle: the expiry starts the next turn.
  clock.now += 1;
  changes = 0;
  await tracker.poll();
  assert.equal(background(tracker), 1);
  assert.equal(changes, 1);
  tracker.handle('tab1', hook('UserPromptSubmit', { prompt: expiry('m1') }));
  tracker.handle('tab1', hook('Stop'));
  assert.equal(background(tracker), 1);

  // The shell command has no limit. It ends as before.
  clock.now += 10 * MONITOR_MS;
  await tracker.poll();
  assert.equal(background(tracker), 1);
  tracker.endBackground(tracker.sessions.get('s1'), ['b1']);
  assert.deepEqual(sessionRisks(tracker.conversations('tab1')), []);
  assert.equal(tracker.archive('tab1', 's1'), true);
});

test('a Monitor also expires in the middle of a turn, and a persistent one stays', async (t) => {
  const clock = { now: 1_000_000 };
  const tracker = new SessionTracker({ now: () => clock.now });
  t.after(() => tracker.close());
  tracker.handle('tab1', hook('UserPromptSubmit'));
  tracker.handle('tab1', monitor('m1'));
  tracker.handle('tab1', hook('PostToolUse', { tool_name: 'Monitor', tool_response: { taskId: 'm2', timeoutMs: MONITOR_MS, persistent: true } }));
  // A Claude version that does not report the time: only its end is known.
  tracker.handle('tab1', hook('PostToolUse', { tool_name: 'Monitor', tool_response: { taskId: 'm3' } }));
  clock.now += MONITOR_MS;
  await tracker.poll();
  assert.equal(tracker.tabState('tab1'), 'working');
  assert.equal(background(tracker), 2);
  tracker.endBackground(tracker.sessions.get('s1'), ['m2', 'm3']);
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
