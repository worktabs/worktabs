// Claude Code subagents as rows in Dashboard's Activity (#486): how a row is named, which state
// it shows, and that a family still counts once.
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { ClaudeObserver } = require('../src/conversations/claude-observer');
const { metaPath, parseMeta, toolNames, endStatus, MAX_RECORDS, META_TRIES } = require('../src/conversations/claude-subagents');
const { sessionOverview } = require('../src/window/session-overview');
const { createVisualizer } = require('../src/window/visualizer');
const { activityText } = require('../src/sidebar/time');
const activityAxis = require('../src/harness-view/timeline');

const MINUTE = 60 * 1000;
const transcript = path.join('home', '.claude', 'projects', 'demo', 's.jsonl');
const notification = (id, status) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`;

function fixture() {
  let now = 1_000_000;
  const store = new ConversationStore({ now: () => now });
  // Hooks carry the prompt ID of the turn a prompt started.
  let turn = 'p1';
  const send = (event, fields = {}) => {
    if (event === 'UserPromptSubmit' && fields.prompt_id) turn = fields.prompt_id;
    store.handle('tab', { session_id: 's', hook_event_name: event, prompt_id: turn, transcript_path: transcript, ...fields }, '100');
  };
  const child = (event, agent, fields = {}) => send(event, { agent_id: agent, ...fields });
  const start = (agent, type = 'general-purpose') => child('SubagentStart', agent, { agent_type: type });
  const rows = () => store.displayRows('tab', { timeline: true })[0].subagents || [];
  const row = (i = 0) => rows()[i];
  const agentResult = (agent, response, input = {}) =>
    send('PostToolUse', { tool_name: 'Agent', tool_use_id: `t-${agent}`, tool_input: input, tool_response: { agentId: agent, ...response } });
  send('UserPromptSubmit');
  return { store, send, child, start, rows, row, agentResult, advance: (ms) => { now += ms; }, now: () => now };
}

test('the meta file sits beside the session transcript, and only a safe agent ID names it', () => {
  assert.equal(metaPath(transcript, 'a1b2'), path.join('home', '.claude', 'projects', 'demo', 's', 'subagents', 'agent-a1b2.meta.json'));
  assert.equal(metaPath('\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\projects\\p\\s.jsonl', 'a1'),
    '\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\projects\\p\\s\\subagents\\agent-a1.meta.json');
  assert.equal(metaPath('/home/u/.claude/projects/p/s.jsonl', 'agent-a1'), '/home/u/.claude/projects/p/s/subagents/agent-a1.meta.json');
  assert.equal(metaPath(transcript, '../x'), null);
  assert.equal(metaPath('transcript', 'a1'), null);
  assert.equal(metaPath(null, 'a1'), null);
  assert.deepEqual(parseMeta('{"agentType":"Explore","description":" Find the proxy ","toolUseId":"t1"}'), { type: 'Explore', description: 'Find the proxy' });
  assert.deepEqual(parseMeta(Buffer.from(JSON.stringify({ description: 'x'.repeat(300) }))).description.length, 100);
  assert.equal(parseMeta('{"agentType":'), null);
  assert.equal(parseMeta('null'), null);
  assert.deepEqual(endStatus('completed'), 'completed');
  assert.deepEqual(endStatus('error'), 'failed');
  assert.deepEqual(endStatus('killed'), 'stopped');
});

test('names come from the type, then whichever of the meta file and the Agent result arrives first', () => {
  const f = fixture();
  f.start('a1', 'Explore');
  assert.deepEqual([f.row().type, f.row().description], ['Explore', null]);
  // The meta file first: the Agent result later names the same child but changes nothing.
  assert.equal(f.store.nameSubagent(f.store.sessions.get('s'), 'a1', { type: 'Other', description: 'Read the proxy' }), true);
  f.agentResult('a1', { status: 'async_launched', description: 'Another text' }, { subagent_type: 'Explore' });
  assert.deepEqual([f.row().type, f.row().description], ['Explore', 'Read the proxy']);
  // The Agent result first (a background launch): the meta file adds nothing.
  f.start('a2');
  f.agentResult('a2', { status: 'async_launched' }, { description: 'Add DNS tests', subagent_type: 'general-purpose' });
  assert.equal(f.row(1).description, 'Add DNS tests');
  assert.equal(f.store.nameSubagent(f.store.sessions.get('s'), 'a2', { description: 'Meta text' }), false);
  assert.equal(f.row(1).description, 'Add DNS tests');
  // A result for another ID, or from inside a subagent, names nothing.
  assert.equal(toolNames({ hook_event_name: 'PostToolUse', tool_name: 'Agent', agent_id: 'a1', tool_response: { agentId: 'a2', description: 'x' } }), null);
  assert.equal(toolNames({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { agentId: 'a2' } }), null);
  assert.equal(toolNames({ hook_event_name: 'PostToolUse', tool_name: 'Task', tool_response: { agentId: '../a' } }), null);
});

test('a child works, waits, and ends done, failed or stopped from the records that confirm it', () => {
  const f = fixture();
  f.start('a1');
  f.advance(MINUTE);
  f.child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  assert.equal(f.row().display.state, 'working');
  assert.equal(f.row().display.kind, 'tool');
  assert.equal(f.row().display.progress, f.now());
  assert.equal(activityText(f.row().display, f.now()).label, 'Using tool');
  f.child('PermissionRequest', 'a1', { tool_name: 'Bash', tool_use_id: 'b1' });
  assert.equal(f.row().display.state, 'waiting');
  assert.equal(f.row().display.approvals, 1);
  f.advance(MINUTE);
  f.child('PostToolUse', 'a1', { tool_name: 'Bash', tool_use_id: 'b1' });
  assert.equal(f.row().display.state, 'working');
  assert.deepEqual(f.row().timeline.spans.map((span) => span.state), ['working', 'waiting', 'working']);
  f.advance(MINUTE);
  f.child('SubagentStop', 'a1');
  const done = f.row();
  assert.equal(done.display.state, 'done');
  assert.equal(done.timeline.completedAt, f.now());
  assert.equal(done.timeline.spans.at(-1).end, f.now());
  assert.equal(activityText(done.display, f.now() + 5 * MINUTE).label, 'Done');
  assert.equal(activityText(done.display, f.now() + 5 * MINUTE).elapsed, '5 min ago');

  // A foreground child's failed Agent result, and a background child's task notification.
  f.start('a2');
  f.send('PostToolUseFailure', { tool_name: 'Agent', tool_response: { agentId: 'a2' } });
  assert.equal(f.row(1).display.state, 'error');
  assert.equal(f.row(1).timeline.completedAt, null);
  assert.equal(activityText(f.row(1).display, f.now()).label, 'Failed');
  f.start('a3');
  f.store.endTasks(f.store.sessions.get('s'), [{ id: 'a3', status: 'killed' }]);
  assert.equal(f.row(2).display.state, 'idle');
  assert.equal(activityText(f.row(2).display, f.now()).label, 'Interrupted');
  f.start('a4');
  f.send('Stop');
  f.send('UserPromptSubmit', { prompt_id: 'p2', prompt: notification('a4', 'completed') });
  assert.equal(f.row(3).display.state, 'done');
});

test('a child not heard from for the stall window is not confirmed to end, until it is heard again', () => {
  const f = fixture();
  f.start('a1');
  f.advance(2 * MINUTE);
  f.child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  const heard = f.now();
  f.send('Stop');
  f.advance(11 * MINUTE);
  const quiet = f.row();
  assert.equal(quiet.display.state, 'quiet');
  assert.equal(quiet.display.progress, heard);
  // The bar ends where it was last heard from; the rest is marked unknown.
  assert.deepEqual(quiet.timeline.spans.map((span) => [span.state, span.end]), [['working', heard]]);
  assert.equal(quiet.timeline.unknownFrom, heard);
  assert.equal(quiet.timeline.completedAt, null);
  assert.deepEqual(activityText(quiet.display, f.now()),
    { label: 'Not confirmed to end', elapsed: 'Last heard 11 min ago', detail: 'Whether they succeeded is unknown.' });
  const layout = activityAxis.layout(quiet.timeline, f.now(), 30 * MINUTE);
  assert.ok(Math.abs(layout.unknown.left - (30 - 11) / 30 * 100) < 1e-9);
  assert.equal(layout.unknown.heard, true);
  assert.equal(layout.bars.at(-1).open, false);
  // A transcript record with its agentId counts as hearing from it, as in the side bar.
  const { claudeProgress } = require('../src/conversations/activity-recovery');
  claudeProgress(f.store.sessions.get('s'), 's', { type: 'assistant', sessionId: 's', agentId: 'a1', promptId: 'p1', timestamp: new Date(f.now() - MINUTE).toISOString() }, f.now());
  assert.equal(f.row().display.state, 'working');
  assert.equal(f.row().display.progress, f.now() - MINUTE);
  f.advance(11 * MINUTE);
  assert.equal(f.row().display.state, 'quiet');
  // Heard from again: it works again.
  f.child('PostToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  assert.equal(f.row().display.state, 'working');
  assert.equal(f.row().timeline.unknownFrom, undefined);

  // An interrupted parent stops counting its children: their end is not confirmed either.
  f.send('UserPromptSubmit', { prompt_id: 'p2' });
  f.start('a2');
  f.store.interrupt('s', f.store.sessions.get('s'));
  assert.equal(f.rows().at(-1).display.state, 'quiet');
  assert.equal(f.rows().at(-1).timeline.unknownFrom, f.now());
});

test('dismissed children stay hidden as in the side bar, and show again when heard from', () => {
  const f = fixture();
  f.start('a1');
  f.start('a2');
  f.child('SubagentStop', 'a2');
  f.send('Stop');
  f.advance(11 * MINUTE);
  assert.equal(f.rows().length, 2);
  assert.equal(f.store.dismissQuietChildren('tab', 's'), true);
  assert.deepEqual(f.rows().map((row) => row.display.state), ['done']);
  f.child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  assert.deepEqual(f.rows().map((row) => row.display.state), ['working', 'done']);
});

test('one row not confirmed to end is dismissed on its own, and shows again when heard from (#504)', () => {
  const f = fixture();
  f.start('a1');
  f.start('a2');
  f.start('a3');
  f.child('SubagentStop', 'a3');
  f.advance(2 * MINUTE);
  // Interrupted while two children still ran: the side bar offers no dismissal.
  f.store.interrupt('s', f.store.sessions.get('s'));
  const [first, second, done] = f.rows();
  assert.deepEqual(f.rows().map((row) => row.display.state), ['quiet', 'quiet', 'done']);
  const counted = () => JSON.stringify([f.store.tabState('tab'), f.store.families(), f.store.timelines(),
    f.store.displayRows('tab'), f.store.sessions.get('s').children, f.store.sessions.get('s').dismissedChildren]);
  const before = counted();
  // A done row, a wrong tab, a Codex-like miss or an unknown seq changes nothing.
  assert.equal(f.store.dismissSubagent('tab', 's', done.seq), false);
  assert.equal(f.store.dismissSubagent('other', 's', first.seq), false);
  assert.equal(f.store.dismissSubagent('tab', 'missing', first.seq), false);
  assert.equal(f.store.dismissSubagent('tab', 's', 999), false);
  assert.equal(f.store.dismissSubagent('tab', 's', String(first.seq)), false);
  let changes = 0;
  f.store.on('change', () => changes++);
  assert.equal(f.store.dismissSubagent('tab', 's', first.seq), true);
  assert.equal(changes, 1);
  assert.equal(f.store.dismissSubagent('tab', 's', first.seq), false);
  // Only that row goes: its sibling and the done row stay.
  assert.deepEqual(f.rows().map((row) => row.seq), [second.seq, done.seq]);
  // It stops, settles and counts nothing differently.
  assert.equal(counted(), before);
  // Heard from again, it shows again.
  f.child('PreToolUse', 'a1', { tool_name: 'Read', tool_use_id: 'r1' });
  assert.deepEqual(f.rows().map((row) => row.seq), [first.seq, second.seq, done.seq]);
});

test('a running child is dismissed only once it is not confirmed to end', () => {
  const f = fixture();
  f.start('a1');
  f.send('Stop');
  const seq = f.row().seq;
  assert.equal(f.row().display.state, 'working');
  assert.equal(f.store.dismissSubagent('tab', 's', seq), false);
  f.advance(11 * MINUTE);
  assert.equal(f.row().display.state, 'quiet');
  assert.equal(f.store.dismissSubagent('tab', 's', seq), true);
  assert.equal(f.rows().length, 0);
  // The side bar's own count of quiet children is not touched.
  assert.equal(f.store.sessions.get('s').dismissedChildren?.size ?? 0, 0);
});

test('Activity\'s dismissal resolves a live row not confirmed to end and ignores other keys', async () => {
  const f = fixture();
  f.start('a1');
  f.start('a2');
  f.child('SubagentStop', 'a2');
  f.store.interrupt('s', f.store.sessions.get('s'));
  const tab = { id: 'tab', repo: '/repo', folder: '/repo', branch: 'main', server: 'running' };
  const overview = () => sessionOverview(tab, [tab], (id) => f.store.displayRows(id, { timeline: true }));
  const calls = [];
  const graph = createVisualizer({
    revealSession: () => {}, prepareWeb: async () => ({}), startWeb: () => ({}), send: () => {},
    dismissSubagent: (...args) => {
      calls.push(args);
      f.store.dismissSubagent(...args);
    },
  });
  graph.sync(tab, true, overview);
  const [quiet, done] = overview()[0].card.children;
  assert.deepEqual([quiet.display.state, done.display.state], ['quiet', 'done']);
  const seq = JSON.parse(quiet.key)[3];
  for (const key of [
    undefined, 42, '', 'not json', '{}', '[]', JSON.stringify(['tab', 's', 'agent']),
    JSON.stringify(['tab', 's', 'agent', String(seq)]), JSON.stringify(['tab', 's', 'agent', seq + 0.5]),
    JSON.stringify(['tab', 's', 'agent', seq, 'x']), JSON.stringify(['tab', 's', 'other', seq]),
    JSON.stringify(['tab', 'x', 'agent', seq]), JSON.stringify(['x', 's', 'agent', seq]),
    JSON.stringify(['tab', 's', 'agent', 999]), JSON.stringify(['tab', 's']),
    // A row whose end is confirmed offers nothing, and a key spelled differently names no row.
    done.key, JSON.stringify(['tab', 's', 'agent', seq], null, 1), '__proto__', 'x'.repeat(5000),
  ]) await graph.command({ type: 'dismiss', key });
  assert.deepEqual(calls, []);
  // Hidden from the page, nothing goes either.
  graph.sync(tab, false, overview);
  await graph.command({ type: 'dismiss', key: quiet.key });
  assert.deepEqual(calls, []);
  graph.sync(tab, true, overview);
  await graph.command({ type: 'dismiss', key: quiet.key });
  assert.deepEqual(calls, [['tab', 's', seq]]);
  assert.deepEqual(overview()[0].card.children.map((child) => child.key), [done.key]);
  // A stale click on the row that went does nothing more.
  await graph.command({ type: 'dismiss', key: quiet.key });
  assert.equal(calls.length, 1);
});

test('records stay in memory with the process: a rest or a new owner drops them, and they are bounded', () => {
  const f = fixture();
  f.start('a1');
  assert.equal(f.rows().length, 1);
  // Nothing of a child reaches what is written to disk.
  assert.deepEqual(f.store.timelines().map((row) => row.id), ['s']);
  assert.equal(JSON.stringify(f.store.history('tab')).includes('a1'), false);
  f.store.procEnded('100');
  assert.equal(f.store.sessions.get('s').subagents, null);
  f.send('UserPromptSubmit', { prompt_id: 'p2' });
  for (let i = 0; i < MAX_RECORDS + 3; i++) {
    f.start(`c${i}`);
    if (i < 5) f.child('SubagentStop', `c${i}`);
  }
  const rows = f.rows();
  assert.equal(rows.length, MAX_RECORDS);
  // The oldest ended records went first; every running child keeps its row.
  assert.equal(rows.filter((row) => row.display.state === 'done').length, 2);
  f.store.handle('tab', { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt_id: 'p3' }, '200');
  assert.equal(f.store.sessions.get('s').subagents, null);
  assert.equal(f.store.subagentTimeline.tracks.size, 0);
});

test('Activity nests Claude subagents under their parent, which still counts once', () => {
  const f = fixture();
  f.start('a1', 'Explore');
  f.agentResult('a1', { status: 'async_launched', description: 'Read the proxy' });
  f.start('a2', 'Plan');
  const tab = { id: 'tab', repo: '/repo', folder: '/repo', branch: 'main', server: 'running' };
  const [entry] = sessionOverview(tab, [tab], (id) => f.store.displayRows(id, { timeline: true }));
  const { card } = entry;
  assert.equal(card.provider, 'claude');
  assert.deepEqual(card.children.map(({ name, type, depth, display }) => [name, type, depth, display.state]),
    [['Read the proxy', 'Explore', 1, 'working'], ['Plan', undefined, 1, 'working']]);
  assert.equal(new Set(card.children.map((child) => child.key)).size, 2);
  assert.ok(card.children.every((child) => child.key.startsWith(JSON.stringify(['tab', 's']).slice(0, -1)) && !child.key.includes('a1')));
  // The sidebar's rows carry no subagent rows, and the family is one entry for Activity's counts
  // and the Time view.
  assert.equal(f.store.displayRows('tab')[0].subagents, undefined);
  assert.equal(sessionOverview(tab, [tab], (id) => f.store.displayRows(id)).at(0).card.children, undefined);
  assert.deepEqual(f.store.families().map((family) => [family.id, family.state]), [['s', 'working']]);
});

test('the observer reads a running child\'s meta file a few times at most and ignores failures', async () => {
  const f = fixture();
  const reads = [];
  let file = null;
  const observer = new ClaudeObserver(f.store, {
    size: () => 0, alive: () => true, schedule: () => null, cancel: () => {},
    range: async (target, start, end) => {
      if (target.endsWith('.jsonl')) return Buffer.alloc(0);
      reads.push([target, start, end]);
      if (file === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return Buffer.from(file);
    },
  });
  observer.start();
  f.start('a1', 'Explore');
  await observer.poll();
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0], metaPath(transcript, 'a1'));
  file = '{"agentType":"Explore","description":"Find the proxy"}';
  const changes = [];
  f.store.on('change', (tab) => changes.push(tab));
  await observer.poll();
  assert.equal(f.row().description, 'Find the proxy');
  assert.deepEqual(changes, ['tab']);
  await observer.poll();
  assert.equal(reads.length, 2);
  // A file that never shows a description is given up after a few tries.
  file = 'not json';
  f.start('a2');
  for (let i = 0; i < META_TRIES + 3; i++) await observer.poll();
  assert.equal(reads.filter(([target]) => target.includes('agent-a2')).length, META_TRIES);
  // A child named by its Agent result needs no read.
  f.start('a3');
  f.agentResult('a3', { status: 'async_launched', description: 'Named' });
  await observer.poll();
  assert.equal(reads.filter(([target]) => target.includes('agent-a3')).length, 0);
  observer.stop();
});
