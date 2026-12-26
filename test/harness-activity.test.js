const assert = require('node:assert/strict');
const test = require('node:test');
const { CodexObserver } = require('../src/codex/codex-events');
const { HookServer } = require('../src/conversations/hooks');
const { wireHooks } = require('../src/conversations/hook-events');
const { EventEmitter } = require('events');
const { tempDir } = require('./support');
const { HarnessRecord } = require('../src/harness/harness-record');
const { overlappingActivity, hookSample } = require('./support/harness-activity');
const model = require('../src/harness-view/model');
const { harnessAgents } = require('../src/agents/providers');

const { callsPerTurn, periodDays, footprint, buildHarness, dayOf } = model;
// The model is told which agents the report counts, as the main process tells the page.
const activity = (record, picked, provider, excluded) => model.activity(record, picked, provider, excluded, harnessAgents());
const aroundChange = (record, change, when, provider, excluded) => model.aroundChange(record, change, when, provider, excluded, harnessAgents());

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
    sessions: 1, turns: 1, tokens: 20, coveredTurns: 1, coveredTokens: 20, tools: { mcpToolCall: 1, collabAgentToolCall: 1 }, agents: { spawnAgent: 1 },
    skills: { review: 1 }, mcp: { server: 1 }, permissions: { commandExecution: 1 }, questions: { tool: 1 },
  });
});

test('Codex token totals and parts use live increments and completed turns only', (t) => {
  const harness = new HarnessRecord({ dataDir: tempDir(t), now: () => now, schedule: () => null });
  const tab = { folder: '/app' };
  const observer = new CodexObserver(() => {}, (event) => harness.takeCodex(tab, event));
  const push = (method, params) => observer.server({ method, params: { threadId: 'chat', ...params } });
  const begin = (id) => push('turn/started', { turn: { id } });
  const end = (id) => push('turn/completed', { turn: { id, status: 'completed' } });
  const sample = (turnId, total, last = total) => push('thread/tokenUsage/updated', { turnId, tokenUsage: { total, last } });
  const usage = () => activity(harness.recordOf(tab.folder), [today], 'all').codex.usage;
  const example = { totalTokens: 261117367, inputTokens: 260687972, cachedInputTokens: 257870367,
    outputTokens: 429395, reasoningOutputTokens: 400000, cacheWriteInputTokens: 2000 };
  observer.load({ id: 'chat', turns: [{ id: 'history' }] }, true);
  sample('history', example);
  begin('one');
  sample('other', example);
  assert.equal(usage().total, null);
  const total = { ...example, totalTokens: example.totalTokens + 100, inputTokens: example.inputTokens + 100 };
  sample('one', total, example);
  sample('one', total, example);
  assert.equal(usage().perTurn, null);
  end('one');
  sample('one', total, example);
  assert.deepEqual(usage(), {
    total: 261117367, classified: 261117367, turns: 1, perTurn: 261117367,
    parts: { cached: 257870367, other: 2817605, output: 429395, hitRate: 257870367 / 260687972 },
  });
  begin('two');
  sample('two', total, example);
  const next = { ...total, totalTokens: total.totalTokens + 10, outputTokens: total.outputTokens + 10 };
  sample('two', next, { totalTokens: 10 });
  sample('two', { ...next, totalTokens: next.totalTokens + 5, cachedInputTokens: next.cachedInputTokens + 2,
    inputTokens: next.inputTokens + 4, outputTokens: next.outputTokens + 1 }, null);
  end('two');
  assert.equal(usage().perTurn, 261117382 / 2);
  assert.deepEqual([usage().parts.cached, usage().parts.other, usage().parts.output], [257870369, 2817607, 429406]);
  begin('three');
  sample('three', { totalTokens: 3 }, { totalTokens: 3 });
  sample('three', { totalTokens: 2 });
  sample('three', { totalTokens: 3 });
  sample('three', { totalTokens: 0 });
  sample('three', { totalTokens: 4 });
  end('three');
  assert.equal(usage().total, 261117389);
  assert.equal(usage().classified, 261117382);
  assert.equal(usage().perTurn, null);
});

