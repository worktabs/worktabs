const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { CodexObserver } = require('../src/codex/codex-events');
const { ClaudeObserver } = require('../src/conversations/claude-observer');
const { wireHooks } = require('../src/conversations/hook-events');
const { HarnessRecord, KEEP_DAYS, dayOf, shownPath } = require('../src/harness/harness-record');
const { repoIdFor } = require('../src/code-server/settings-sync');
const { tempDir, git, inZone, makeRepo } = require('./support');

const DAY = 24 * 60 * 60 * 1000;
const START = new Date(2026, 10, 29, 9, 0).getTime();
const HOME = path.join(path.sep, 'home', 'me');
const REPO = path.join(HOME, 'src', 'app');
const TAB = { id: 't1', repo: REPO, folder: path.join(HOME, 'src', 'app-feature') };

// A record whose clock the test moves, and whose writes wait for flush().
function makeRecord(t, { now = START } = {}) {
  const dataDir = tempDir(t);
  const clock = { now };
  const record = new HarnessRecord({ dataDir, home: HOME, now: () => clock.now, schedule: () => null, cancel: () => {} });
  const read = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'repos', repoIdFor(REPO), 'harness.json'), 'utf8'));
  return { record, clock, dataDir, read };
}

const hook = (event, fields = {}) => ({ session_id: 's1', hook_event_name: event, ...fields });
const attachment = (value, time = START + 1000) => ({ type: 'attachment', timestamp: new Date(time).toISOString(), attachment: value });

