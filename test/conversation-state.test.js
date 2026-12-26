const assert = require('node:assert/strict');
const test = require('node:test');
const { CodexObserver } = require('../src/codex/codex-events');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { sessionRisks } = require('../src/conversations/session-risks');
const { idleWaitReason } = require('../src/code-server/extension-imports');

function fixture() {
  let now = 0;
  const store = new ConversationStore({ now: () => ++now });
  const snapshot = () => store.snapshot()[0];
  const claude = (hook_event_name, fields = {}, proc = '101') => store.handle('tab', {
    hook_event_name, session_id: 'chat', ...fields,
  }, proc);
  const codex = (proc) => {
    const observer = new CodexObserver((event) => store.handleCodex('tab', event, proc));
    return (method, params, id) => observer.server({ method, params: { threadId: 'chat', ...params }, id });
  };
  const protectedTab = () => {
    const risks = sessionRisks(store.conversations('tab'));
    assert.equal(risks.length, 1);
    assert.equal(idleWaitReason({ server: 'running', codexObserved: true }, { risks }), 'busy');
  };
  return { store, snapshot, claude, codex, protectedTab };
}

test('Codex idle can precede the explicit outcome, which survives read and process exit', () => {
  const { store, snapshot, codex, protectedTab } = fixture();
  const send = codex('101');
  const results = [];
  store.on('state', (_tab, _id, state) => results.push(state));
  for (const status of ['completed', 'interrupted', 'failed']) {
    const turn = { id: 'turn-' + status };
    const previous = snapshot()?.lastOutcome || null;
    send('turn/started', { turn });
    send('thread/status/changed', { status: { type: 'idle' } });
    assert.deepEqual(snapshot().lastOutcome, previous);
    protectedTab();
    send('turn/completed', { turn: { ...turn, status } });
    const result = snapshot().lastOutcome;
    assert.equal(result.status, status);
    assert.equal(result.turnId, turn.id);
    send('turn/completed', { turn: { ...turn, status: 'completed' } });
    send('thread/status/changed', { status: { type: 'idle' } });
    store.markUnread(snapshot().id);
    assert.equal(snapshot().unread, true);
    store.markSeen('tab', snapshot().id);
    assert.equal(snapshot().unread, false);
    assert.deepEqual(snapshot().lastOutcome, result);
    assert.equal(snapshot().currentState, 'idle');
  }
  assert.deepEqual(results, ['working', 'done', 'working', 'idle', 'working', 'error']);
  store.endProc('101');
  assert.equal(snapshot().lastOutcome.status, 'failed');
  assert.equal(snapshot().owner, null);
  assert.deepEqual(snapshot().pendingRequests, []);
});

test('Codex pending decisions survive unrelated resolutions and runtime idle in either order', () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { snapshot, codex, protectedTab } = fixture();
    const send = codex('101');
    send('turn/started', { turn: { id: 'turn' } });
    send('item/commandExecution/requestApproval', { itemId: 'a' }, 0);
    send('item/fileChange/requestApproval', { itemId: 'b' }, 1);
    send('item/tool/requestUserInput', { itemId: 'c', questions: ['private'] }, 2);
    send('thread/status/changed', { status: { type: 'idle' } });
    assert.deepEqual(snapshot().pendingRequests, [
      { id: 0, kind: 'approval' }, { id: 1, kind: 'approval' }, { id: 2, kind: 'question' },
    ]);
    for (const requestId of order) {
      send('serverRequest/resolved', { requestId });
      assert.equal(snapshot().currentState, 'waiting');
      protectedTab();
    }
    assert.deepEqual(snapshot().pendingRequests, [{ id: 2, kind: 'question' }]);
    send('item/completed', { item: { id: 'c' } });
    assert.equal(snapshot().currentState, 'working');
    assert.deepEqual(snapshot().pendingRequests, []);
  }
});

test('Codex rejects late turns, stale processes and duplicate starts after completion', () => {
  const { store, snapshot, codex } = fixture();
  const old = codex('101'), current = codex('102');
  old('turn/started', { turn: { id: 'old' } });
  current('turn/started', { turn: { id: 'new' } });
  current('turn/started', { turn: { id: 'latest' } });
  current('turn/started', { turn: { id: 'new' } });
  current('turn/completed', { turn: { id: 'new', status: 'completed' } });
  old('turn/completed', { turn: { id: 'old', status: 'completed' } });
  assert.equal(snapshot().owner, '102');
  assert.equal(snapshot().turnId, 'latest');
  assert.equal(snapshot().lastOutcome, null);
  store.endProc('102');
  current('turn/completed', { turn: { id: 'latest', status: 'completed' } });
  assert.equal(snapshot().owner, null);
  assert.equal(snapshot().currentState, 'idle');
  assert.equal(snapshot().lastOutcome, null);
  const restored = new ConversationStore();
  restored.restoreHistory('tab', store.history('tab'));
  const [row] = restored.snapshot();
  assert.equal(row.agent, 'codex');
  assert.equal(row.threadId, 'chat');
  assert.equal(row.owner, null);
  assert.equal(row.lastOutcome, null);
  assert.deepEqual(row.pendingRequests, []);
});

