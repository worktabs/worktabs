const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { ClaudeObserver, TITLE_TAIL_BYTES } = require('../src/conversations/claude-observer');
const { RolloutProgress, TAIL_BYTES } = require('../src/conversations/activity-recovery');
const { CodexObserver } = require('../src/codex/codex-events');

const root = path.resolve('demo', 'sessions');
const rollout = (id) => path.join(root, '2026', '12', '01', 'rollout-2026-12-01-' + id + '.jsonl');
const date = (seconds) => new Date(seconds * 1000).toISOString();
const line = (record) => JSON.stringify(record) + '\n';
const codexLine = (seconds, turn_id = 'turn') => line({ timestamp: date(seconds), type: 'event_msg',
  payload: { type: 'agent_message', turn_id, message: 'PRIVATE' } });

function fixture(t, homeOf = undefined) {
  let seconds = 0;
  const store = new ConversationStore({ now: () => seconds * 1000 });
  let content = Buffer.alloc(0);
  let failed = false;
  const probes = [], ranges = [];
  const rollouts = new RolloutProgress({ root, homeOf, stat: (file) => {
    probes.push(file);
    return { size: content.length, ino: 1 };
  } });
  const observer = new ClaudeObserver(store, {
    rollouts, alive: () => true, schedule: () => null, cancel: () => {},
    size: () => content.length,
    range: (file, start, end) => {
      ranges.push([file, start, end]);
      if (failed) throw new Error('busy');
      return content.subarray(start, end);
    },
  }).start();
  t.after(() => observer.stop());
  const wrapper = new CodexObserver((event) => store.handleCodex('tab', event, '1'));
  const send = (method, fields, id) => wrapper.server({ method, params: { threadId: 'chat', ...fields }, id });
  const start = () => {
    send('thread/started', { thread: { id: 'chat', path: rollout('chat') } });
    send('turn/started', { turn: { id: 'turn' } });
    send('item/started', { item: { type: 'commandExecution', id: 'cmd' } });
  };
  const hook = (hook_event_name, extra = {}) => store.handle('tab', {
    session_id: 'chat', hook_event_name, transcript_path: 'claude', prompt_id: 'turn', ...extra,
  }, '1');
  const at = (s) => { seconds = s; };
  const poll = async (s) => { at(s); await observer.poll(); };
  return { store, observer, probes, ranges, send, start, hook, poll, at, row: () => store.snapshot()[0],
    write: (text) => { content = Buffer.from(text); }, fail: (value) => { failed = value; } };
}

test('Codex recovery reads only the active home of the tab', async t => {
  const work = path.resolve('work');
  const f = fixture(t, id => id === 'tab' ? work : undefined);
  f.start();
  await f.poll(65);
  assert.deepEqual(f.probes, []);
  const file = rollout('chat').replace(root, path.join(work, 'sessions'));
  f.store.sessions.get('codex:tab:chat').rollout = file;
  await f.poll(100);
  assert.deepEqual(f.probes, [file]);
});

test('a quiet command is protected through silence, a long approval and later progress', async (t) => {
  const f = fixture(t);
  f.start();
  f.at(10);
  f.send('item/commandExecution/outputDelta', { turnId: 'turn', itemId: 'cmd', delta: 'PRIVATE' });
  await f.poll(70);
  assert.equal(f.row().estimate.possibleStall, false);
  await f.poll(670);
  assert.equal(f.row().estimate.possibleStall, true);
  assert.equal(f.row().currentState, 'working');
  assert.equal(f.row().lastOutcome, null);
  assert.equal(f.row().activity.kind, 'command');
  f.send('item/commandExecution/requestApproval', { itemId: 'cmd', turnId: 'turn' }, 42);
  const stats = f.probes.length;
  await f.poll(3600);
  assert.equal(f.probes.length, stats);
  assert.equal(f.row().estimate.possibleStall, false);
  assert.deepEqual(f.row().pendingRequests, [{ id: 42, kind: 'approval' }]);
  f.send('serverRequest/resolved', { requestId: 42 });
  assert.equal(f.row().estimate.possibleStall, false);
  f.write(codexLine(4200));
  await f.poll(4260);
  assert.equal(f.row().estimate.observedAt, 4200000);
  assert.equal(f.row().activity.lastProgressAt, 10000);
  assert.equal(f.row().estimate.possibleStall, false);
  assert.equal(f.row().lastOutcome, null);
  f.store.endProc('1');
  const before = f.probes.length;
  await f.poll(5000);
  assert.equal(f.row().estimate, null);
  assert.equal(f.row().lastOutcome, null);
  assert.equal(f.probes.length, before);
  assert.doesNotMatch(JSON.stringify([f.row(), f.store.history('tab')]), /PRIVATE|rollout|observedAt.*4200000/);
});