test('successful skill reads stay scoped to the tab repository and distinct from calls', (t) => {
  const { record, read } = makeRecord(t);
  const relative = '.claude/skills/review/SKILL.md';
  const file = path.join(TAB.folder, relative);
  const tool = { tool_name: 'Read', tool_input: { file_path: file }, tool_use_id: 'private-id', tool_response: 'private-output' };
  record.takeHook(TAB, hook('PreToolUse', tool));
  record.takeHook(TAB, hook('PostToolUseFailure', tool));
  assert.equal(record.recordOf(REPO).days[dayOf(START)].skillReads, undefined);
  for (let i = 0; i < 2; i++) {
    record.takeHook(TAB, hook('PostToolUse', tool));
    record.takeHook(TAB, hook('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'review' }, tool_use_id: 'call' }));
  }
  record.takeHook(TAB, hook('PostToolUse', { ...tool, tool_use_id: 'user', tool_input: { file_path: path.join(HOME, relative) } }));
  const other = path.join(HOME, 'src', 'other');
  record.takeHook({ repo: other, folder: other }, hook('PostToolUse', { ...tool, tool_input: { file_path: path.join(other, relative) } }));
  const observer = new CodexObserver(() => {}, (message) => {
    assert.doesNotMatch(JSON.stringify(message), /private-/);
    record.takeCodex(TAB, message);
  });
  const push = (method, params) => observer.server({ method, params: { threadId: 'private-thread', turnId: 'turn', ...params } });
  const action = { type: 'read', path: '.agents/skills/review/SKILL.md' };
  const item = (id, extra = {}) => push('item/completed', { item: { id, type: 'commandExecution', status: 'completed',
    command: 'private-command', cwd: TAB.folder, exitCode: 0, aggregatedOutput: 'private-content', commandActions: [action], ...extra } });
  item('before');
  push('turn/started', { turn: { id: 'turn' } });
  item('1');
  item('1');
  item('failed', { status: 'failed' });
  item('error', { exitCode: 1 });
  item('empty', { aggregatedOutput: '' });
  item('listing', { commandActions: [{ ...action, type: 'listFiles' }] });
  item('mention', { commandActions: [{ ...action, type: 'unknown' }] });
  item('pipeline', { commandActions: [action, action] });
  item('other', { cwd: other });
  push('item/completed', { item: { id: 'explicit', type: 'userMessage', content: [{ type: 'skill', name: 'review' }] } });
  push('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  item('late');
  record.flush();
  const saved = read();
  assert.doesNotMatch(JSON.stringify(saved), /private-/);
  assert.deepEqual(saved.days[dayOf(START)].skillReads, { [relative]: 1, ['~/' + relative]: 1 });
  assert.deepEqual(saved.days[dayOf(START)].skills, { review: 1 });
  assert.deepEqual(saved.codexDays[dayOf(START)].skillReads, { [action.path]: 1 });
  assert.deepEqual(saved.codexDays[dayOf(START)].skills, { review: 1 });
});

test('Codex can identify a skill definition without double counting a linked worktree call', (t) => {
  const dir = tempDir(t);
  const repo = makeRepo(dir);
  const folder = path.join(dir, 'linked');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', folder);
  const { record } = makeRecord(t);
  const key = '.agents/skills/example/SKILL.md';
  const observer = new CodexObserver(() => {}, (event) => record.takeCodex({ repo, folder }, event));
  const send = (method, params) => observer.server({ method, params: { threadId: 't', ...params } });
  send('turn/started', { turn: { id: 'current' } });
  const item = { type: 'userMessage', id: 'start', content: [{ type: 'skill', name: 'example', path: path.join(folder, key) }] };
  send('item/completed', { item });
  send('item/completed', { item });
  record.takeCodex({ repo, folder: repo }, { kind: 'skills', name: 'example', value: 1 });
  const day = record.recordOf(repo).codexDays[dayOf(START)];
  assert.deepEqual(day.skills, { example: 2 });
  assert.deepEqual(day.skillFiles, { example: { [key]: 1 } });
});

test('WSL skill reads use the Linux path of the linked worktree', (t) => {
  const { record, read } = makeRecord(t);
  const tab = { ...TAB, folder: '\\\\wsl.localhost\\Ubuntu\\home\\me\\feature' };
  const key = '.agents/skills/review/SKILL.md';
  record.takeCodex(tab, { kind: 'skillReads', name: '/home/me/feature/' + key, value: 1 });
  record.takeCodex(tab, { kind: 'skillReads', name: '/home/me/other/' + key, value: 1 });
  record.flush();
  assert.deepEqual(read().codexDays[dayOf(START)].skillReads, { [key]: 1 });
});

test('hooks count sessions, turns, tools, skills, subagents, MCP servers, commands and permissions', (t) => {
  const { record, read } = makeRecord(t);
  for (const input of [
    hook('SessionStart', { source: 'startup' }),
    hook('SessionStart', { source: 'resume' }),
    hook('SessionStart', { source: 'compact' }),
    hook('UserPromptSubmit', { prompt: '/loop 5m check the build' }),
    hook('UserPromptSubmit', { prompt: 'fix the bug in /src please' }),
    hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' } }),
    hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git status' } }),
    hook('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'sync-ja' } }),
    hook('PreToolUse', { tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { url: 'https://example.com' } }),
    hook('SubagentStart', { agent_type: 'Explore' }),
    hook('SubagentStart', {}),
    hook('PermissionRequest', { tool_name: 'Bash' }),
    hook('PermissionDenied', { tool_name: 'Edit' }),
    hook('PostToolUse', { tool_name: 'Bash' }),
    hook('Stop'),
  ]) record.takeHook(TAB, input);
  record.flush();
  const saved = read();
  assert.equal(saved.repo, REPO);
  assert.deepEqual(saved.days[dayOf(START)], {
    sessions: 2,
    commands: { loop: 1 },
    tools: { Bash: 2, Skill: 1, 'mcp__claude-in-chrome__navigate': 1 },
    skills: { 'sync-ja': 1 },
    mcp: { 'claude-in-chrome': 1 },
    agents: { Explore: 1, 'general-purpose': 1 },
    permissions: { Bash: 1 },
    denials: { Edit: 1 },
    turns: 1,
  });
  // Nothing of the inputs but the names: no command, prompt text, or URL.
  assert.doesNotMatch(JSON.stringify(saved), /npm test|check the build|example\.com/);
});

test('transcript attachments count the instruction files loaded and every hook run', (t) => {
  const { record, read } = makeRecord(t);
  const files = [
    { path: path.join(TAB.folder, 'CLAUDE.md'), type: 'Project', content: 'secret text' },
    { path: path.join(HOME, '.claude', 'projects', 'p', 'memory', 'MEMORY.md'), type: 'AutoMem', content: '' },
  ];
  record.takeTranscript(TAB, [
    attachment({ type: 'instructions', files }),
    attachment({ type: 'hook_success', hookEvent: 'PreToolUse', command: 'tool-hook.cmd', durationMs: 60, stdout: 'out' }),
    attachment({ type: 'hook_success', hookEvent: 'PreToolUse', command: 'tool-hook.cmd', durationMs: 40 }),
    attachment({ type: 'hook_blocking_error', hookEvent: 'PreToolUse', command: 'tool-hook.cmd', durationMs: 5 }),
    attachment({ type: 'skill_listing', content: 'ignored' }),
    { type: 'user', timestamp: new Date(START + 1000).toISOString() },
  ]);
  record.takeTranscript(TAB, [attachment({ type: 'instructions', files: files.slice(0, 1) })]);
  record.flush();
  const day = read().days[dayOf(START)];
  assert.deepEqual(day.instructions, {
    'CLAUDE.md': { type: 'Project', sessions: 2 },
    '~/.claude/projects/p/memory/MEMORY.md': { type: 'AutoMem', sessions: 1 },
  });
  assert.deepEqual(day.hooks, { 'PreToolUse\ttool-hook.cmd': { runs: 3, ms: 105, results: { hook_success: 2, hook_blocking_error: 1 } } });
  assert.doesNotMatch(JSON.stringify(day), /secret text|"out"/);
});

// Shaped as Claude Code writes them (seen in real transcripts): a blocking hook keeps its command
// in blockingError, and each turn's Stop hooks come in one summary, silent ones included.
test('blocked hooks and every Stop hook run are counted', (t) => {
  const { record, read } = makeRecord(t);
  const commit = 'node .claude/hooks/checks.js post-commit';
  const stop = 'node .claude/hooks/checks.js stop';
  const summary = (infos, errors, time) => ({
    type: 'system', subtype: 'stop_hook_summary', timestamp: new Date(time).toISOString(),
    hookCount: infos.length, hookInfos: infos, hookErrors: errors, preventedContinuation: false,
  });
  record.takeTranscript(TAB, [
    attachment({ type: 'hook_blocking_error', hookName: 'PostToolUse:Bash', hookEvent: 'PostToolUse',
      blockingError: { blockingError: `[${commit}]: The commit title "add note" has no prefix.`, command: commit } }),
    summary([{ command: stop }, { command: 'http://127.0.0.1:50565/hook' }], [`[${stop}]: Bump it.`], START + 2000),
    // A Stop hook that prints has an attachment as well as its line in the summary: one run.
    attachment({ type: 'hook_success', hookName: 'Stop', hookEvent: 'Stop', command: stop, durationMs: 143, stdout: '{}' }, START + 2900),
    summary([{ command: stop, durationMs: 143 }, { command: 'http://127.0.0.1:61234/hook', durationMs: 9 }], [], START + 3000),
  ]);
  record.flush();
  assert.deepEqual(read().days[dayOf(START)].hooks, {
    [`PostToolUse\t${commit}`]: { runs: 1, ms: 0, results: { hook_blocking_error: 1 } },
    [`Stop\t${stop}`]: { runs: 2, ms: 143, results: { hook_blocking_error: 1, hook_success: 1 } },
    // The app's own hook counts as one, whatever port it listened on.
    'Stop\thttp://127.0.0.1:<port>/hook': { runs: 2, ms: 9, results: { hook_success: 2 } },
  });
  assert.doesNotMatch(JSON.stringify(read()), /add note|Bump it/);
});

test('transcript records from before the app started are not counted again', (t) => {
  const { record, dataDir } = makeRecord(t);
  record.takeTranscript(TAB, [attachment({ type: 'instructions', files: [{ path: '/x/CLAUDE.md', type: 'Project' }] }, START - 1000)]);
  record.flush();
  assert.equal(fs.existsSync(path.join(dataDir, 'repos')), false);
});

test('the worktrees of a repository share one record, and a later run adds to it', (t) => {
  const { record, dataDir, read, clock } = makeRecord(t);
  record.takeHook(TAB, hook('Stop'));
  record.takeHook({ id: 't2', repo: REPO, folder: REPO }, hook('Stop'));
  record.flush();
  assert.equal(read().days[dayOf(START)].turns, 2);

  clock.now = START + DAY;
  const next = new HarnessRecord({ dataDir, home: HOME, now: () => clock.now, schedule: () => null, cancel: () => {} });
  next.takeHook(TAB, hook('Stop'));
  next.flush();
  assert.deepEqual(Object.keys(read().days), [dayOf(START), dayOf(START + DAY)]);
});

test('a partial write leaves the previous record intact and a quit flush saves both providers', (t) => {
  const { record, clock, dataDir, read } = makeRecord(t);
  const dir = path.join(dataDir, 'repos', repoIdFor(REPO));
  const count = () => {
    record.takeHook(TAB, hook('Stop'));
    record.takeCodex(TAB, { kind: 'turns', value: 1 });
  };
  count();
  record.flush();
  const previous = read();
  clock.now += KEEP_DAYS * DAY;
  count();
  const write = t.mock.method(fs, 'writeFileSync', (fd) => {
    fs.writeSync(fd, '{');
    throw new Error('disk full');
  });
  record.flush();
  write.mock.restore();
  assert.deepEqual(read(), previous);
  assert.deepEqual(fs.readdirSync(dir), ['harness.json']);
  record.flush();
  const saved = read();
  for (const days of [saved.days, saved.codexDays]) {
    assert.deepEqual(Object.keys(days), [dayOf(clock.now)]);
    assert.equal(days[dayOf(clock.now)].turns, 1);
  }
});

test('a failed replacement gets one delayed retry and stays pending until it succeeds', (t) => {
  const dataDir = tempDir(t);
  const dir = path.join(dataDir, 'repos', repoIdFor(REPO));
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'harness.json'), 'utf8'));
  const timers = [];
  const record = new HarnessRecord({ dataDir, now: () => START,
    schedule: (fn) => { timers.push(fn); return fn; }, cancel: () => {} });
  const next = () => {
    assert.equal(timers.length, 1);
    timers.shift()();
  };
  const count = () => record.takeCodex(TAB, { kind: 'turns', value: 1 });
  count();
  next();
  count();
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('file busy'); });
  next();
  assert.equal(read().codexDays[dayOf(START)].turns, 1);
  assert.deepEqual(fs.readdirSync(dir), ['harness.json']);
  next();
  assert.equal(timers.length, 0);
  rename.mock.restore();
  record.flush();
  assert.equal(read().codexDays[dayOf(START)].turns, 2);
  count();
  const busy = t.mock.method(fs, 'renameSync', () => { throw new Error('file busy'); });
  next();
  busy.mock.restore();
  next();
  assert.equal(read().codexDays[dayOf(START)].turns, 3);
  assert.equal(timers.length, 0);
});

