const assert = require('node:assert/strict');
const test = require('node:test');
const { CodexObserver } = require('../src/codex/codex-events');
const { eventQueue } = require('../src/codex/codex-wrap');
const { HookServer } = require('../src/conversations/hooks');
const { ConversationStore } = require('../src/conversations/conversation-store');

function fixture() {
  let now = 0;
  const store = new ConversationStore({ now: () => ++now });
  const logs = [];
  const hooks = new HookServer();
  hooks.log = (...args) => logs.push(args);
  hooks.on('hook', (...args) => store.handle(...args));
  hooks.on('codex', (...args) => store.handleCodex(...args));
  const receive = (route, message) => hooks.receive(route, 'tab', '100', JSON.stringify(message));
  const events = [];
  const observer = new CodexObserver((message) => {
    events.push(message);
    receive('codex', message);
  });
  const send = (method, fields = {}, id) => observer.server({ method, id, params: { threadId: 'chat', ...fields } });
  const hook = (hook_event_name, fields = {}) => receive('hook', { session_id: 'chat', hook_event_name, ...fields });
  const row = () => store.snapshot()[0];
  const safe = () => assert.doesNotMatch(JSON.stringify([store.snapshot(), store.history('tab'), logs]), /PRIVATE/);
  return { store, events, send, hook, row, safe };
}

test('Claude calls keep independent starts, even across children using the same ID', () => {
  const { hook, row, safe } = fixture();
  hook('UserPromptSubmit', { prompt_id: 'first', prompt: 'PRIVATE' });
  const since = row().since;
  assert.equal(row().activity.kind, 'general');
  hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'a', tool_input: { command: 'PRIVATE' } });
  const start = row().activity.startedAt;
  assert.ok(start > since);
  hook('SubagentStart', { agent_id: 'child' });
  const edit = { tool_name: 'Edit', tool_use_id: 'a', agent_id: 'child', tool_input: { content: 'PRIVATE' } };
  hook('PreToolUse', edit);
  assert.deepEqual(row().activity.active.map((i) => i.kind), ['command', 'edit']);
  hook('PostToolUseFailure', { ...edit, tool_response: 'PRIVATE' });
  assert.equal(row().activity.startedAt, start);
  assert.equal(row().since, since);
  assert.ok(row().activity.lastProgressAt > start);
  hook('PreToolUse', { ...edit, tool_name: 'mcp__server__read', tool_use_id: 'b' });
  hook('Stop', { prompt_id: 'first' });
  assert.deepEqual(row().activity.active.map((i) => i.kind), ['mcp']);
  hook('SubagentStop', { agent_id: 'child' });
  hook('PostToolUse', { tool_use_id: 'a' });
  assert.equal(row().activity, null);
  assert.equal(row().lastOutcome.status, 'completed');
  safe();
});

test('Claude unknown events and another tool cannot settle a pending approval', () => {
  const { hook, row, safe } = fixture();
  hook('UserPromptSubmit', { prompt_id: 'first' });
  hook('PermissionRequest', { tool_use_id: 'one', tool_name: 'Bash' });
  hook('PreToolUse', { tool_use_id: 'two', tool_name: 'Read' });
  assert.equal(row().activity.kind, 'tool');
  const before = row().activity;
  hook('Unknown', { output: 'PRIVATE' });
  hook('PostToolUse', { tool_use_id: 'other' });
  assert.deepEqual(row().activity, before);
  hook('PostToolUse', { tool_use_id: 'two' });
  assert.equal(row().activity.kind, 'general');
  assert.equal(row().currentState, 'waiting');
  hook('UserPromptSubmit', { prompt_id: 'second' });
  hook('PreToolUse', { prompt_id: 'first', tool_name: 'Bash', tool_use_id: 'old' });
  assert.equal(row().activity.kind, 'general');
  safe();
});

test('Codex keeps content out of activity, saved rows and diagnostic logs', () => {
  const { store, send, events, row, safe } = fixture();
  send('turn/started', { turn: { id: 'a' } });
  send('item/started', { item: { type: 'userMessage', content: [{ type: 'text', text: 'PRIVATE' }] } });
  const since = row().since;
  for (const [type, kind] of [
    ['unknown', 'general'], ['reasoning', 'general'], ['commandExecution', 'command'],
    ['mcpToolCall', 'mcp'], ['fileChange', 'edit'], ['webSearch', 'tool'], ['agentMessage', 'reply'],
  ]) {
    const item = { id: type, type, command: 'PRIVATE', arguments: 'PRIVATE', changes: ['PRIVATE'],
      text: 'PRIVATE', output: 'PRIVATE', reasoning: 'PRIVATE', result: 'PRIVATE' };
    send('item/started', { item });
    assert.equal(row().activity.kind, kind);
    assert.equal(row().since, since);
    safe();
    send('item/completed', { item });
    assert.equal(row().activity.kind, 'general');
  }
  assert.doesNotMatch(JSON.stringify(events.map((e) => e.activityEvent)), /PRIVATE/);
  assert.equal(store.conversations('tab')[0].prompt, 'PRIVATE');
  send('turn/completed', { turn: { id: 'a', status: 'completed' } });
  assert.equal(row().activity, null);
  safe();
});