test('legacy totals, missing fields, zero input and mismatched days preserve the denominator', () => {
  const { record, now } = overlappingActivity();
  const days = periodDays(30, now);
  const report = (provider) => activity(record, days, provider);
  const first = record.codexDays['2026-12-12'];
  const second = record.codexDays['2026-12-13'];
  first.tokens = 200;
  assert.equal(report('all').codex.usage.parts, null);
  assert.equal(report('all').codex.usage.perTurn, null);
  Object.assign(second, { turns: 1, tokens: 20, tokenParts: { cached: 0, other: 0, output: 20 }, coveredTurns: 1, coveredTokens: 20 });
  const combined = report('all');
  assert.equal(combined.tokens, 220);
  assert.equal(combined.codex.usage.total, combined.tokens);
  assert.equal(combined.codex.usage.classified, 20);
  assert.equal(combined.codex.usage.parts.hitRate, null);
  assert.deepEqual(report('codex').codex.usage, combined.codex.usage);
  assert.equal(report('claude').codex.usage.total, null);
  first.coveredTurns = 1;
  first.coveredTokens = 190;
  second.coveredTokens = 30;
  assert.equal(report('all').codex.usage.perTurn, null);
  first.coveredTokens = 200;
  second.coveredTokens = 20;
  assert.equal(report('all').codex.usage.perTurn, 110);
});