test('a second repository gets its own retry even when it joins a pending retry', (t) => {
  const dataDir = tempDir(t);
  const timers = [];
  const record = new HarnessRecord({ dataDir, now: () => START,
    schedule: (fn) => { timers.push(fn); return fn; }, cancel: () => {} });
  const repo = path.join(HOME, 'src', 'second');
  const busy = t.mock.method(fs, 'renameSync', () => { throw new Error('file busy'); });
  record.takeHook(TAB, hook('Stop'));
  timers.shift()();
  record.takeHook({ repo, folder: repo }, hook('Stop'));
  timers.shift()();
  busy.mock.restore();
  assert.equal(timers.length, 1);
  timers.shift()();
  for (const key of [REPO, repo]) {
    const file = path.join(dataDir, 'repos', repoIdFor(key), 'harness.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days[dayOf(START)].turns, 1);
  }
  assert.equal(timers.length, 0);
});

test('days older than the kept period are dropped when written', (t) => {
  const { record, clock, read } = makeRecord(t);
  record.takeHook(TAB, hook('Stop'));
  clock.now = START + (KEEP_DAYS - 1) * DAY;
  record.takeHook(TAB, hook('Stop'));
  record.flush();
  assert.equal(Object.keys(read().days).length, 2);
  clock.now = START + KEEP_DAYS * DAY;
  record.takeHook(TAB, hook('Stop'));
  record.flush();
  assert.deepEqual(Object.keys(read().days), [dayOf(START + (KEEP_DAYS - 1) * DAY), dayOf(START + KEEP_DAYS * DAY)]);
});

// The first and last kept dates are written out, not computed, so that a date mistake in the code
// cannot also be in the expectation.
for (const [zone, now, clock, first, today] of [
  ['America/New_York', '2026-03-09T04:30:00Z', 'Mar 09 2026 00:30:00 GMT-0400', '2026-02-08', '2026-03-09'],
  ['America/New_York', '2026-11-03T04:30:00Z', 'Nov 02 2026 23:30:00 GMT-0500', '2026-10-04', '2026-11-02'],
  ['America/New_York', '2027-01-10T17:00:00Z', 'Jan 10 2027 12:00:00 GMT-0500', '2026-12-12', '2027-01-10'],
  ['Asia/Tokyo', '2026-03-08T15:30:00Z', 'Mar 09 2026 00:30:00 GMT+0900', '2026-02-08', '2026-03-09'],
  ['Asia/Tokyo', '2026-11-02T14:30:00Z', 'Nov 02 2026 23:30:00 GMT+0900', '2026-10-04', '2026-11-02'],
]) {
  test(`the file keeps the 30 days that the view offers: ${first} to ${today} in ${zone}`, (t) => {
    inZone(t, zone);
    const time = Date.parse(now);
    assert.ok(new Date(time).toString().includes(clock));
    const { record, dataDir, read } = makeRecord(t, { now: time });
    const dates = Array.from({ length: 33 }, (_, i) => new Date(Date.parse(today) - (32 - i) * DAY).toISOString().slice(0, 10));
    const missing = dates[20];
    const seeded = () => Object.fromEntries(dates.filter((date) => date !== missing).map((date, i) => [date, { turns: i + 1 }]));
    const saved = record.recordOf(REPO);
    saved.days = seeded();
    saved.codexDays = seeded();
    record.takeHook(TAB, hook('Stop'));
    record.flush();
    const kept = dates.slice(dates.indexOf(first)).filter((date) => date !== missing);
    assert.equal(kept.length, 29);
    for (const key of ['days', 'codexDays']) assert.deepEqual(Object.keys(read()[key]), kept);
    const next = new HarnessRecord({ dataDir, home: HOME, now: () => time, schedule: () => null, cancel: () => {} });
    next.takeHook(TAB, hook('Stop'));
    next.flush();
    for (const key of ['days', 'codexDays']) assert.deepEqual(Object.keys(read()[key]), kept);
  });
}

test('a broken or older file starts a new record, and writes are coalesced', (t) => {
  const dataDir = tempDir(t);
  const file = path.join(dataDir, 'repos', repoIdFor(REPO), 'harness.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ not json');
  const timers = [];
  const record = new HarnessRecord({ dataDir, home: HOME, now: () => START, schedule: (fn) => { timers.push(fn); return fn; }, cancel: () => {} });
  record.takeHook(TAB, hook('Stop'));
  record.takeHook(TAB, hook('Stop'));
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days[dayOf(START)].turns, 2);
  // A tab without a folder, or an input that is not counted, writes nothing.
  record.takeHook({}, hook('Stop'));
  record.takeHook(TAB, hook('PostToolUse', { tool_name: 'Bash' }));
  assert.equal(timers.length, 1);
});

