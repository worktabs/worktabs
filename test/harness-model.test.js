const assert = require('node:assert/strict');
const test = require('node:test');
const { inZone } = require('./support');
const { hookSample, instructionSample } = require('./support/harness-activity');
const { reportItem, buildHarness, dayOf, periodDays, summed, skillUse } = require('../src/harness-view/model');

// Noon on a local day, so the period does not depend on the time zone of the machine.
const NOW = new Date(2026, 11, 12, 12).getTime();

test('an instruction map counts only loads with a known parent on each path', () => {
  const data = instructionSample();
  const map = buildHarness(data, 7, NOW).instructions;
  const usage = map.get('ctx:docs/usage.md');
  assert.equal(usage.loaded, 15);
  assert.equal(usage.unassigned, 0);
  assert.deepEqual(usage.parents.map((e) => [e.from, e.loads]), [['ctx:CLAUDE.md', 12], ['ctx:docs/dev.md', 3]]);
  assert.equal(map.get('ctx:docs/dev.md').parents[0].loads, 7);
  const link = map.get('ctx:AGENTS.md').parents[0];
  assert.deepEqual([link.imported, link.linked, link.loads], [false, true, null]);
  assert.equal(map.has('ctx:old.md'), false);
  const month = buildHarness(data, 30, NOW).instructions;
  const past = month.get(usage.id);
  assert.deepEqual([past.loaded, past.unassigned], [18, 2]);
  assert.deepEqual(past.parents[2], { from: 'ctx:old.md', to: usage.id, imported: false, linked: false, loads: 1 });
  assert.equal(month.get('ctx:old.md').current, false);
  assert.equal(month.get('ctx:old.md').loaded, null);
  data.record.days = {};
  assert.equal(buildHarness(data, 7, NOW).instructions.get(usage.id).loaded, null);
});

test('shared paths, duplicate declarations, mentions and cycles never inflate a load', () => {
  const data = instructionSample();
  const edges = data.design.edges;
  edges.push(edges[0], { ...edges[0], kind: 'link' },
    { from: 'ctx:docs/usage.md', to: 'ctx:CLAUDE.md', kind: 'import' },
    { from: 'ctx:docs/dev.md', to: 'ctx:docs/dev.md', kind: 'link' },
    { from: 'ctx:CLAUDE.md', to: 'skill:deploy', kind: 'mention' });
  const map = buildHarness(data, 7, NOW).instructions;
  assert.equal(map.size, 4);
  assert.equal(map.get('ctx:CLAUDE.md').children.length, 2);
  const [edge] = map.get('ctx:docs/usage.md').parents;
  assert.deepEqual([edge.imported, edge.linked, edge.loads], [true, true, 12]);
  assert.equal(map.get('ctx:CLAUDE.md').parents[0].loads, null);
  assert.equal(map.get('ctx:docs/dev.md').children.length, 3);
  data.design.edges = [];
  data.record.days = { '2026-12-10': { loads: { 'docs/usage.md': { from: { 'older.md': 2 } } } } };
  const legacy = buildHarness(data, 7, NOW).instructions.get('ctx:docs/usage.md');
  assert.deepEqual([legacy.loaded, legacy.parents[0].loads, legacy.unassigned], [2, 2, 0]);
  data.record.days = { '2026-12-10': { sessions: 1 } };
  const alone = buildHarness(data, 7, NOW).instructions.get('ctx:CLAUDE.md');
  assert.deepEqual([alone.parents, alone.children, alone.loaded], [[], [], 0]);
});

test('selection follows a finding and its file through refresh and clears removed subjects', () => {
  const card = { id: 'ctx:docs/usage.md' };
  const link = { id: card.id, type: 'link-not-import' };
  const read = { id: card.id, type: 'read-not-loaded' };
  const summary = { id: null, type: 'subagents-reload' };
  const view = { lanes: { context: [card] }, findings: [link, read, summary] };
  assert.deepEqual(reportItem(view, card.id, read.type), { card, finding: read });
  assert.equal(reportItem(view, null, summary.type).finding, summary);
  view.findings.reverse();
  assert.equal(reportItem(view, card.id, link.type).finding, link);
  view.findings = [];
  assert.equal(reportItem(view, null, summary.type), null);
  assert.deepEqual(reportItem(view, card.id, read.type), { card, finding: null });
  view.lanes.context = [];
  assert.equal(reportItem(view, card.id, read.type), null);
});

