// What the conversation store does differently for each agent, and what it tells its listeners and
// writes to tabs.json while doing so (#581).
const assert = require('node:assert/strict');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');

function fixture() {
  let now = 1000;
  const store = new ConversationStore({ now: () => now });
  const claude = (hook_event_name, fields = {}, proc = '101', tab = 'tab') =>
    store.handle(tab, { session_id: 'chat', hook_event_name, ...fields }, proc);
  const codex = (fields = {}, proc = '201', tab = 'tab') => store.handleCodex(tab, { threadId: 'thread', ...fields }, proc);
  const row = (id = 'chat') => store.snapshot().find((session) => session.id === id);
  const thread = () => row('codex:tab:thread');
  return { store, claude, codex, row, thread, advance: (ms = 1) => { now += ms; }, now: () => now };
}

// What the store emits, as the app's listeners hear it, without the live session objects.
function listen(store) {
  const log = [];
  for (const name of ['change', 'state', 'submitted', 'assignment-end', 'restore-failed']) {
    store.on(name, (...args) => log.push([name, ...args]));
  }
  store.on('observe-claude', (session) => log.push(['observe-claude', session.state]));
  store.on('release-claude', (session, transcript) => log.push(['release-claude', transcript, session.transcript,
    session.state, [...store.sessions.values()].includes(session)]));
  return { log, take: () => log.splice(0) };
}

test('a claude that let go of a conversation sends it nothing more until it starts it again', () => {
  const { claude, row } = fixture();
  claude('UserPromptSubmit', { prompt_id: 'p1' });
  claude('SessionEnd');
  claude('PreToolUse', { tool_name: 'Bash', tool_use_id: 't1' });
  claude('Stop');
  assert.deepEqual([row().state, row().owner, row().procs, row().lastOutcome], ['idle', null, [], null]);
  claude('UserPromptSubmit', { prompt_id: 'p2' });
  claude('Stop');
  assert.deepEqual([row().state, row().owner, row().procs], ['done', '101', ['101']]);

  // The same for a claude that moved on to another conversation (/clear).
  claude('UserPromptSubmit', { session_id: 'next' });
  claude('PreToolUse', { tool_name: 'Bash', tool_use_id: 't2' });
  assert.deepEqual([row().state, row().owner], ['idle', null]);
});

test('a Codex thread its app-server closed is taken back by the next event, but not after the process exited', () => {
  const { store, codex, thread } = fixture();
  codex({ state: 'working', conversation: true, started: true, turnId: 'turn' });
  codex({ ended: true });
  assert.deepEqual([thread().state, thread().owner, thread().procs], ['idle', null, []]);
  codex({ state: 'waiting' });
  assert.deepEqual([thread().state, thread().owner, thread().procs], ['waiting', '201', ['201']]);
  store.endProc('201');
  codex({ state: 'working' });
  assert.deepEqual([thread().state, thread().owner], ['idle', null]);
  // A new wrapper can reuse the process ID: only a fresh load takes the thread back.
  codex({ state: 'idle', loaded: true });
  assert.equal(thread().owner, '201');
});

test('a Claude turn’s end is its outcome, and a Codex thread has only the outcome it reports', () => {
  const { claude, codex, row, thread } = fixture();
  claude('UserPromptSubmit', { prompt_id: 'p1' });
  claude('StopFailure');
  assert.deepEqual(row().lastOutcome, { status: 'failed', turnId: 'p1', at: 1000 });
  for (const state of ['working', 'done', 'working', 'error']) codex({ state, turnId: 'turn' });
  assert.equal(thread().lastOutcome, null);
  codex({ state: 'idle', turnId: 'turn', outcome: 'interrupted' });
  assert.deepEqual(thread().lastOutcome, { status: 'interrupted', turnId: 'turn', at: 1000 });
});

test('a Claude conversation lets go of its transcript before its row changes, and only Claude’s does', () => {
  const { store, claude, codex } = fixture();
  const { take } = listen(store);
  const released = () => take().filter(([name]) => name === 'release-claude' || name === 'change');
  const prompt = (proc) => claude('UserPromptSubmit', { transcript_path: 'chat.jsonl' }, proc);
  const release = ['release-claude', 'chat.jsonl', 'chat.jsonl', 'working', true];

  prompt('101');
  take();
  claude('SessionEnd', {}, '101');
  assert.deepEqual(released(), [release, ['change', 'tab']]);
  // A resting row has no transcript to let go of.
  store.clearTab('tab', { keepRows: true });
  assert.deepEqual(released(), [['change', 'tab']]);
  prompt('102');
  take();
  store.endProc('102');
  assert.deepEqual(released(), [release, ['change', 'tab']]);
  prompt('103');
  take();
  store.clearTab('tab', { keepRows: true });
  assert.deepEqual(released(), [release, ['change', 'tab']]);
  prompt('104');
  take();
  store.clearTab('tab');
  assert.deepEqual(released(), [release, ['change', 'tab']]);

  codex({ state: 'working', conversation: true, rollout: 'rollout.jsonl' });
  take();
  store.clearTab('tab');
  assert.deepEqual(released(), [['change', 'tab']]);
});