test('paths are kept relative to the worktree, from ~, or as they are', () => {
  assert.equal(shownPath(path.join(TAB.folder, 'docs', 'AGENTS.md'), TAB.folder, HOME), 'docs/AGENTS.md');
  assert.equal(shownPath(path.join(HOME, '.claude', 'CLAUDE.md'), TAB.folder, HOME), '~/.claude/CLAUDE.md');
  assert.equal(shownPath('/etc/claude/CLAUDE.md', TAB.folder, HOME), '/etc/claude/CLAUDE.md');
});

test('a WSL tab compares the Linux paths of its transcript with its folder in the distribution', () => {
  const folder = '\\\\wsl.localhost\\Ubuntu\\home\\me\\src\\app-feature';
  assert.equal(shownPath('/home/me/src/app-feature/CLAUDE.md', folder, HOME), 'CLAUDE.md');
  assert.equal(shownPath('/home/me/src/app-feature/docs/AGENTS.md', folder, HOME), 'docs/AGENTS.md');
  // The home is the distribution user's, not the Windows one.
  assert.equal(shownPath('/home/me/.claude/projects/p/memory/MEMORY.md', folder, HOME), '~/.claude/projects/p/memory/MEMORY.md');
  assert.equal(shownPath('/root/.claude/CLAUDE.md', folder, HOME), '~/.claude/CLAUDE.md');
  assert.equal(shownPath('/etc/claude/CLAUDE.md', folder, HOME), '/etc/claude/CLAUDE.md');
});