test('Codex uses bounded offsets, complete records, a current turn and original times', async (t) => {
  const f = fixture(t);
  f.start();
  const context = line({ type: 'turn_context', payload: { turn_id: 'turn' } });
  const item = line({ type: 'response_item', timestamp: date(40), payload: { type: 'function_call_output', output: 'PRIVATE' } });
  const prefix = 'x'.repeat(TAIL_BYTES * 3) + '\n' + codexLine(50, 'old') + context;
  f.write(prefix + item.slice(0, -3));
  await f.poll(59);
  assert.equal(f.probes.length, 0);
  await f.poll(60);
  assert.equal(f.ranges[0][2] - f.ranges[0][1], TAIL_BYTES);
  assert.equal(f.row().estimate.observedAt, null);
  f.write(prefix + item);
  f.fail(true);
  await f.poll(90);
  assert.equal(f.row().estimate.observedAt, null);
  f.fail(false);
  await f.poll(120);
  assert.deepEqual(f.ranges[1], f.ranges[2]);
  assert.equal(f.ranges[2][2] - f.ranges[2][1], 3);
  assert.equal(f.row().estimate.observedAt, 40000);
  f.write(item + codexLine(33) + codexLine(40) + codexLine(90, 'old') + codexLine(9999));
  await f.poll(150);
  assert.equal(f.row().estimate.observedAt, 40000);
  assert.equal(f.ranges.at(-1)[1], 0);
  f.write(codexLine(151));
  await f.poll(180);
  assert.equal(f.row().estimate.observedAt, 151000);
  await f.poll(211);
  assert.equal(f.ranges.length, 5);
  assert.doesNotMatch(JSON.stringify([f.row(), f.store.history('tab')]), /PRIVATE|rollout/);
});

test('Claude only accepts new progress from this prompt and its active children', async (t) => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  f.hook('SubagentStart', { agent_id: 'child' });
  await f.poll(0);
  const progress = (s, fields) => line({ type: 'assistant', promptId: 'turn', sessionId: 'chat',
    timestamp: date(s), message: { content: 'PRIVATE' }, ...fields });
  const first = progress(10, { agentId: 'child' });
  f.write(first.slice(0, -1));
  await f.poll(20);
  assert.equal(f.row().estimate.observedAt, null);
  f.write(first + progress(15, { agentId: 'other' }) + progress(16, { promptId: 'old' }) +
    progress(17, { sessionId: 'other' }) + progress(18, { isSidechain: true }) + first);
  await f.poll(30);
  assert.equal(f.row().estimate.observedAt, 10000);
  f.hook('PermissionRequest', { tool_use_id: 'a' });
  f.write('');
  await f.poll(40);
  f.write(line({ type: 'user', promptId: 'old', text: '[Request interrupted by user]' }) +
    progress(45, { message: { content: '[Request interrupted by user]' } }));
  await f.poll(1200);
  assert.equal(f.row().currentState, 'waiting');
  assert.equal(f.row().estimate.possibleStall, false);
  assert.equal(f.row().estimate.observedAt, 45000);
  f.hook('UserPromptSubmit', { prompt_id: 'next' });
  assert.equal(f.row().estimate.observedAt, null);
  f.write('x'.repeat(TITLE_TAIL_BYTES * 3));
  await f.poll(1300);
  assert.ok(f.ranges.every(([, a, b]) => b - a <= TITLE_TAIL_BYTES));
  assert.doesNotMatch(JSON.stringify(f.store.history('tab')), /PRIVATE|observedAt/);
});

test('an explicit interruption before the progress tail still reaches the current prompt', async (t) => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  await f.poll(1);
  f.write(line({ sessionId: 'chat', promptId: 'turn', type: 'user',
    message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + 'x'.repeat(TAIL_BYTES) + '\n');
  await f.poll(2);
  assert.equal(f.row().lastOutcome.status, 'interrupted');
  assert.equal(f.row().estimate, null);
});

test('a closed or superseded thread cannot receive an outstanding read', async (t) => {
  for (const action of ['close', 'stop', 'next']) {
    const f = fixture(t);
    f.start();
    f.write(codexLine(50));
    const work = f.store.sessions.values().next().value.work;
    f.observer.range = () => {
      if (action === 'close') f.store.clearTab('tab');
      if (action === 'stop') f.observer.stop();
      if (action === 'next') f.send('turn/started', { turn: { id: 'next' } });
      return Buffer.from(codexLine(50));
    };
    await f.poll(100);
    assert.equal(work.observedAt, undefined);
  }
});

test('only local active rollouts are probed with a fair per-poll limit', async (t) => {
  const f = fixture(t);
  f.store.restoreHistory('tab', [{ agent: 'codex', threadId: 'saved', turnId: 'turn' }]);
  const add = (id, proc, extra) => f.store.handleCodex('tab', {
    threadId: id, turnId: 'turn', started: true, state: 'working', rollout: rollout(id), ...extra,
  }, proc);
  add('wsl', 'wsl:Ubuntu:1');
  add('wrong', '1', { rollout: rollout('different') });
  add('private', '1', { ephemeral: true });
  add('outside', '1', { rollout: path.resolve('other', 'rollout-2026-outside.jsonl') });
  add('asleep', '1', { state: 'idle' });
  for (let i = 0; i < 12; i++) add('local' + i, '1');
  for (const s of [60, 62, 64]) await f.poll(s);
  assert.deepEqual(f.probes, Array.from({ length: 12 }, (_, i) => rollout('local' + i)));
  assert.equal(f.ranges.length, 0);
  f.store.clearTab('tab', { keepRows: true });
  await f.poll(600);
  assert.equal(f.probes.length, 12);
});