test('skill comparisons include typed uses and distinguish missing records', () => {
  const record = { days: {
    '2026-11-12': { skills: { deploy: 20 } },
    '2026-12-01': { commands: { deploy: 1 }, skills: { deploy: 2 } },
  } };
  const skill = { name: 'deploy', file: '.claude/skills/deploy/SKILL.md', available: NOW - 10 * 86400000 };
  assert.equal(skillUse(record, skill, 7, NOW).count, null);
  assert.equal(skillUse(record, skill, 30, NOW).count, 3);
  record.days['2026-12-10'] = { sessions: 1 };
  assert.equal(skillUse(record, skill, 7, NOW).count, null);
  const since = new Date(skill.available).toISOString();
  record.counting = { turns: since, tools: since };
  assert.equal(skillUse(record, skill, 7, NOW).count, null);
  record.days['2026-12-10'].turns = 1;
  assert.equal(skillUse(record, skill, 7, NOW).count, 0);
  assert.deepEqual(buildHarness({ ...harness(), record: { days: {} } }, 30, NOW).findings, []);
});

test('the period is the days that end today, by the calendar', () => {
  assert.deepEqual(periodDays(3, NOW), ['2026-12-10', '2026-12-11', '2026-12-12']);
  assert.equal(periodDays(30, NOW)[0], '2026-11-13');
  assert.equal(periodDays(30, NOW).length, 30);
});

// Half an hour past or before local midnight, where the UTC date differs; the last two cases follow
// a clock change. The days are written out so that a date mistake in the code cannot also be in them.
for (const [zone, now, clock, days] of [
  ['Asia/Tokyo', '2026-12-31T15:30:00Z', 'Jan 01 2027 00:30:00 GMT+0900', ['2026-12-30', '2026-12-31', '2027-01-01']],
  ['Asia/Tokyo', '2028-02-29T15:30:00Z', 'Mar 01 2028 00:30:00 GMT+0900', ['2028-02-28', '2028-02-29', '2028-03-01']],
  ['America/New_York', '2027-01-01T04:30:00Z', 'Dec 31 2026 23:30:00 GMT-0500', ['2026-12-29', '2026-12-30', '2026-12-31']],
  ['America/New_York', '2026-03-10T03:30:00Z', 'Mar 09 2026 23:30:00 GMT-0400', ['2026-03-07', '2026-03-08', '2026-03-09']],
  ['America/New_York', '2026-11-03T04:30:00Z', 'Nov 02 2026 23:30:00 GMT-0500', ['2026-10-31', '2026-11-01', '2026-11-02']],
]) {
  test(`the period ends on ${days[2]}, the local date in ${zone}`, (t) => {
    inZone(t, zone);
    const time = Date.parse(now);
    assert.ok(new Date(time).toString().includes(clock));
    assert.deepEqual(periodDays(3, time), days);
    assert.equal(dayOf(time), days[2]);
  });
}

test('the sums take, for each file and day, the larger of the hook and the transcript counts', () => {
  const record = { days: {
    '2026-12-11': { sessions: 2, turns: 3, tools: { Read: 4, SubagentHandback: 1 },
      loads: { 'CLAUDE.md': { type: 'Project', reasons: { session_start: 2, compact: 1 } } },
      instructions: { 'CLAUDE.md': { type: 'Project', sessions: 2 }, 'MEMORY.md': { type: 'AutoMem', sessions: 2 } } },
    '2026-12-12': { sessions: 1, instructions: { 'CLAUDE.md': { type: 'Project', sessions: 1 } } },
  } };
  const s = summed(record, ['2026-12-10', '2026-12-11', '2026-12-12']);
  assert.deepEqual(s.days, ['2026-12-11', '2026-12-12']);
  assert.equal(s.sessions, 3);
  assert.deepEqual(s.loaded, { 'CLAUDE.md': 4, 'MEMORY.md': 2 });
  assert.deepEqual(s.tools, { Read: 4 }, 'a subagent handing back is not a tool call of its own');
  assert.deepEqual(s.toolsByDay['2026-12-11'].tools, { Read: 4 });
});