test('the worktrees of a WSL repository count the same instruction file together', (t) => {
  const { record } = makeRecord(t);
  const repo = '\\\\wsl.localhost\\Ubuntu\\home\\me\\src\\app';
  const files = (dir) => [{ path: `/home/me/src/${dir}/CLAUDE.md`, type: 'Project' }];
  record.takeTranscript({ repo, folder: repo }, [attachment({ type: 'instructions', files: files('app') })]);
  record.takeTranscript({ repo, folder: `${repo}-feature` }, [attachment({ type: 'instructions', files: files('app-feature') })]);
  const day = [...record.repos.values()][0].record.days[dayOf(START)];
  assert.deepEqual(day.instructions, { 'CLAUDE.md': { type: 'Project', sessions: 2 } });
});

test('the observer hands transcript attachments to the record through the hooks wiring', async (t) => {
  const store = new ConversationStore({ now: () => START });
  let transcript = Buffer.alloc(0);
  const observer = new ClaudeObserver(store, {
    size: () => transcript.length, range: (_file, start, end) => transcript.subarray(start, end),
    alive: () => true, schedule: () => null, cancel: () => {},
  }).start();
  t.after(() => observer.stop());
  const { record, read } = makeRecord(t);
  const tabs = new Map([['t1', TAB]]);
  const hooks = new EventEmitter();
  wireHooks({
    hooks, tabs, sessions: Object.assign(store, { handle: store.handle.bind(store) }), usagePolling: {},
    pushState: () => {}, onToolUsed: () => {}, helperRegistered: () => {}, readTheme: () => {}, reveal: () => {}, exists: () => false,
    harness: record,
  });
  hooks.emit('hook', 't1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
  const lines = [
    attachment({ type: 'instructions', files: [{ path: path.join(TAB.folder, 'CLAUDE.md'), type: 'Project' }] }),
    { type: 'ai-title', aiTitle: 'Title' },
  ];
  transcript = Buffer.from(lines.map((value) => `${JSON.stringify(value)}\n`).join(''));
  await observer.poll();
  record.flush();
  assert.deepEqual(read().days[dayOf(START)].instructions, { 'CLAUDE.md': { type: 'Project', sessions: 1 } });
  assert.equal(store.conversations('t1')[0].title, 'Title');
});

// A store and observer over one in-memory transcript, wired to a record as main.js does.
function wiredRecord(t) {
  const store = new ConversationStore({ now: () => START });
  const file = { data: Buffer.alloc(0) };
  const observer = new ClaudeObserver(store, {
    size: () => file.data.length, range: (_file, start, stop) => file.data.subarray(start, stop),
    alive: () => true, schedule: () => null, cancel: () => {},
  }).start();
  t.after(() => observer.stop());
  const { record, read } = makeRecord(t);
  const tabs = new Map([['t1', TAB]]);
  const hooks = new EventEmitter();
  wireHooks({
    hooks, tabs, sessions: store, usagePolling: {},
    pushState: () => {}, onToolUsed: () => {}, helperRegistered: () => {}, readTheme: () => {}, reveal: () => {}, exists: () => false,
    harness: record,
  });
  const append = (...values) => { file.data = Buffer.concat([file.data, Buffer.from(values.map((value) => `${JSON.stringify(value)}\n`).join(''))]); };
  return { store, observer, record, read, tabs, hooks, append };
}

test('a closing tab keeps its repository for the last lines of its transcripts', async (t) => {
  const w = wiredRecord(t);
  w.hooks.emit('hook', 't1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
  await w.observer.poll();
  w.append(attachment({ type: 'hook_success', hookEvent: 'PostToolUse', command: 'check.js post-commit', durationMs: 30 }));
  // TabLifecycle takes the tab off its list before the store lets go of its sessions.
  w.tabs.delete('t1');
  w.store.clearTab('t1');
  await new Promise((resolve) => setImmediate(resolve));
  w.record.flush();
  assert.deepEqual(w.read().days[dayOf(START)].hooks, { 'PostToolUse\tcheck.js post-commit': { runs: 1, ms: 30, results: { hook_success: 1 } } });
});

test('the observer passes each turn\'s Stop hook summary on', async (t) => {
  const w = wiredRecord(t);
  w.hooks.emit('hook', 't1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
  await w.observer.poll();
  w.append({ parentUuid: 'p', isSidechain: false, type: 'system', subtype: 'stop_hook_summary', hookCount: 1,
    hookInfos: [{ command: 'check.js stop', durationMs: 20 }], hookErrors: [], timestamp: new Date(START + 1000).toISOString() });
  await w.observer.poll();
  w.record.flush();
  assert.deepEqual(w.read().days[dayOf(START)].hooks, { 'Stop\tcheck.js stop': { runs: 1, ms: 20, results: { hook_success: 1 } } });
});

test('quitting drains what the transcripts gained since the last poll', async (t) => {
  const w = wiredRecord(t);
  w.hooks.emit('hook', 't1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
  await w.observer.poll();
  w.append(attachment({ type: 'hook_success', hookEvent: 'PostToolUse', command: 'check.js post-commit', durationMs: 30 }));
  await w.observer.drain();
  w.record.flush();
  assert.equal(w.read().days[dayOf(START)].hooks['PostToolUse\tcheck.js post-commit'].runs, 1);
});

test('a transcript read that does not answer cannot hold the quit', async (t) => {
  const store = new ConversationStore({ now: () => START });
  const observer = new ClaudeObserver(store, {
    size: () => new Promise(() => {}), range: () => Buffer.alloc(0), alive: () => true, schedule: () => null, cancel: () => {},
  });
  store.handle('t1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
  t.after(() => observer.stop());
  const started = Date.now();
  await observer.drain(50);
  assert.ok(Date.now() - started < 1000);
});

test('instruction files longer than the first tail are still read', async (t) => {
  const w = wiredRecord(t);
  const big = 'x'.repeat(300 * 1024);
  w.append(
    { type: 'user', message: 'old' },
    attachment({ type: 'instructions', files: [{ path: path.join(TAB.folder, 'CLAUDE.md'), type: 'Project', content: big }] }),
    { type: 'ai-title', aiTitle: 'Title' },
  );
  w.hooks.emit('hook', 't1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
  await w.observer.poll();
  w.record.flush();
  assert.deepEqual(w.read().days[dayOf(START)].instructions, { 'CLAUDE.md': { type: 'Project', sessions: 1 } });
  assert.equal(w.store.conversations('t1')[0].title, 'Title');
});

// The last lines of a transcript, written after the last poll, are read when its session ends:
// by SessionEnd, by its process ending, or by its tab closing.
for (const [name, end] of [
  ['SessionEnd', ({ store }) => store.handle('t1', hook('SessionEnd'), '100')],
  ['its process ending', ({ store }) => store.procEnded('100')],
  ['its tab closing', ({ store }) => store.clearTab('t1')],
]) {
  test(`a session ended by ${name} still has its last attachments recorded`, async (t) => {
    const store = new ConversationStore({ now: () => START });
    let transcript = Buffer.alloc(0);
    const observer = new ClaudeObserver(store, {
      size: () => transcript.length, range: (_file, start, stop) => transcript.subarray(start, stop),
      alive: () => true, schedule: () => null, cancel: () => {},
    }).start();
    t.after(() => observer.stop());
    const { record, read } = makeRecord(t);
    store.on('transcript-attachments', (session, records) => record.takeTranscript(TAB, records));
    store.handle('t1', hook('UserPromptSubmit', { transcript_path: 'transcript', prompt: 'hi' }), '100');
    await observer.poll();
    const stop = attachment({ type: 'hook_success', hookEvent: 'PostToolUse', command: 'check.js post-commit', durationMs: 30 });
    transcript = Buffer.concat([transcript, Buffer.from(`${JSON.stringify(stop)}\n`)]);
    end({ store });
    await new Promise((resolve) => setImmediate(resolve));
    record.flush();
    assert.deepEqual(read().days[dayOf(START)].hooks, { 'PostToolUse\tcheck.js post-commit': { runs: 1, ms: 30, results: { hook_success: 1 } } });
  });
}

test('only named parents contribute to per-path instruction load counts', (t) => {
  const { record, read } = makeRecord(t);
  const file = path.join(TAB.folder, 'docs', 'usage.md');
  for (const parent of [path.join(TAB.folder, 'CLAUDE.md'), path.join(TAB.folder, 'docs', 'dev.md'), undefined]) {
    record.takeHook(TAB, hook('InstructionsLoaded', { file_path: file, load_reason: 'include', parent_file_path: parent }));
  }
  record.flush();
  const entry = read().days[dayOf(START)].loads['docs/usage.md'];
  assert.equal(entry.reasons.include, 3);
  assert.deepEqual(entry.from, { 'CLAUDE.md': 1, 'docs/dev.md': 1 });
});

test('InstructionsLoaded counts each file by why it was loaded, and which file imported it', (t) => {
  const { record, read } = makeRecord(t);
  const at = (name) => path.join(TAB.folder, name);
  for (const input of [
    hook('InstructionsLoaded', { file_path: at('CLAUDE.md'), memory_type: 'Project', load_reason: 'session_start' }),
    hook('InstructionsLoaded', { file_path: at('AGENTS.md'), memory_type: 'Project', load_reason: 'include', parent_file_path: at('CLAUDE.md') }),
    hook('InstructionsLoaded', { file_path: at(path.join('.claude', 'rules', 'ts.md')), memory_type: 'Project', load_reason: 'path_glob_match',
      globs: ['src/**/*.ts'], trigger_file_path: at(path.join('src', 'secret-plan.ts')) }),
    hook('InstructionsLoaded', { file_path: at('CLAUDE.md'), memory_type: 'Project', load_reason: 'compact' }),
    hook('InstructionsLoaded', {}),
  ]) record.takeHook(TAB, input);
  record.flush();
  assert.deepEqual(read().days[dayOf(START)].loads, {
    'CLAUDE.md': { type: 'Project', reasons: { session_start: 1, compact: 1 } },
    'AGENTS.md': { type: 'Project', reasons: { include: 1 }, from: { 'CLAUDE.md': 1 } },
    '.claude/rules/ts.md': { type: 'Project', reasons: { path_glob_match: 1 } },
  });
  // The project file that set off a rule is not kept.
  assert.doesNotMatch(JSON.stringify(read()), /secret-plan/);
});

test('reads of harness files are kept by path, other reads by tool name only, and handbacks not at all', (t) => {
  const { record, read } = makeRecord(t);
  const readOf = (file) => hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: file } });
  for (const input of [
    readOf(path.join(TAB.folder, 'AGENTS.md')),
    readOf(path.join(TAB.folder, 'AGENTS.md')),
    readOf(path.join(TAB.folder, '.claude', 'skills', 'sync-ja', 'SKILL.md')),
    readOf(path.join(HOME, '.claude', 'projects', 'p', 'memory', 'notes.md')),
    readOf(path.join(TAB.folder, 'src', 'main.js')),
    hook('PreToolUse', { tool_name: 'SubagentHandback' }),
  ]) record.takeHook(TAB, input);
  record.flush();
  const day = read().days[dayOf(START)];
  assert.deepEqual(day.tools, { Read: 5 });
  assert.deepEqual(day.reads, { 'AGENTS.md': 2, '.claude/skills/sync-ja/SKILL.md': 1, '~/.claude/projects/p/memory/notes.md': 1 });
});

test('a subagent\'s transcript gives the instruction files it loaded when it started', async (t) => {
  const dataDir = tempDir(t);
  const lines = [
    attachment({ type: 'instructions', files: [{ path: path.join(TAB.folder, 'CLAUDE.md'), type: 'Project' }, { path: path.join(TAB.folder, 'AGENTS.md'), type: 'Project' }] }),
    attachment({ type: 'nested_memory', path: path.join(TAB.folder, 'src', 'CLAUDE.md'), displayPath: 'src/CLAUDE.md' }),
    { type: 'assistant', message: { content: [] } },
  ].map((value) => JSON.stringify(value)).join('\n');
  const heads = [];
  const record = new HarnessRecord({ dataDir, home: HOME, now: () => START, schedule: () => null, cancel: () => {},
    readHead: async (file) => { heads.push(file); return file === 'agent-1.jsonl' ? lines : null; } });
  record.takeHook(TAB, hook('SubagentStop', { agent_id: 'a1', agent_transcript_path: 'agent-1.jsonl' }));
  record.takeHook(TAB, hook('SubagentStop', { agent_id: 'a1', agent_transcript_path: 'agent-1.jsonl' }));
  record.takeHook(TAB, hook('SubagentStop', { agent_id: 'a2', agent_transcript_path: 'gone.jsonl' }));
  record.takeHook(TAB, hook('SubagentStop', { agent_id: 'a3' }));
  await record.settle();
  record.flush();
  assert.deepEqual(heads, ['agent-1.jsonl', 'agent-1.jsonl', 'gone.jsonl']);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'repos', repoIdFor(REPO), 'harness.json'), 'utf8'));
  assert.deepEqual(saved.days[dayOf(START)].subagentLoads, {
    'CLAUDE.md': { type: 'Project', loads: 2 },
    'AGENTS.md': { type: 'Project', loads: 2 },
    'src/CLAUDE.md': { type: 'Nested', loads: 2 },
  });
});