test('a missing baseline and inconsistent components never invent a breakdown', (t) => {
  const harness = new HarnessRecord({ dataDir: tempDir(t), now: () => now, schedule: () => null });
  const observer = new CodexObserver(() => {}, (event) => harness.takeCodex({ folder: '/app' }, event));
  const send = (method, params) => observer.server({ method, params: { threadId: 't', turnId: 'live', ...params } });
  send('turn/started', { turn: { id: 'live' } });
  send('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 100 } } });
  const last = { totalTokens: 10, inputTokens: 8, cachedInputTokens: 9, outputTokens: 2 };
  send('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 110 }, last } });
  send('turn/completed', { turn: { id: 'live', status: 'completed' } });
  const { usage } = activity(harness.recordOf('/app'), [today], 'codex').codex;
  assert.deepEqual(usage, { total: 10, classified: 0, parts: null, perTurn: null, turns: 1 });
});

test('the provider comparison keeps the denominators of both single reports', () => {
  const { record, now } = overlappingActivity();
  const picked = periodDays(30, now);
  record.days['2026-12-13'] = { turns: 66, tools: { Read: 784, mcp__server__tool: 1 }, mcp: { server: 1 } };
  record.codexDays['2026-12-13'] = { turns: 56, tools: { commandExecution: 3786, mcpToolCall: 2 }, mcp: { server: 2 } };
  const all = activity(record, picked, 'all');
  assert.deepEqual([all.tools, all.turns], [4575, 124]);
  assert.deepEqual(all.coverage.map((r) => [r.tools, r.turns, r.mcp, callsPerTurn(r)]),
    [[787, 67, 1, '11.7'], [3788, 57, 2, '66.5']]);
  for (const row of all.coverage) {
    const single = activity(record, picked, row.agent);
    assert.deepEqual(single.coverage, [row]);
    assert.deepEqual([single.turns, single.tools, single.mcp], [row.turns, row.tools, row.mcp]);
  }
});

test('disjoint dates, zero calls, zero turns and missing providers stay distinct', () => {
  const picked = ['2026-12-12', '2026-12-13'];
  const record = { days: { [picked[0]]: { turns: 1 } }, codexDays: { [picked[1]]: { tools: { fileChange: 1 } } } };
  const both = activity(record, picked, 'all');
  assert.equal(both.days, 2);
  assert.deepEqual(both.coverage.map((r) => [r.days, callsPerTurn(r)]), [[1, '0.0'], [1, null]]);
  const missing = activity(record, [picked[0]], 'all').coverage[1];
  assert.deepEqual([missing.days, callsPerTurn(missing)], [0, null]);
  const empty = activity(record, [today], 'all');
  assert.deepEqual(empty.coverage.map((r) => [r.days, callsPerTurn(r)]), [[0, null], [0, null]]);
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

test('three legacy days explain the Stop card without assuming 48 timing samples', () => {
  const data = hookSample();
  const key = 'Stop\tchecks.js';
  const days = data.record.days;
  for (const date of ['2026-12-09', '2026-12-11', '2026-12-12']) {
    days[date] = { hooks: { [key]: { runs: 16, ms: 3601 } } };
  }
  const before = JSON.stringify(data);
  const stop = buildHarness(data, 30, now).lanes.hooks[2];
  const timing = activity(data.record, periodDays(30, now), 'all').timing;
  assert.equal(stop.executions, 48);
  assert.deepEqual(timing.total, { recorded: 10803, samples: 0, measured: 0, partial: true });
  assert.deepEqual(stop.timing, timing.total);
  assert.deepEqual(timing.hooks[key].timing, stop.timing);
  assert.equal(buildHarness(data, 3, now).lanes.hooks[2].timing.recorded, 3601);
  assert.equal(JSON.stringify(data), before);
});

test('count each hook once per day and keep only paired durations for the mean', () => {
  const key = 'Stop\tchecks.js';
  const record = { days: {
    '2026-12-09': { hooks: { [key]: { runs: 3, ms: 105 } }, timings: { [key]: { n: 1, ms: 5 } } },
    '2026-12-11': { hooks: { [key]: { runs: 2, ms: 12 } }, timings: { [key]: { n: 2, ms: 12 } } },
    '2026-12-12': { timings: { [key]: { n: 1, ms: 0 } } },
    '2026-12-13': { hooks: { other: { runs: 1, ms: 0 }, missing: { runs: 1 } } },
  } };
  const timing = activity(record, periodDays(7, now), 'claude').timing;
  assert.deepEqual(timing.total, { recorded: 117, measured: 17, samples: 4, partial: true });
  assert.equal(timing.hooks[key].runs, 6);
  assert.equal(timing.hooks.other.timing.recorded, null);
  assert.equal(timing.hooks.missing.timing.recorded, null);
  const { before, after } = aroundChange(record, '2026-12-10', now, 'all');
  assert.deepEqual(before.timing.total, { recorded: 105, measured: 5, samples: 1, partial: true });
  assert.deepEqual(after.timing.hooks[key].timing, { recorded: 12, measured: 12, samples: 3, partial: false });
  assert.equal(after.timing.total.partial, true);
  const zero = activity(record, ['2026-12-12'], 'claude').timing.total;
  assert.deepEqual(zero, { recorded: 0, measured: 0, samples: 1, partial: false });
  assert.equal(activity(record, periodDays(7, now), 'codex').timing.total.recorded, null);
});

test('missing days, questions, missing timings and provider counts remain distinct', () => {
  const days = ['2026-12-10', '2026-12-11', '2026-12-12', today];
  const record = { days: {
    [days[1]]: { sessions: 3 },
    [days[2]]: { turns: 3, tools: { Bash: 4, SubagentHandback: 1 }, permissions: { AskUserQuestion: 2, Bash: 2 },
      denials: { Bash: 1 }, timings: { Stop: { ms: 20, n: 2 } } },
  }, codexDays: { [days[2]]: { tools: { mcpToolCall: 2 }, turns: 2, permissions: { fileChange: 1 }, mcp: { github: 2 } } } };
  const all = activity(record, days, 'all');
  assert.deepEqual([all.days, all.startsOnly, all.turns, all.tools, all.timing.total.samples, all.timing.total.measured], [2, 3, 5, 6, 2, 20]);
  assert.deepEqual(all.coverage.map((row) => row.requests), [2, 1]);
  assert.equal(all.approvals['Claude Code · Bash'].requests, 2);
  assert.equal(all.approvals['Claude Code · AskUserQuestion'].requests, 0);
  assert.equal(all.approvals['Codex · fileChange'].requests, 1);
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
