const assert = require('node:assert/strict');
const test = require('node:test');
const { CodexObserver } = require('../src/codex/codex-events');
const { HookServer } = require('../src/conversations/hooks');
const { wireHooks } = require('../src/conversations/hook-events');
const { EventEmitter } = require('events');
const { HarnessRecord } = require('../src/harness/harness-record');
const { activity, aroundChange, footprint, buildHarness, dayOf } = require('../src/harness-view/model');

const now = new Date(2026, 11, 14, 12).getTime();
const today = dayOf(now);

test('only projected live Codex counters reach the local harness', () => {
  const hooks = new HookServer();
  const harness = new HarnessRecord({ dataDir: null, now: () => now, schedule: () => null });
  const tab = { folder: '/app', server: 'running' };
  wireHooks({ hooks, harness, helperRegistered: () => {}, tabs: new Map([['tab', tab]]), sessions: new EventEmitter() });
  const observer = new CodexObserver(() => {}, (message) => {
    assert.ok(!JSON.stringify(message).includes('SECRET'));
    hooks.receive('codex', 'tab', 'proc', JSON.stringify(message));
  });
  const push = (method, extra = {}, id = undefined) => observer.server({ method, params: { threadId: 't', turnId: 'turn', ...extra }, id });
  const item = (type, extra = {}) => push('item/completed', { item: { type, id: type, arguments: 'SECRET', ...extra } });
  observer.load({ id: 't', turns: [{ id: 'old', items: [{ type: 'fileChange' }] }] }, true);
  item('fileChange');
  assert.equal(harness.find('/app'), undefined);
  push('turn/started', { turn: { id: 'turn' } });
  push('turn/started', { turn: { id: 'turn' } });
  push('item/commandExecution/requestApproval', {}, 0);
  push('item/commandExecution/requestApproval', {}, 0);
  push('item/tool/requestUserInput', {}, 1);
  item('userMessage', { content: [{ type: 'skill', name: 'review' }, { type: 'text', text: 'SECRET' }] });
  item('mcpToolCall', { server: 'server' });
  item('mcpToolCall', { server: 'server' });
  item('collabAgentToolCall', { tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['child'] });
  for (const n of [1010, 1010, 1020]) push('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: n }, last: { totalTokens: 10 } } });
  push('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  push('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  item('fileChange');
  harness.takeCodex(tab, { kind: 'tools', name: 'SECRET input', value: 1 });
  harness.takeCodex(tab, { kind: 'tokens', value: -1 });
  const saved = harness.recordOf('/app');
  assert.deepEqual(saved.days, {});
  assert.deepEqual(saved.codexDays[today], {
    sessions: 1, turns: 1, tokens: 20, tools: { mcpToolCall: 1, collabAgentToolCall: 1 }, agents: { spawnAgent: 1 },
    skills: { review: 1 }, mcp: { server: 1 }, permissions: { commandExecution: 1 }, questions: { tool: 1 },
  });
});

test('old days, questions, missing timings and provider counts remain distinct', () => {
  const days = ['2026-12-10', '2026-12-11', '2026-12-12', today];
  const record = { rebuilt: { until: new Date(2026, 11, 10, 11).toISOString() }, days: {
    [days[0]]: { turns: 100 },
    [days[1]]: { sessions: 3 },
    [days[2]]: { turns: 3, tools: { Bash: 4, SubagentHandback: 1 }, permissions: { AskUserQuestion: 2, Bash: 2 },
      denials: { Bash: 1 }, timings: { Stop: { ms: 20, n: 2 } } },
  }, codexDays: { [days[2]]: { tools: { mcpToolCall: 2 }, turns: 2, permissions: { fileChange: 1 }, mcp: { github: 2 } } } };
  const all = activity(record, days, 'all');
  assert.deepEqual([all.days, all.excluded, all.startsOnly, all.turns, all.tools, all.timed, all.ms], [2, 1, 3, 5, 6, 2, 20]);
  assert.deepEqual(all.history, [{ day: days[2], requests: 3, questions: 2, denials: 1 }]);
  assert.equal(all.approvals['Codex · fileChange'].denials, null);
  assert.equal(activity(record, days, 'claude').tools, 4);
  assert.equal(activity(record, days, 'codex').tools, 2);
  const around = aroundChange(record, days[1], now, 'all');
  assert.equal(around.before.days, 0);
  assert.equal(around.after.turns, 5);
  assert.equal(around.after.from, '2026-12-12');
  assert.equal(around.after.to, '2026-12-13');
  assert.equal(aroundChange(record, '2026-12-13', now, 'all'), null);
});

test('no repeat or unused finding from uncorrelated totals or a start alone', () => {
  const design = { nodes: [{ id: 'skill:test', lane: 'skills', name: 'test' }], edges: [] };
  const record = { days: { [today]: { sessions: 2 } } };
  assert.deepEqual(buildHarness({ design, record }, 7, now).findings, []);
  record.days[today] = { turns: 1, reads: { 'CLAUDE.md': 1 }, instructions: { 'CLAUDE.md': { sessions: 2 } } };
  assert.deepEqual(buildHarness({ design, record }, 7, now).findings.map((f) => f.type), ['skill-unused']);
});

test('the footprint excludes conditional files and counts shared or cyclic imports once', () => {
  const nodes = ['root', 'rule', 'import', 'path-rule', 'nested', 'import'].map((how, id) => ({ lane: 'context', how, id, tokens: 12 }));
  nodes.push({ id: 'ctx:AGENTS.md', lane: 'context', how: 'codex', tokens: 8 });
  const edges = [[0, 2], [1, 2], [2, 0], [3, 5]].map(([from, to]) => ({ kind: 'import', from, to }));
  assert.deepEqual(footprint({ nodes, edges }), { claude: 36, agents: 8 });
});

test('old and new spawn messages count each child once, even without turnId', () => {
  const counts = [];
  const observer = new CodexObserver(() => {}, (event) => counts.push(event));
  const send = (method, params) => observer.server({ method, params: { threadId: 'parent', ...params } });
  const activity = (agentThreadId, kind = 'started', phase = 'completed') => send('item/' + phase, {
    item: { id: 'call-' + kind, type: 'subAgentActivity', kind, agentThreadId },
  });
  activity('before');
  send('turn/started', { turn: { id: 'one' } });
  activity('child', 'started', 'started');
  activity('child');
  activity('other');
  activity('parent');
  activity('unknown', 'closed');
  send('item/completed', { item: { id: 'legacy', type: 'collabAgentToolCall', tool: 'spawnAgent',
    status: 'completed', receiverThreadIds: ['child', 'third'] } });
  send('turn/completed', { turn: { id: 'one', status: 'completed' } });
  activity('late');
  send('turn/started', { turn: { id: 'two' } });
  activity('child');
  assert.equal(counts.filter((c) => c.kind === 'agents').length, 3);
  assert.equal(counts.filter((c) => c.kind === 'tools').length, 1);
});
