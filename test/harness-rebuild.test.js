const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { rebuildDays, transcriptsOf, projectSlug, within } = require('../src/harness/harness-rebuild');
const { HarnessRecord, dayOf } = require('../src/harness/harness-record');
const { repoIdFor } = require('../src/code-server/settings-sync');
const { tempDir } = require('./support');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 12, 12, 0).getTime();
const at = (time) => new Date(time).toISOString();

// A home folder with a repository and a worktree, and a transcript writer for their sessions.
function makeHome(t) {
  const home = tempDir(t);
  const repo = path.join(home, 'src', 'app');
  const worktree = path.join(home, 'src', 'app-feature');
  const projects = path.join(home, '.claude', 'projects');
  const write = (cwd, session, records, slug = projectSlug(cwd)) => {
    const file = path.join(projects, slug, `${session}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map((record) => JSON.stringify({ cwd, ...record })).join('\n') + '\n');
    return file;
  };
  return { home, repo, worktree, projects, write };
}

const user = (time, content, fields = {}) => ({ type: 'user', timestamp: at(time), message: { role: 'user', content }, ...fields });
const tools = (time, ...uses) => ({ type: 'assistant', timestamp: at(time),
  message: { content: uses.map(([name, input = {}]) => ({ type: 'tool_use', name, input })) } });
const attachment = (time, value) => ({ type: 'attachment', timestamp: at(time), attachment: value });
const stop = (time, command = 'node .claude/hooks/checks.js stop') => ({ type: 'system', subtype: 'stop_hook_summary', timestamp: at(time),
  hookInfos: [{ command, durationMs: 40 }], hookErrors: [] });

test('a project folder is named after its working folder, and sessions belong to the folders they ran in', () => {
  assert.equal(projectSlug('/home/me/src/app.web'), '-home-me-src-app-web');
  assert.equal(projectSlug('\\\\wsl.localhost\\Ubuntu\\home\\me\\app'), '-home-me-app');
  const folder = path.join(path.sep, 'src', 'app');
  assert.ok(within(folder, folder));
  assert.ok(within(folder, path.join(folder, 'web')));
  assert.ok(!within(folder, path.join(path.sep, 'src', 'app-site')));
  assert.ok(within('\\\\wsl.localhost\\Ubuntu\\home\\me\\app', '/home/me/app/web'));
  assert.ok(!within('\\\\wsl.localhost\\Ubuntu\\home\\me\\app', '/home/me/app-site'));
  assert.ok(!within(folder, '\\\\wsl.localhost\\Ubuntu\\src\\app'));
  // Case counts outside Windows, where a volume can be case-sensitive.
  assert.ok(within(folder, folder.toUpperCase(), 'win32'));
  // (Windows' path.relative ignores case by itself.)
  if (process.platform !== 'win32') assert.ok(!within('/src/app', '/src/APP', 'darwin'));
});

test('the transcripts of a folder include its subfolders, and not folders whose name only begins the same', async (t) => {
  const { home, repo, write } = makeHome(t);
  const own = write(repo, 'a', [user(NOW - HOUR, 'hi')]);
  const sub = write(path.join(repo, 'web'), 'b', [user(NOW - HOUR, 'hi')]);
  write(`${repo}-site`, 'c', [user(NOW - HOUR, 'hi')]);
  const old = write(repo, 'd', [user(NOW - 40 * DAY, 'hi')]);
  fs.utimesSync(old, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
  const files = await transcriptsOf([repo], { home, since: NOW - 30 * DAY });
  // The -site folder is listed by name; the session's working folder rules it out when fed.
  assert.ok(files.includes(own) && files.includes(sub));
  assert.ok(!files.includes(old));
  assert.deepEqual(await transcriptsOf([path.join(home, 'none')], { home, since: 0 }), []);
});

test('a rebuild counts what the hooks would have sent, from the transcripts, up to where the record began', async (t) => {
  const { home, repo, worktree, write } = makeHome(t);
  const start = NOW - 2 * DAY;
  const claude = path.join(worktree, 'CLAUDE.md');
  const agents = path.join(worktree, 'AGENTS.md');
  const until = NOW - DAY;
  const memory = path.join(home, '.claude', 'projects', projectSlug(worktree), 'memory', 'MEMORY.md');
  const session = write(worktree, 's1', [
    attachment(start, { type: 'instructions', files: [{ path: claude, type: 'Project' }, { path: agents, type: 'Project' }, { path: memory, type: 'AutoMem' },
      { path: path.join(worktree, '.claude', 'rules', 'web.md'), type: 'Project' }] }),
    user(start + 1000, '<command-message>greet</command-message>\n<command-name>/greet</command-name>'),
    user(start + 1001, [{ type: 'text', text: 'Say hi.' }], { isMeta: true }),
    user(start + 2000, '<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true }),
    user(start + 2001, '<command-name>/context</command-name>'),
    user(start + 2002, '<local-command-stdout>context</local-command-stdout>', { isMeta: true }),
    tools(start + 3000, ['Read', { file_path: claude }], ['Read', { file_path: path.join(worktree, 'index.js') }], ['Skill', { skill: 'review' }]),
    tools(start + 4000, ['Agent', { subagent_type: 'Explore' }]),
    attachment(start + 5000, { type: 'nested_memory', path: path.join(worktree, 'web', 'CLAUDE.md') }),
    attachment(start + 5500, { type: 'hook_success', hookEvent: 'PostToolUse', command: 'node fmt.js', durationMs: 5 }),
    stop(start + 6000),
    { type: 'system', subtype: 'compact_boundary', timestamp: at(start + 7000) },
    attachment(start + 7001, { type: 'instructions', files: [{ path: claude, type: 'Project' }] }),
    stop(start + 8000),
    // Recorded live: left to the record.
    tools(until + 1000, ['Bash']),
    stop(until + 2000),
  ]);
  const subagents = path.join(session.slice(0, -'.jsonl'.length), 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(path.join(subagents, 'agent-1.jsonl'), [
    attachment(start + 4100, { type: 'instructions', files: [{ path: claude, type: 'Project' }, { path: agents, type: 'Project' }] }),
    tools(start + 4200, ['Grep']),
    // Loaded after the record began: counted live.
    attachment(until + 100, { type: 'nested_memory', path: path.join(worktree, 'web', 'CLAUDE.md') }),
  ].map((record) => JSON.stringify({ cwd: worktree, ...record })).join('\n') + '\n');
  // A subagent that started after the record began was counted live.
  fs.writeFileSync(path.join(subagents, 'agent-2.jsonl'), JSON.stringify(attachment(until + 500, { type: 'instructions', files: [{ path: claude, type: 'Project' }] })) + '\n');
  // Another repository whose folder name begins the same.
  write(`${repo}-site`, 's2', [stop(start)], projectSlug(repo) + '-site');

  const days = await rebuildDays({ repo, folders: [repo, worktree], until, home, now: () => NOW });
  assert.deepEqual(Object.keys(days), [dayOf(start)]);
  const day = days[dayOf(start)];
  assert.equal(day.sessions, 1);
  assert.equal(day.turns, 2);
  assert.deepEqual(day.tools, { Read: 2, Skill: 1, Agent: 1, Grep: 1 });
  assert.deepEqual(day.skills, { review: 1 });
  assert.deepEqual(day.agents, { Explore: 1 });
  assert.deepEqual(day.commands, { greet: 1 });
  assert.deepEqual(day.reads, { 'CLAUDE.md': 1 });
  assert.deepEqual(day.loads['CLAUDE.md'].reasons, { session_start: 1, compact: 1 });
  assert.deepEqual(day.loads['AGENTS.md'], { type: 'Project', reasons: { include: 1 }, from: { 'CLAUDE.md': 1 } });
  assert.deepEqual(day.loads['.claude/rules/web.md'].reasons, { session_start: 1 });
  assert.deepEqual(day.loads['web/CLAUDE.md'].reasons, { nested_traversal: 1 });
  assert.equal(day.instructions['CLAUDE.md'].sessions, 2);
  // Auto memory is in the transcript's files, but Claude Code sends no InstructionsLoaded for it.
  assert.ok(Object.keys(day.instructions).some((key) => key.endsWith('/memory/MEMORY.md')));
  assert.ok(!Object.keys(day.loads).some((key) => key.endsWith('/memory/MEMORY.md')));
  assert.deepEqual(day.subagentLoads, { 'CLAUDE.md': { type: 'Project', loads: 1 }, 'AGENTS.md': { type: 'Project', loads: 1 } });
  assert.equal(day.hooks['Stop\tnode .claude/hooks/checks.js stop'].runs, 2);
  assert.equal(day.hooks['PostToolUse\tnode fmt.js'].runs, 1);
});

test('a rebuild fails, to run again, when a projects folder cannot be read, and not when it is missing', async (t) => {
  const { home, repo, write } = makeHome(t);
  write(repo, 'a', [user(NOW - HOUR, 'hi')]);
  assert.deepEqual(await rebuildDays({ repo, folders: [path.join(home, 'gone')], until: NOW, home: path.join(home, 'none'), now: () => NOW }), {});
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (dir, options) => {
    if (String(dir).endsWith('projects')) throw Object.assign(new Error('the distribution did not answer'), { code: 'EIO' });
    return readdir(dir, options);
  });
  await assert.rejects(rebuildDays({ repo, folders: [repo], until: NOW, home, now: () => NOW }), /did not answer/);
});

test('a rebuild closes each transcript, also one it stops reading at the cutoff', async (t) => {
  const { home, repo, write } = makeHome(t);
  write(repo, 'a', [stop(NOW - 2 * HOUR), stop(NOW - HOUR), stop(NOW)]);
  write(`${repo}-site`, 'b', [stop(NOW - 2 * HOUR)]);
  const open = fs.createReadStream;
  const streams = [];
  t.mock.method(fs, 'createReadStream', (...args) => { const stream = open(...args); streams.push(stream); return stream; });
  const days = await rebuildDays({ repo, folders: [repo], until: NOW - HOUR, home, now: () => NOW });
  assert.equal(days[dayOf(NOW - 2 * HOUR)].turns, 1);
  assert.equal(streams.length, 2);
  assert.ok(streams.every((stream) => stream.destroyed));
});

test('a session of plain messages is counted, on the day it started', async (t) => {
  const { home, repo, write } = makeHome(t);
  const evening = new Date(2026, 11, 10, 23, 50).getTime();
  write(repo, 'a', [user(evening, 'what does this repository do?'), { type: 'assistant', timestamp: at(evening + 20 * 60 * 1000), message: { content: [{ type: 'text', text: 'It…' }] } }]);
  const days = await rebuildDays({ repo, folders: [repo], until: NOW, home, now: () => NOW });
  assert.deepEqual(Object.keys(days), [dayOf(evening)]);
  assert.equal(days[dayOf(evening)].sessions, 1);
});

// A record whose rebuilds run as soon as they are queued, and whose writes wait for flush().
function makeRecord(t, rebuild, { now = NOW } = {}) {
  const dataDir = tempDir(t);
  const logs = [];
  const record = new HarnessRecord({ dataDir, now: () => now, schedule: (fn) => (fn === undefined ? null : (setImmediate(fn), null)),
    cancel: () => {}, rebuild, rebuildDelay: 0, log: (line) => logs.push(line) });
  const file = (repo) => path.join(dataDir, 'repos', repoIdFor(repo), 'harness.json');
  return { record, dataDir, logs, file };
}

test('the days before a record began are rebuilt once, and added to what it kept', async (t) => {
  const repo = path.join(path.sep, 'src', 'app');
  const calls = [];
  const rebuilt = { [dayOf(NOW - 3 * DAY)]: { sessions: 2, tools: { Bash: 1 } }, [dayOf(NOW - DAY)]: { sessions: 1, tools: { Bash: 2, Read: 1 },
    loads: { 'CLAUDE.md': { type: 'Project', reasons: { session_start: 1 } } } }, [dayOf(NOW - 40 * DAY)]: { sessions: 9 } };
  const { record, file } = makeRecord(t, async (...args) => { calls.push(args); return rebuilt; });
  // What an earlier version kept: the day it began, without `counting`.
  fs.mkdirSync(path.dirname(file(repo)), { recursive: true });
  fs.writeFileSync(file(repo), JSON.stringify({ version: 1, repo, days: { [dayOf(NOW - DAY)]: { sessions: 1, tools: { Bash: 3 },
    loads: { 'CLAUDE.md': { type: 'Project', reasons: { session_start: 2 } } } } } }));
  record.takeHook({ repo, folder: repo }, { hook_event_name: 'Stop' });
  await record.rebuilding;
  record.flush();
  const before = new Date(NOW - DAY);
  assert.deepEqual(calls, [[repo, new Date(before.getFullYear(), before.getMonth(), before.getDate()).getTime()]]);
  const saved = JSON.parse(fs.readFileSync(file(repo), 'utf8'));
  assert.deepEqual(saved.days[dayOf(NOW - 3 * DAY)], { sessions: 2, tools: { Bash: 1 } });
  assert.deepEqual(saved.days[dayOf(NOW - DAY)], { sessions: 2, tools: { Bash: 5, Read: 1 },
    loads: { 'CLAUDE.md': { type: 'Project', reasons: { session_start: 3 } } } });
  assert.equal(saved.days[dayOf(NOW - 40 * DAY)], undefined);
  assert.equal(saved.rebuilt.until, new Date(calls[0][1]).toISOString());

  // A later run finds it rebuilt.
  const again = makeRecord(t, async () => { throw new Error('not again'); });
  fs.mkdirSync(path.dirname(again.file(repo)), { recursive: true });
  fs.writeFileSync(again.file(repo), JSON.stringify(saved));
  again.record.takeHook({ repo, folder: repo }, { hook_event_name: 'Stop' });
  await again.record.rebuilding;
  assert.deepEqual(again.logs, []);
});

test('a rebuild that fails is logged and left to the next start, and a new record is rebuilt up to this run', async (t) => {
  const repo = path.join(path.sep, 'src', 'app');
  const other = path.join(path.sep, 'src', 'web');
  const order = [];
  const { record, file, logs } = makeRecord(t, async (target, until) => {
    order.push([target, until]);
    if (target === repo) throw new Error('disk gone');
    return {};
  });
  record.takeHook({ repo, folder: repo }, { hook_event_name: 'Stop' });
  record.takeHook({ repo: other, folder: other }, { hook_event_name: 'Stop' });
  // The same repository again does not queue another.
  record.takeHook({ repo, folder: repo }, { hook_event_name: 'Stop' });
  await record.rebuilding;
  record.flush();
  assert.deepEqual(order, [[repo, NOW], [other, NOW]]);
  assert.match(logs[0], /disk gone/);
  assert.equal(JSON.parse(fs.readFileSync(file(repo), 'utf8')).rebuilt, undefined);
  assert.ok(JSON.parse(fs.readFileSync(file(other), 'utf8')).rebuilt);
});

test('a record kept only in memory has no file to write', () => {
  const record = new HarnessRecord({ dataDir: null, schedule: () => null, cancel: () => {} });
  record.takeHook({ repo: 'app', folder: 'app' }, { hook_event_name: 'Stop' });
  record.flush();
  assert.equal(record.repos.get('app')?.file, null);
  assert.equal(record.repos.get('app')?.record.days[dayOf(Date.now())].turns, 1);
});