// A design with one of each kind, and a record that used some of them.
function harness() {
  const design = {
    nodes: [
      { id: 'ctx:CLAUDE.md', lane: 'context', scope: 'repo', key: 'CLAUDE.md', how: 'root', tokens: 100, bytes: 400 },
      { id: 'ctx:AGENTS.md', lane: 'context', scope: 'repo', key: 'AGENTS.md', how: 'import', tokens: 2000, bytes: 8000 },
      { id: 'ctx:docs/notes.md', lane: 'context', scope: 'repo', key: 'docs/notes.md', how: 'nested', tokens: 50, bytes: 200 },
      { id: 'agent:reviewer', lane: 'commands', kind: 'agent', scope: 'repo', name: 'reviewer' },
      { id: 'skill:deploy', lane: 'skills', scope: 'repo', name: 'deploy', description: 'Ship it' },
      { id: 'skill:deploy', lane: 'skills', scope: 'user', name: 'deploy', description: 'Mine' },
      { id: 'mcp:my.server', lane: 'skills', kind: 'mcp', scope: 'repo', name: 'my.server' },
      { id: 'hook:Stop\tnode check.js', lane: 'hooks', scope: 'repo', event: 'Stop', matcher: '', name: 'check.js', command: 'node check.js' },
      { id: 'hook:PostToolUse\tnode fmt.js', lane: 'hooks', scope: 'repo', event: 'PostToolUse', matcher: 'Edit|Write', name: 'fmt.js', command: 'node fmt.js' },
      { id: 'hook:SessionStart\tsetup.sh', lane: 'hooks', scope: 'repo', event: 'SessionStart', matcher: '', name: 'setup.sh', command: 'setup.sh' },
    ],
    edges: [
      { from: 'ctx:CLAUDE.md', to: 'ctx:AGENTS.md', kind: 'import' },
      { from: 'ctx:CLAUDE.md', to: 'ctx:docs/notes.md', kind: 'link' },
      { from: 'ctx:AGENTS.md', to: 'skill:deploy', kind: 'mention', line: 7 },
    ],
  };
  const record = {
    counting: { loads: new Date(2026, 11, 11, 9).toISOString() },
    days: {
      // Earlier observation.
      '2026-12-10': {
        sessions: 1, turns: 2, tools: { Edit: 3, Agent: 1 }, agents: { 'general-purpose': 1 },
        instructions: { 'CLAUDE.md': { type: 'Project', sessions: 1 } },
        subagentLoads: { 'AGENTS.md': { type: 'Project', loads: 1 } },
        hooks: {
          'Stop\tnode check.js': { runs: 2, ms: 300, results: { hook_success: 2 } },
          'PreToolUse\told-hook.sh': { runs: 5, ms: 0, results: {} },
          'Stop\tbash gone.sh': { runs: 1, ms: 0, results: {} },
        },
      },
      // Recorded.
      '2026-12-12': {
        sessions: 2, turns: 4, tools: { Edit: 2, Write: 1, Read: 5, mcp__my_server__go: 2 }, mcp: { my_server: 2 },
        skills: { deploy: 1 }, commands: { deploy: 1, compact: 1 }, agents: { reviewer: 1 },
        loads: { 'CLAUDE.md': { type: 'Project', reasons: { session_start: 2 } }, 'AGENTS.md': { type: 'Project', reasons: { include: 2 }, from: { 'CLAUDE.md': 2 } } },
        instructions: { 'CLAUDE.md': { type: 'Project', sessions: 2 }, 'AGENTS.md': { type: 'Project', sessions: 2 }, '~/.claude/projects/x/memory/MEMORY.md': { type: 'AutoMem', sessions: 2 } },
        reads: { 'AGENTS.md': 1 }, rereads: { 'AGENTS.md': 1 },
        hooks: {
          'Stop\tnode check.js': { runs: 3, ms: 900, results: { hook_success: 2, hook_blocking_error: 1 } },
          'PostToolUse\tnode fmt.js': { runs: 1, ms: 50, results: { hook_success: 1 } },
          'Stop\thttp://127.0.0.1:<port>/hook': { runs: 4, ms: 0, results: {} },
          'Stop\tcommand hook': { runs: 1, ms: 0, results: {} },
          'Stop\tplugin.sh': { runs: 2, ms: 0, results: {} },
        },
      },
    },
  };
  return { record, design, hookSince: { 'hook:SessionStart\tsetup.sh': '2026-12-12' } };
}

const byId = (view) => Object.fromEntries(Object.values(view.lanes).flat().map((card) => [card.id, card]));