test('Claude questions, plan approval and permission notifications share a wait without double counting', () => {
  const { claude, snapshot, protectedTab } = fixture();
  claude('UserPromptSubmit', { prompt_id: 'turn' });
  const question = { tool_name: 'AskUserQuestion', tool_use_id: 'ask' };
  const plan = { tool_name: 'ExitPlanMode', tool_use_id: 'plan' };
  claude('PreToolUse', question);
  claude('PermissionRequest', question);
  claude('Notification', { notification_type: 'permission_prompt' });
  claude('PreToolUse', plan);
  assert.deepEqual(snapshot().pendingRequests, [{ id: 'ask', kind: 'question' }, { id: 'plan', kind: 'approval' }]);
  claude('PostToolUse', question);
  claude('PostToolUse', { tool_name: 'Bash', tool_use_id: 'other' });
  assert.equal(snapshot().currentState, 'waiting');
  protectedTab();
  claude('PermissionDenied', plan);
  assert.equal(snapshot().currentState, 'working');
  claude('Notification', { notification_type: 'permission_prompt' });
  assert.deepEqual(snapshot().pendingRequests, [{ id: null, kind: 'approval' }]);
  claude('Stop');
  assert.equal(snapshot().lastOutcome.status, 'completed');
  assert.deepEqual(snapshot().pendingRequests, []);
});

test('a missing tool ID can only resolve an unambiguous request for that tool', () => {
  const { claude, snapshot } = fixture();
  claude('PermissionRequest', { tool_name: 'Bash', tool_use_id: 'a' });
  claude('PermissionRequest', { tool_name: 'Bash', tool_use_id: 'b' });
  claude('PermissionDenied', { tool_name: 'Bash' });
  assert.equal(snapshot().pendingRequests.length, 2);
  claude('PostToolUse', { tool_name: 'Bash', tool_use_id: 'b' });
  assert.deepEqual(snapshot().pendingRequests, [{ id: 'a', kind: 'approval' }]);
  claude('PermissionDenied', { tool_name: 'Bash' });
  assert.equal(snapshot().currentState, 'working');
});

test('Claude ignores a late parent result but still takes the old prompt’s outstanding child', () => {
  const { claude, snapshot, protectedTab } = fixture();
  claude('UserPromptSubmit', { prompt_id: 'old' });
  claude('SubagentStart', { agent_id: 'child', prompt_id: 'old' });
  claude('Stop', { prompt_id: 'old' });
  assert.equal(snapshot().lastOutcome, null);
  protectedTab();
  claude('UserPromptSubmit', { prompt_id: 'new' });
  claude('StopFailure', { prompt_id: 'old' });
  claude('SubagentStop', { agent_id: 'child', prompt_id: 'old' });
  assert.equal(snapshot().currentState, 'working');
  claude('StopFailure', { prompt_id: 'new' });
  assert.equal(snapshot().lastOutcome.status, 'failed');
  claude('UserPromptSubmit', { prompt_id: 'next' }, '102');
  claude('Stop', {}, '101');
  assert.equal(snapshot().currentState, 'working');
  assert.equal(snapshot().lastOutcome.status, 'failed');
  assert.equal(snapshot().owner, '102');
});

test('a conversation names its agent from its first hook, and a saved row without one is Claude’s', () => {
  const store = new ConversationStore();
  store.handle('tab', { hook_event_name: 'UserPromptSubmit', session_id: 'chat' }, '101');
  assert.equal(store.conversations('tab')[0].agent, 'claude');
  const restored = new ConversationStore();
  restored.restoreHistory('tab', [{ sessionId: 'unnamed' }, { agent: 'other', sessionId: 'unknown', threadId: 'unknown' }]);
  assert.deepEqual(restored.conversations('tab').map((row) => [row.id, row.agent]), [['unnamed', 'claude']]);
  assert.equal(restored.history('tab')[0].agent, 'claude');
});
