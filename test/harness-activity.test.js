const assert = require('node:assert/strict');
const test = require('node:test');
const { CodexObserver } = require('../src/codex/codex-events');
const { HookServer } = require('../src/conversations/hooks');
const { wireHooks } = require('../src/conversations/hook-events');
const { EventEmitter } = require('events');
const { tempDir } = require('./support');
const { HarnessRecord } = require('../src/harness/harness-record');
const { overlappingActivity } = require('./support/harness-activity');
const { activity, periodDays, aroundChange, footprint, buildHarness, dayOf } = require('../src/harness-view/model');

const now = new Date(2026, 11, 14, 12).getTime();
const today = dayOf(now);

test('only projected live Codex counters reach the local harness', (t) => {
  const hooks = new HookServer();
  const harness = new HarnessRecord({ dataDir: tempDir(t), now: () => now, schedule: () => null });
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
  assert.equal(harness.recordOf('/app').codexDays, undefined);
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

test('coverage counts dates once and keeps starts separate from turns and tools', () => {
  const { record, now, excludedDays } = overlappingActivity();
  const picked = periodDays(30, now);
  const report = (provider) => activity(record, picked, provider, excludedDays);
  const all = report('all');
  assert.deepEqual([all.selected, all.days, all.active, all.startsOnly], [30, 6, 4, 6]);
  for (const row of all.coverage) {
    const single = report(row.agent);
    assert.deepEqual(single.coverage, [row]);
    assert.deepEqual([single.days, single.active], [row.days, row.active]);
  }
  const [claude, codex] = all.coverage;
  assert.deepEqual([claude.days, claude.active, claude.comparable, claude.excluded], [6, 3, 3, excludedDays]);
  assert.deepEqual([codex.days, codex.active, codex.comparable, codex.excluded], [2, 2, 1, []]);
  assert.equal(codex.start, Date.parse(record.counting.codex));
  assert.deepEqual(activity(record, periodDays(7, now), 'claude', excludedDays).coverage[0].excluded, []);
  assert.equal(activity(record, ['2026-12-14'], 'all').days, 0);
});

test('comparisons need repeated active dates on both sides for every selected provider', () => {
  const { record, now, excludedDays } = overlappingActivity();
  const compare = (agent) => aroundChange(record, '2026-12-10', now, agent, excludedDays);
  const { before, after } = compare('all');
  assert.deepEqual([before.selected, before.days, before.active, before.coverage[0].excluded], [3, 2, 1, excludedDays]);
  assert.deepEqual([after.days, after.active, after.coverage[1].comparable], [3, 3, 1]);
  assert.equal(compare('claude').limited, true);
  record.days['2026-12-08'].turns = 1;
  assert.equal(compare('claude').limited, false);
  assert.equal(compare('all').limited, true);
  assert.equal(compare('codex').limited, true);
  record.counting.tools = new Date(2026, 11, 8, 0, 1).toISOString();
  assert.equal(compare('claude').limited, true);
  assert.equal(compare('claude').before.coverage[0].comparable, 1);
  delete record.counting.turns;
  assert.equal(compare('claude').before.coverage[0].start, null);
  assert.equal(compare('claude').before.active, 2);
  const edge = aroundChange(record, '2026-12-12', now, 'claude');
  assert.equal(edge.limited, true);
  assert.deepEqual([edge.before.selected, edge.after.selected], [1, 1]);
});

test('missing days, questions, missing timings and provider counts remain distinct', () => {
  const days = ['2026-12-10', '2026-12-11', '2026-12-12', today];
  const record = { days: {
    [days[1]]: { sessions: 3 },
    [days[2]]: { turns: 3, tools: { Bash: 4, SubagentHandback: 1 }, permissions: { AskUserQuestion: 2, Bash: 2 },
      denials: { Bash: 1 }, timings: { Stop: { ms: 20, n: 2 } } },
  }, codexDays: { [days[2]]: { tools: { mcpToolCall: 2 }, turns: 2, permissions: { fileChange: 1 }, mcp: { github: 2 } } } };
  const all = activity(record, days, 'all');
  assert.deepEqual([all.days, all.startsOnly, all.turns, all.tools, all.timed, all.ms], [2, 3, 5, 6, 2, 20]);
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
  assert.deepEqual(buildHarness({ design, record }, 7, now).findings, []);
});

test('only active Claude dates after skill availability support an absence finding', () => {
  const { record, now } = overlappingActivity();
  const file = '.claude/skills/review/SKILL.md';
  const node = { id: 'skill:review', lane: 'skills', scope: 'repo', name: 'review', file, available: new Date(2026, 11, 13, 12).getTime() };
  const design = { nodes: [node], edges: [] };
  record.days['2026-12-14'] = { sessions: 2, reads: { [file]: 4 } };
  record.codexDays['2026-12-13'].skillReads = { '.agents/skills/review/SKILL.md': 22 };
  record.codexDays['2026-12-13'].skills = { review: 2 };
  const report = (days) => buildHarness({ design, record }, days, now);
  for (const days of [7, 30]) {
    assert.deepEqual(report(days).findings, []);
    assert.equal(report(days).lanes.skills[0].used, null);
  }
  record.days['2026-12-14'].tools = { Read: 1 };
  record.days['2026-12-14'].skillReads = { [file]: 1, ['~/' + file]: 3 };
  for (const days of [7, 30]) {
    assert.deepEqual(report(days).findings.map((f) => [f.type, f.reads]), [['skill-unobserved', 1]]);
    const a = activity(record, periodDays(days, now), 'all');
    assert.deepEqual(a.coverage.map((r) => r.invocations), [{}, { review: 2 }]);
    assert.deepEqual(a.coverage.map((r) => r.reads), [record.days['2026-12-14'].skillReads, record.codexDays['2026-12-13'].skillReads]);
  }
  record.days['2026-12-14'].commands = { review: 1 };
  assert.deepEqual(report(7).findings, []);
  design.nodes.push({ ...node, scope: 'user' });
  assert.deepEqual(report(7).lanes.skills.map((c) => [c.used, c.evidence.reads]), [[null, 1], [null, 3]]);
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