test('same-name subagents and skills can each select their own file', () => {
  const data = harness();
  const agent = data.design.nodes.find((n) => n.id === 'agent:reviewer');
  const skill = data.design.nodes.find((n) => n.id === 'skill:deploy');
  data.design.nodes.push({ ...agent, scope: 'user', file: '.claude/agents/reviewer.md' },
    { ...skill, file: '.claude/skills/second/SKILL.md' });
  const { commands, skills } = buildHarness(data, 30, NOW).lanes;
  for (const lane of [commands, skills]) assert.equal(new Set(lane.map((c) => c.id)).size, lane.length);
});

test('the totals and recorded days cover the period', () => {
  const view = buildHarness(harness(), 7, NOW);
  assert.deepEqual(view.period.recorded, ['2026-12-10', '2026-12-12']);
  assert.deepEqual(view.totals, { sessions: 3, turns: 6, tools: 14 });
});

test('instruction files show how they load, who read them, and their sources', () => {
  const cards = byId(buildHarness(harness(), 7, NOW));
  const claude = cards['ctx:CLAUDE.md'];
  assert.equal(claude.loaded, 3);
  assert.equal(claude.style, 'used');
  const agents = cards['ctx:AGENTS.md'];
  assert.deepEqual([agents.loaded, agents.reads, agents.subagents, agents.importedFrom], [2, 1, 1, 'CLAUDE.md']);
  assert.deepEqual(agents.from, { 'CLAUDE.md': 2 });
  // Linked, not imported, and never loaded: it is marked.
  const notes = cards['ctx:docs/notes.md'];
  assert.deepEqual([notes.style, notes.warn, notes.linkedFrom], ['unused', true, 'CLAUDE.md']);
  // Loaded but not in the design: auto memory.
  const memory = cards['ctx:~/.claude/projects/x/memory/MEMORY.md'];
  assert.deepEqual([memory.style, memory.scope, memory.how], ['undeclared', 'memory', 'memory']);
});

test('commands, subagents, skills, and MCP servers count their uses, the same-named skills apart', () => {
  const cards = byId(buildHarness(harness(), 7, NOW));
  assert.equal(cards['agent:reviewer'].used, 1);
  assert.equal(cards['agent:general-purpose'].style, 'undeclared');
  // /compact is a built-in command; /deploy is the skill, typed.
  assert.equal(cards['command:compact'].scope, 'builtin');
  assert.equal(cards['command:deploy'], undefined);
  const repoSkill = cards['skill:deploy\trepo'];
  const userSkill = cards['skill:deploy\tuser'];
  assert.ok(repoSkill && userSkill, 'a repository skill and a user skill of one name are two cards');
  assert.deepEqual([repoSkill.used, userSkill.used], [null, null]);
  assert.deepEqual([repoSkill.evidence.viaTool, repoSkill.evidence.typed], [1, 1]);
  assert.deepEqual(repoSkill.mentions, [{ file: 'AGENTS.md', line: 7 }]);
  // A server's tools are named with what a tool name cannot hold made _.
  assert.equal(cards['mcp:my.server\trepo'].used, 2);
  assert.equal(cards['mcp:my_server'], undefined, 'the declared server is not shown twice');
});

test('an MCP server used but not in .mcp.json has a card of its own', () => {
  const data = harness();
  data.record.days['2026-12-10'].mcp = { 'claude-in-chrome': 3 };
  const cards = byId(buildHarness(data, 7, NOW));
  const chrome = cards['mcp:claude-in-chrome'];
  assert.deepEqual([chrome.kind, chrome.style, chrome.used], ['mcp', 'undeclared', 3]);
});

test('potential matches and silent results do not raise findings or imply execution', () => {
  const data = hookSample();
  const report = () => buildHarness(data, 7, NOW);
  const [start, post, stop] = report().lanes.hooks;
  assert.deepEqual([start.expected.n, start.observations, start.executions], [6, 0, null]);
  assert.deepEqual([post.expected.n, post.observations, post.executions], [629, 0, null]);
  assert.deepEqual([stop.expected.n, stop.observations, stop.executions], [48, null, 48]);
  assert.deepEqual(report().findings, []);
  const day = data.record.days['2026-12-12'];
  day.hooks['PostToolUse\tchecks.js'] = { runs: 2, results: { hook_success: 2 } };
  assert.deepEqual(report().findings, []);
  assert.equal(report().lanes.hooks[1].observations, 2);
  day.hooks['PostToolUse\tchecks.js'].results = { hook_blocking_error: 1, hook_non_blocking_error: 1 };
  assert.deepEqual(report().findings.map((f) => [f.event, f.blocked, f.failed]), [['PostToolUse', 1, 1]]);
  assert.equal(report().lanes.hooks[2].blocked, 0);
  data.record.days['2026-12-12'] = { sessions: 1, hooks: {
    'SessionStart\tsession-start.sh': { runs: 1, results: { hook_non_blocking_error: 1 } },
  } };
  assert.deepEqual(report().findings.map((f) => f.event), ['SessionStart']);
  assert.equal(report().lanes.hooks[2].executions, null);
});