test('a nested instruction file in the transcript is counted with the others', (t) => {
  const { record, read } = makeRecord(t);
  record.takeTranscript(TAB, [attachment({ type: 'nested_memory', path: path.join(TAB.folder, 'src', 'CLAUDE.md'), displayPath: 'src/CLAUDE.md' })]);
  record.flush();
  assert.deepEqual(read().days[dayOf(START)].instructions, { 'src/CLAUDE.md': { type: 'Nested', sessions: 1 } });
});

test('each count keeps when it started, and a later version adds only the counts that are new', (t) => {
  const { record, read, dataDir } = makeRecord(t);
  record.takeHook(TAB, hook('Stop'));
  record.flush();
  const first = read().counting;
  assert.equal(first.turns, new Date(START).toISOString());
  assert.equal(first.loads, new Date(START).toISOString());
  // A record from before `counting`: what it has is taken to start now.
  const file = path.join(dataDir, 'repos', repoIdFor(REPO), 'harness.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, repo: REPO, days: {}, counting: { turns: '2026-11-01T00:00:00.000Z' } }));
  const later = new HarnessRecord({ dataDir, home: HOME, now: () => START + DAY, schedule: () => null, cancel: () => {} });
  later.takeHook(TAB, hook('Stop'));
  later.flush();
  const counting = read().counting;
  assert.equal(counting.turns, '2026-11-01T00:00:00.000Z');
  assert.equal(counting.reads, new Date(START + DAY).toISOString());
});

test('InstructionsLoaded goes to the record only, so a new panel does not show a conversation', (t) => {
  const w = wiredRecord(t);
  w.hooks.emit('hook', 't1', hook('InstructionsLoaded', { file_path: path.join(TAB.folder, 'CLAUDE.md'), memory_type: 'Project', load_reason: 'session_start' }), '100');
  assert.deepEqual(w.store.conversations('t1'), []);
  assert.equal(w.store.sessions.size, 0);
  w.record.flush();
  assert.deepEqual(Object.keys(w.read().days[dayOf(START)].loads), ['CLAUDE.md']);
});

test('on Windows, the two spellings of a project folder under ~/.claude/projects count as one', () => {
  const memory = (project) => path.join(HOME, '.claude', 'projects', project, 'memory', 'MEMORY.md');
  assert.equal(shownPath(memory('C--repos-app'), TAB.folder, HOME, 'win32'), '~/.claude/projects/c--repos-app/memory/MEMORY.md');
  assert.equal(shownPath(memory('c--repos-app'), TAB.folder, HOME, 'win32'), '~/.claude/projects/c--repos-app/memory/MEMORY.md');
  assert.equal(shownPath(memory('-home-me-App'), TAB.folder, HOME, 'linux'), '~/.claude/projects/-home-me-App/memory/MEMORY.md');
});

test("the Harness view reads a repository's record as it stands, however the folder is written", (t) => {
  const { record } = makeRecord(t);
  record.takeHook(TAB, hook('SessionStart', { source: 'startup' }));
  const upper = REPO.toUpperCase();
  assert.equal(record.recordOf(upper), record.recordOf(REPO), 'the same record, not a second one for the same file');
  assert.equal(record.recordOf(REPO).days[dayOf(START)].sessions, 1);
  // One not used yet is loaded from its file.
  assert.deepEqual(record.recordOf(path.join(HOME, 'src', 'other')).days, {});
});

test('a record the Harness view opened first is the one the tabs then count into', (t) => {
  const { record, read } = makeRecord(t);
  const shown = record.recordOf(REPO.toUpperCase());
  record.takeHook(TAB, hook('SessionStart', { source: 'startup' }));
  assert.equal(record.recordOf(REPO.toUpperCase()).days[dayOf(START)]?.sessions, 1);
  assert.equal(record.recordOf(REPO), shown);
  assert.equal(record.repos.size, 1, 'one entry, so no two write over the same file');
  record.flush();
  assert.equal(read().days[dayOf(START)].sessions, 1);
});

test('a repeat needs an earlier load in the same session and worktree', (t) => {
  const { record, read, clock } = makeRecord(t);
  const file = path.join(TAB.folder, 'AGENTS.md');
  const visit = hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: file } });
  record.takeHook(TAB, visit);
  record.takeHook(TAB, hook('InstructionsLoaded', { file_path: file }));
  record.takeHook(TAB, hook('SessionStart', { source: 'startup' }));
  record.takeHook(TAB, { ...visit, session_id: 's2' });
  record.takeHook(TAB, { ...visit, agent_id: 'child' });
  record.takeHook(TAB, { ...visit, session_id: undefined });
  record.takeHook({ ...TAB, folder: REPO }, { ...visit, tool_input: { file_path: path.join(REPO, 'AGENTS.md') } });
  clock.now += DAY;
  record.takeHook(TAB, visit);
  record.flush();
  const saved = read();
  assert.equal(saved.days[dayOf(START)].rereads, undefined);
  assert.deepEqual(saved.days[dayOf(clock.now)].rereads, { 'AGENTS.md': 1 });
  assert.ok(!JSON.stringify(saved).includes('s1'));
});

test('hook timing excludes missing durations but includes measured zeroes', (t) => {
  const { record, read } = makeRecord(t);
  for (const durationMs of [10, undefined, 0]) {
    record.takeTranscript(TAB, [attachment({ type: 'hook_success', hookEvent: 'PreToolUse', command: 'check', durationMs })]);
  }
  record.flush();
  const day = read().days[dayOf(START)];
  assert.deepEqual(day.timings['PreToolUse\tcheck'], { n: 2, ms: 10 });
  assert.equal(day.hooks['PreToolUse\tcheck'].runs, 3);
});