test('subagent records go when their conversation is resumed in another tab or archived', () => {
  const { store, claude } = fixture();
  const records = () => [store.sessions.get('chat').subagents?.size ?? 0, store.subagentTimeline.tracks.size];
  claude('UserPromptSubmit');
  claude('SubagentStart', { agent_id: 'a1' });
  assert.deepEqual(records(), [1, 1]);
  claude('SessionStart', { source: 'resume' }, '101', 'other');
  assert.deepEqual(records(), [0, 0]);
  claude('SubagentStart', { agent_id: 'a2' }, '101', 'other');
  claude('SubagentStop', { agent_id: 'a1' }, '101', 'other');
  claude('SubagentStop', { agent_id: 'a2' }, '101', 'other');
  claude('Stop', {}, '101', 'other');
  assert.deepEqual(records(), [1, 1]);
  assert.equal(store.archive('other', 'chat'), true);
  assert.deepEqual(records(), [0, 0]);
});

test('Claude’s rules for tasks and subagents leave a Codex thread alone', () => {
  const { store, codex, thread, advance } = fixture();
  codex({ state: 'working', conversation: true });
  const session = store.sessions.get('codex:tab:thread');
  const { take } = listen(store);
  advance(60 * 60 * 1000);
  store.endTasks(session, [{ id: 'task', status: 'completed' }]);
  store.endBackground(session, ['task']);
  assert.equal(store.dismissQuietChildren('tab', 'codex:tab:thread'), false);
  assert.equal(store.dismissSubagent('tab', 'codex:tab:thread', 1), false);
  assert.equal(store.nameSubagent(session, 'task', { type: 'Explore' }), false);
  assert.deepEqual(take(), []);
  assert.equal(thread().state, 'working');
});

test('listeners hear a Claude conversation’s changes in order', () => {
  const { store, claude, advance } = fixture();
  const { take } = listen(store);
  claude('UserPromptSubmit', { prompt_id: 'p1', prompt: 'Go', transcript_path: 'chat.jsonl' });
  assert.deepEqual(take(), [
    ['observe-claude', 'idle'], ['observe-claude', 'idle'], ['state', 'tab', 'chat', 'working'],
    ['submitted', 'tab', 'chat', '101', 'Go'], ['change', 'tab'],
  ]);
  advance();
  claude('SubagentStart', { prompt_id: 'p1', agent_id: 'a1' });
  claude('PermissionRequest', { prompt_id: 'p1', agent_id: 'a1', tool_name: 'Bash', tool_use_id: 't1' });
  claude('Stop', { prompt_id: 'p1', last_assistant_message: 'Done.' });
  assert.deepEqual(take(), [
    ['change', 'tab'],
    ['state', 'tab', 'chat', 'waiting'], ['change', 'tab'],
    ['assignment-end', 'tab', 'chat', '101', 'p1', 'completed', 'Done.'], ['change', 'tab'],
  ]);
  advance();
  store.endTasks(store.sessions.get('chat'), [{ id: 'a1', status: 'completed' }]);
  assert.deepEqual(take(), [['state', 'tab', 'chat', 'done'], ['change', 'tab']]);
  advance();
  // Resumed in another tab, it brings its state into that tab's Activity.
  claude('Stop', {}, '101', 'other');
  claude('SessionStart', { source: 'resume' }, '101', 'other');
  assert.deepEqual(take(), [['change', 'other'], ['state', 'other', 'chat', 'idle'], ['change', 'other']]);
  claude('SessionEnd', {}, '101', 'other');
  assert.deepEqual(take(), [['release-claude', 'chat.jsonl', 'chat.jsonl', 'idle', true], ['change', 'other']]);
  assert.deepEqual(store.timelines(), [{ id: 'chat', completedAt: 1003, spans: [] }]);
});