test('hooks count possible matches since they were added', () => {
  const cards = byId(buildHarness(harness(), 7, NOW));
  const stop = cards['hook:Stop\tnode check.js\trepo\t'];
  assert.deepEqual([stop.runs, stop.blocked, stop.expected.n, stop.expected.complete], [5, 1, 6, true]);
  const fmt = cards['hook:PostToolUse\tnode fmt.js\trepo\tEdit|Write'];
  assert.equal(fmt.expected.n, 6, 'Edit 3 and Edit 2 and Write 1');
  assert.deepEqual(fmt.expected.parts, [['Edit', 5], ['Write', 1]]);
  const setup = cards['hook:SessionStart\tsetup.sh\trepo\t'];
  assert.equal(setup.expected.n, 2, 'only the starts since the day it was added');
  assert.equal(cards['hook:Stop\thttp://127.0.0.1:<port>/hook'].app, true);
  assert.equal(cards['hook:Stop\tcommand hook'].unnamed, true);
  // Seen today and declared nowhere: likely a plugin's, on a card of its own.
  assert.equal(cards['hook:Stop\tplugin.sh'].scope, 'user');
});

test('the findings point at their cards', () => {
  const view = buildHarness(harness(), 7, NOW);
  const types = view.findings.map((f) => f.type);
  assert.equal(types[0], 'subagents-reload', 'the subagents reloading the instructions come first');
  assert.deepEqual(view.findings[0], { kind: 'warn', type: 'subagents-reload', id: null, agents: 2, loads: 1, tokens: 2000 });
  assert.ok(types.includes('link-not-import'));
  assert.ok(types.includes('loaded-and-read'));
  assert.deepEqual(view.findings.filter((f) => f.type === 'hook-problem'), [
    { kind: 'warn', type: 'hook-problem', id: 'hook:Stop\tnode check.js\trepo\t', event: 'Stop', name: 'check.js', blocked: 1, failed: 0 },
  ]);
  const cards = byId(view);
  for (const finding of view.findings) if (finding.id) assert.ok(cards[finding.id], finding.id);
});

test('a file the agents read and never load is pointed out, and ambiguous skill names stay out of findings', () => {
  const data = harness();
  data.design.nodes.push({ id: 'ctx:docs/guide.md', lane: 'context', scope: 'repo', key: 'docs/guide.md', how: 'nested', tokens: 300, bytes: 1200 });
  data.record.days['2026-12-12'].reads['docs/guide.md'] = 2;
  data.record.days['2026-12-12'].skills = {};
  data.record.days['2026-12-12'].commands = {};
  const view = buildHarness(data, 7, NOW);
  assert.deepEqual(view.findings.find((f) => f.type === 'read-not-loaded'), { kind: 'info', type: 'read-not-loaded', id: 'ctx:docs/guide.md', key: 'docs/guide.md', reads: 2, tokens: 300 });
  assert.deepEqual(view.findings.filter((f) => f.type === 'skill-unobserved'), []);
});

test('a repository with no record and no design shows empty lanes', () => {
  const view = buildHarness({ record: { days: {} }, design: { nodes: [], edges: [] } }, 30, NOW);
  assert.deepEqual(view.period.recorded, []);
  assert.deepEqual(view.totals, { sessions: 0, turns: 0, tools: 0 });
  assert.deepEqual(Object.values(view.lanes).map((cards) => cards.length), [0, 0, 0, 0]);
  assert.deepEqual(view.findings, []);
});

test('a matcher that is not a regular expression matches nothing', () => {
  const data = harness();
  data.design.nodes.find((n) => n.event === 'PostToolUse').matcher = '(';
  const fmt = byId(buildHarness(data, 7, NOW))['hook:PostToolUse\tnode fmt.js\trepo\t('];
  assert.equal(fmt.expected.n, 0);
});