test('only a matching stream advances progress without touching decisions, state clock or history', (t) => {
  const { store, send, row, events, safe } = fixture();
  let time = 100;
  t.mock.method(Date, 'now', () => time);
  send('turn/started', { turn: { id: 'a' } });
  const item = { id: 'cmd', type: 'commandExecution' };
  send('item/started', { item });
  const command = row().activity;
  send('item/started', { item: { id: 'other', type: 'mcpToolCall' } });
  send('item/fileChange/requestApproval', { turnId: 'a', itemId: 'edit' }, 12);
  const waiting = row();
  let changes = 0;
  store.on('change', () => changes++);
  const delta = { turnId: 'a', itemId: 'cmd', delta: 'PRIVATE' };
  send('item/commandExecution/outputDelta', { ...delta, turnId: 'retired' });
  send('item/commandExecution/outputDelta', { ...delta, itemId: 'unknown' });
  send('item/reasoning/textDelta', delta);
  assert.deepEqual(row(), waiting);
  send('item/commandExecution/outputDelta', delta);
  const progress = row().activity.lastProgressAt;
  assert.ok(progress > waiting.activity.lastProgressAt);
  send('item/commandExecution/outputDelta', delta);
  assert.equal(row().activity.lastProgressAt, progress);
  time += 1000;
  send('item/commandExecution/outputDelta', delta);
  assert.ok(row().activity.lastProgressAt > progress);
  assert.equal(row().since, waiting.since);
  assert.deepEqual(row().pendingRequests, waiting.pendingRequests);
  assert.equal(changes, 0);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  send('item/completed', { item: { id: 'other', type: 'mcpToolCall' } });
  assert.equal(row().activity.startedAt, command.startedAt);
  assert.equal(row().currentState, 'waiting');
  send('turn/started', { turn: { id: 'b' } });
  send('item/started', { item });
  const next = row();
  send('item/completed', { turnId: 'a', item });
  send('item/commandExecution/outputDelta', delta);
  store.handleCodex('tab', { type: 'codex-progress', threadId: 'chat', turnId: 'b', itemId: 'cmd', kind: 'command' }, 'other');
  assert.deepEqual(row(), next);
  send('turn/completed', { turn: { id: 'b', status: 'interrupted' } });
  send('item/commandExecution/outputDelta', { ...delta, turnId: 'b' });
  assert.equal(row().activity, null);
  safe();
});

test('untitled rows restore with matching labels in both views without saving prompts or labels', () => {
  const { sessionOverview } = require('../src/window/session-overview');
  const { conversationName } = require('../src/sidebar/model');
  const { store, send, hook } = fixture();
  hook('UserPromptSubmit');
  store.updateTranscript(store.sessions.get('chat'), [{ type: 'last-prompt', lastPrompt: 'PRIVATE' }]);
  send('turn/started', { turn: { id: 't' }, threadId: 'thread-12345678' });
  send('item/started', { threadId: 'thread-12345678', item: { type: 'userMessage', content: [{ type: 'text', text: 'PRIVATE' }] } });
  const saved = store.history('tab');
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE/);
  const restored = new ConversationStore();
  restored.restoreHistory('tab', saved);
  const rows = restored.conversations('tab');
  const tab = { id: 'tab', folder: 'demo', server: 'running' };
  const entries = sessionOverview(tab, [tab], () => rows);
  assert.deepEqual(rows.map((r) => conversationName(r)), ['Claude · chat', 'Codex · 12345678']);
  assert.deepEqual(entries.map((entry) => entry.card.title), rows.map((r) => conversationName(r)));
  assert.deepEqual(entries.map((entry) => entry.sessionId), rows.map((r) => r.id));
  assert.deepEqual(restored.history('tab'), saved);
  restored.handleCodex('tab', { threadId: 'thread-12345678', state: 'working', prompt: 'New task' }, '101');
  assert.equal(conversationName(restored.conversations('tab')[1]), 'New task');
});

test('a slow hook connection preserves overlapping activity transitions on the same badge', async () => {
  const sent = [];
  const queue = eventQueue(async (event) => sent.push(event));
  const observer = new CodexObserver(queue.push);
  const send = (method, params) => observer.server({ method, params: { threadId: 't', ...params } });
  send('turn/started', { turn: { id: 'a' } });
  const item = { id: 'one', type: 'fileChange' };
  send('item/started', { item });
  send('item/started', { item: { id: 'two', type: 'agentMessage' } });
  send('item/fileChange/patchUpdated', { turnId: 'a', itemId: 'one', changes: ['PRIVATE'] });
  send('item/agentMessage/delta', { turnId: 'a', itemId: 'two', delta: 'PRIVATE' });
  send('item/completed', { item });
  send('thread/name/updated', { threadName: 'Example' });
  await queue.flush();
  assert.deepEqual(sent.map((e) => e.activityEvent?.phase || e.type), [
    undefined, 'start', 'start', 'codex-progress', 'codex-progress', 'finish', undefined,
  ]);
  assert.doesNotMatch(JSON.stringify(sent), /PRIVATE/);
});