test('listeners hear a Codex thread’s changes in order', () => {
  const { store, codex, advance } = fixture();
  const { take } = listen(store);
  codex({ state: 'working', conversation: true, started: true, turnId: 'turn', submitted: true, prompt: 'Go' });
  advance();
  codex({ state: 'waiting', turnId: 'turn', pending: [{ kind: 'approval', id: 1 }] });
  advance();
  codex({ state: 'done', turnId: 'turn', outcome: 'completed', report: 'Done.' });
  assert.deepEqual(take(), [
    ['state', 'tab', 'codex:tab:thread', 'working'], ['submitted', 'tab', 'codex:tab:thread', '201', 'Go'], ['change', 'tab'],
    ['state', 'tab', 'codex:tab:thread', 'waiting'], ['change', 'tab'],
    ['state', 'tab', 'codex:tab:thread', 'done'], ['assignment-end', 'tab', 'codex:tab:thread', '201', 'turn', 'completed', 'Done.'],
    ['change', 'tab'],
  ]);
  codex({ restoreFailed: true });
  codex({ ended: true });
  codex({ ended: true, reason: 'deleted' });
  assert.deepEqual(take(), [['restore-failed', 'tab', 'codex:tab:thread'], ['change', 'tab'], ['change', 'tab']]);
  assert.deepEqual(store.timelines(), []);
});

test('tabs.json records a single folder only when known', () => {
  const { store, claude, codex, advance } = fixture();
  claude('UserPromptSubmit', { cwd: 'repo' });
  store.updateTranscript(store.sessions.get('chat'), [
    { type: 'ai-title', aiTitle: 'Generated' }, { type: 'custom-title', customTitle: 'Named' }, { type: 'last-prompt', lastPrompt: 'Go' },
  ]);
  advance();
  claude('SessionStart', { session_id: 'resumed', source: 'resume' }, '102');
  codex({ state: 'working', conversation: true, turnId: 'turn', title: 'Thread', cwd: 'repo', submitted: true, prompt: 'Go' });
  codex({ threadId: 'child', state: 'working', conversation: true, subagent: true, parentThreadId: 'thread',
    agentNickname: 'Nick', agentRole: 'explorer', agentPath: '/root/nick' });
  assert.equal(JSON.stringify(store.history('tab')), '['
    + '{"agent":"claude","sessionId":"chat","title":"Named","aiTitle":"Generated","lastPromptAt":1000,"cwd":"repo","archived":false,"singleFolder":true},'
    + '{"agent":"claude","sessionId":"resumed","title":null,"aiTitle":null,"cwd":null,"archived":false},'
    + '{"agent":"codex","threadId":"thread","turnId":"turn","lastPromptAt":1001,"title":"Thread","cwd":"repo","archived":false,"singleFolder":true},'
    + '{"agent":"codex","threadId":"child","turnId":null,"title":null,"cwd":null,"archived":false,'
    + '"subagent":true,"parentThreadId":"thread","agentNickname":"Nick","agentRole":"explorer","agentPath":"/root/nick"}'
    + ']');
});

test('saved rows of both agents come back with their fields, and unreadable ones are skipped', () => {
  const { store, claude, now } = fixture();
  store.restoreHistory('tab', [
    { agent: 'claude', sessionId: 'claude-1', title: 'Named', aiTitle: 'Generated', cwd: 'repo', prompt: 'Go' },
    { agent: 'codex', threadId: 'thread-123456789', turnId: 'turn', title: 7, subagent: true, parentThreadId: 'parent' },
    { agent: null, sessionId: 'no-agent', archived: true },
    { agent: 'claude', threadId: 'codex-field' }, { agent: 'codex', sessionId: 'claude-field' },
    { agent: 'claude', sessionId: '../bad' }, { agent: 'codex', threadId: 7 }, { agent: 'codex', threadId: 'x'.repeat(201) },
    { agent: 'codex', threadId: { toString: 1 } },
    // An agent nobody knows, however it is spelled, has no row. Its prompt still orders later ones.
    ...['other', 'constructor', '__proto__', '', ['claude'], 7].map((agent) =>
      ({ agent, sessionId: 'unknown', threadId: 'unknown', lastPromptAt: now() + 5000 })),
    { agent: 'claude', sessionId: 'claude-1', title: 'Twice' },
    { agent: 'claude', sessionId: 'claude-2' },
  ]);
  const common = { state: 'idle', since: 1000, unread: false, agent: 'claude' };
  assert.deepStrictEqual(store.conversations('tab'), [
    { id: 'claude-1', title: 'Named', prompt: 'Go', ...common, cwd: 'repo' },
    { id: 'codex:tab:thread-123456789', title: null, prompt: null, ...common, cwd: null,
      agent: 'codex', threadId: 'thread-123456789', turnId: 'turn', subagent: true, parentThreadId: 'parent',
      agentNickname: null, agentRole: null, agentPath: null },
    { id: 'claude-2', title: null, savedLabel: 'Claude · claude-2', prompt: null, ...common, cwd: null },
  ]);
  // The order the rows were saved in, with no number spent on a skipped one.
  assert.deepEqual([...store.sessions.values()].map((session) => session.seq), [1, 2, 3, 4]);
  claude('UserPromptSubmit');
  assert.equal(store.tabPromptAt('tab'), now() + 1);
});
