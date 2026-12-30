const assert = require('node:assert/strict');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { inZone, tempDir } = require('./support');
const { claudeCalls } = require('../src/agents/claude/logs');
const { codexCalls } = require('../src/agents/codex/logs');
const { TokenUsage, dayOf, FILE, MARGIN, VERSION } = require('../src/usage/token-usage');
const { localSource, wslSource, usageSources, connectedWsl, mountedPath } = require('../src/usage/usage-sources');
const { folderKey } = require('../src/usage/worktree-paths');
const { usageData, keyOf } = require('../src/usage/usage-view');

// Synthetic log lines: the shapes of Claude Code transcripts and Codex rollout files, with
// placeholder text where the real logs hold prompts and replies.
const at = (time) => new Date(time).toISOString();
function assistant(time, id, usage, { cwd = '/work/app', model = 'claude-opus-5-5', request = 'req_' + id, text = 'REPLY TEXT', branch = undefined } = {}) {
  return JSON.stringify({
    type: 'assistant', timestamp: at(time), cwd, requestId: request, sessionId: 's1', gitBranch: branch,
    message: { id, model, role: 'assistant', content: [{ type: 'text', text }], usage: {
      input_tokens: usage[0], output_tokens: usage[1], cache_read_input_tokens: usage[2], cache_creation_input_tokens: usage[3],
    } },
  });
}
const user = (time) => JSON.stringify({ type: 'user', timestamp: at(time), message: { role: 'user', content: 'PROMPT TEXT with "usage" and "assistant"' } });
const turn = (time, model = 'gpt-5-codex', cwd = '/work/app') => JSON.stringify({ type: 'turn_context', timestamp: at(time), payload: { model, cwd } });
const meta = (time, cwd = '/work/app', branch = undefined) => JSON.stringify({ type: 'session_meta', timestamp: at(time),
  payload: { id: 's', cwd, base_instructions: 'TEXT', ...(branch ? { git: { commit_hash: 'a'.repeat(40), branch, repository_url: 'https://github.com/o/r' } } : {}) } });
function tokens(time, total, last) {
  return JSON.stringify({ type: 'event_msg', timestamp: at(time), payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: total },
    last_token_usage: { input_tokens: last[0], cached_input_tokens: last[1], output_tokens: last[2], reasoning_output_tokens: 1, total_tokens: last[0] + last[2] },
  }, rate_limits: {} } });
}
const lines = (...items) => items.map((line) => line + '\n').join('');

const now = new Date(2026, 11, 20, 12).getTime();
const hour = 60 * 60 * 1000;
const day = 24 * hour;

test('Claude transcripts give usage, model, time and folder, never the text', () => {
  const calls = claudeCalls(lines(
    user(now),
    assistant(now, 'msg_1', [3, 40, 1000, 200]),
    assistant(now, 'msg_1', [3, 40, 1000, 200]),
    assistant(now, 'msg_2', [0, 0, 0, 0]),
    assistant(now, 'msg_3', [1, 1, 1, 1], { model: '<synthetic>' }),
    '{"type":"assistant","usage" broken',
  ) + JSON.stringify({ type: 'assistant', timestamp: 'never', message: { model: 'm', usage: {} } }));
  // The two lines of msg_1 are one call.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { time: now, cwd: '/work/app', branch: '', model: 'claude-opus-5-5', input: 3, output: 40, cacheRead: 1000, cacheWrite: 200, key: 'msg_1:req_msg_1' });
  assert.ok(!JSON.stringify(calls).includes('TEXT'));
  const plain = claudeCalls(JSON.stringify({ type: 'assistant', timestamp: at(now), message: { model: 'm', usage: { input_tokens: -1, output_tokens: 2.5, cache_read_input_tokens: 4 } } }));
  assert.deepEqual(plain, [{ time: now, cwd: '', branch: '', model: 'm', input: 0, output: 0, cacheRead: 4, cacheWrite: 0 }]);
});

test('Codex rollouts count each change of the total once, with the turn model and folder', () => {
  const state = {};
  const calls = codexCalls(lines(
    meta(now, '/work/start'),
    // A resumed session carries the earlier total: only the last call is new.
    tokens(now, 5000, [100, 60, 10]),
    turn(now, 'gpt-5-codex', '/work/app'),
    tokens(now + 1, 5300, [290, 200, 10]),
    tokens(now + 2, 5300, [290, 200, 10]),
    tokens(now + 3, 5300.5, [1, 0, 0]),
  ), state);
  assert.deepEqual(calls, [
    { time: now, cwd: '/work/start', branch: '', model: '', input: 40, output: 10, cacheRead: 60, cacheWrite: 0, key: `codex:${at(now)}:5000:40:10` },
    { time: now + 1, cwd: '/work/app', branch: '', model: 'gpt-5-codex', input: 90, output: 10, cacheRead: 200, cacheWrite: 0, key: `codex:${at(now + 1)}:5300:90:10` },
  ]);
  assert.deepEqual(state, { cwd: '/work/app', branch: '', model: 'gpt-5-codex', total: 5300 });
  // Later reads continue from the state kept for the file.
  const write = JSON.stringify({ type: 'event_msg', timestamp: at(now + 4), payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: 5400 }, last_token_usage: { input_tokens: 90, cached_input_tokens: 40, cache_write_input_tokens: 30, output_tokens: 10 } } } });
  assert.deepEqual(codexCalls(write, state), [{ time: now + 4, cwd: '/work/app', branch: '', model: 'gpt-5-codex', input: 20, output: 10, cacheRead: 40, cacheWrite: 30, key: `codex:${at(now + 4)}:5400:20:10` }]);
  // A deep folder is kept whole, in both logs: a cut one would be another folder.
  const deep = '/work/' + 'nested/'.repeat(60) + 'app';
  assert.equal(codexCalls(lines(turn(now, 'gpt-5-codex', deep), tokens(now + 5, 6000, [10, 0, 1])), state)[0].cwd, deep);
  assert.equal(claudeCalls(assistant(now, 'msg_deep', [1, 1, 1, 1], { cwd: deep }))[0].cwd, deep);
  assert.deepEqual(codexCalls(lines('{"type":"turn_context" broken', JSON.stringify({ type: 'turn_context' }), JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } })), state), []);
});

test('calls carry the branch: Claude\'s gitBranch, and the branch a Codex session started on', () => {
  const claude = claudeCalls(lines(
    assistant(now, 'msg_1', [1, 1, 1, 1], { branch: 'feat/a' }),
    assistant(now, 'msg_2', [1, 1, 1, 1], { branch: 'HEAD' }),
    assistant(now, 'msg_3', [1, 1, 1, 1], { branch: 'x'.repeat(300) }),
  ));
  assert.deepEqual(claude.map((call) => call.branch), ['feat/a', '', '']);
  const state = {};
  const codex = codexCalls(lines(meta(now, '/work/app', 'fix/b'), turn(now), tokens(now, 100, [10, 0, 1])), state);
  assert.equal(codex[0].branch, 'fix/b');
  // A copied session_meta (a fork) keeps the first; later reads continue with the kept state.
  codexCalls(meta(now, '/work/app', 'other'), state);
  assert.equal(codexCalls(tokens(now + 1, 200, [10, 0, 1]), state)[0].branch, 'fix/b');
  // An older rollout without git: no branch.
  assert.equal(codexCalls(lines(meta(now), tokens(now, 50, [5, 0, 1])), {})[0].branch, '');
});

// A source over files in a folder, as localSource reads them, with its own listing.
function folderSource(dir, { id = 'local', kinds = {} } = {}) {
  const base = localSource({ env: {}, home: dir });
  return {
    ...base, id,
    async list() {
      return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => {
        const file = path.join(dir, name);
        const { size, mtimeMs } = fs.statSync(file);
        return { file, size, mtimeMs, kind: kinds[name] || 'claude' };
      });
    },
    folder: (cwd) => cwd,
  };
}

// The counts by "day folder agent model", with "branch" after the folder when `branches`.
function totals(usage, { branches = false, days = usage.state.days } = {}) {
  const sum = {};
  for (const [date, folders] of Object.entries(days)) {
    for (const [folder, byBranch] of Object.entries(folders)) {
      for (const [branch, providers] of Object.entries(byBranch)) {
        for (const [provider, models] of Object.entries(providers)) {
          for (const [model, counts] of Object.entries(models)) {
            const key = [date, folder, ...(branches ? [branch] : []), provider, model].join(' ');
            sum[key] = sum[key] ? sum[key].map((value, i) => value + counts[i]) : counts;
          }
        }
      }
    }
  }
  return sum;
}

test('reading again continues where it stopped, waits for a complete last line and survives a restart', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'a.jsonl');
  const second = assistant(now + 1000, 'msg_2', [1, 2, 3, 4]);
  fs.writeFileSync(file, lines(user(now), assistant(now, 'msg_1', [10, 20, 300, 40]), assistant(now, 'msg_1', [10, 20, 300, 40])) + second.slice(0, 30));
  const reads = [];
  const source = folderSource(logs);
  const read = source.read;
  source.read = (...args) => { reads.push(args.slice(1)); return read(...args); };
  const options = { dataDir: dir, sources: () => [source], now: () => now, pause: async () => {} };
  const usage = new TokenUsage(options);
  assert.equal(await usage.scan(), true);
  const key = `${dayOf(now)} /work/app claude claude-opus-5-5`;
  assert.deepEqual(totals(usage), { [key]: [10, 20, 300, 40, 1] });
  // The partial line is not counted or skipped.
  fs.appendFileSync(file, second.slice(30) + '\n');
  const offset = usage.state.sources.local.files[file].offset;
  reads.length = 0;
  assert.equal(await usage.refresh(0), true);
  assert.equal(reads[0][0], offset);
  assert.deepEqual(totals(usage)[key], [11, 22, 303, 44, 2]);
  assert.equal(await usage.refresh(), false, 'just read');
  // A new instance reads the saved state: nothing is counted twice.
  const again = new TokenUsage(options);
  assert.equal(await again.scan(), false);
  assert.deepEqual(totals(again)[key], [11, 22, 303, 44, 2]);
  const saved = fs.readFileSync(path.join(dir, FILE), 'utf8');
  assert.ok(!saved.includes('TEXT') && !saved.includes('msg_1'));
});

test('subagent copies, resumed copies and moved files are counted once', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  let clock = now;
  const options = { dataDir: dir, sources: () => [folderSource(logs, { kinds: { 'rollout-1.jsonl': 'codex', 'rollout-2.jsonl': 'codex' } })], now: () => clock, pause: async () => {} };
  const usage = new TokenUsage(options);
  const old = now - 5 * day;
  fs.writeFileSync(path.join(logs, 'parent.jsonl'), lines(assistant(old, 'msg_old', [1, 1, 1, 1]), assistant(now - 60000, 'msg_p', [5, 5, 5, 5])));
  // A forked subagent's transcript starts with its parent's calls, then its own.
  fs.writeFileSync(path.join(logs, 'agent-1.jsonl'), lines(assistant(now - 60000, 'msg_p', [5, 5, 5, 5]), assistant(now, 'msg_s', [2, 2, 2, 2])));
  fs.writeFileSync(path.join(logs, 'rollout-1.jsonl'), lines(turn(old), tokens(old, 100, [90, 50, 10])));
  await usage.scan();
  const sum = () => Object.values(totals(usage)).reduce((total, counts) => total + counts[4], 0);
  assert.equal(sum(), 4);
  clock = now + 3 * hour;
  // Restarted: a fork of the parent with a recent copied call, a resumed copy of an old one,
  // and Codex moving a rollout to its archive.
  const later = new TokenUsage(options);
  fs.writeFileSync(path.join(logs, 'fork.jsonl'), lines(assistant(now - 60000, 'msg_p', [5, 5, 5, 5]), assistant(old, 'msg_x', [7, 7, 7, 7]), assistant(clock, 'msg_new', [3, 3, 3, 3])));
  fs.renameSync(path.join(logs, 'rollout-1.jsonl'), path.join(logs, 'rollout-2.jsonl'));
  assert.equal(await later.scan(), true);
  const counts = totals(later);
  assert.equal(Object.values(counts).reduce((total, item) => total + item[4], 0), 5);
  assert.deepEqual(counts[`${dayOf(old)} /work/app codex gpt-5-codex`], [40, 10, 50, 0, 1]);
  assert.equal(later.state.sources.local.files[path.join(logs, 'rollout-1.jsonl')], undefined);
  // A rollout moved to the archive minutes after a read: its recent calls are not counted again.
  fs.writeFileSync(path.join(logs, 'rollout-1.jsonl'), lines(turn(clock - 120000), tokens(clock - 120000, 400, [30, 20, 5])));
  assert.equal(await later.refresh(0), true);
  clock += 60000;
  fs.renameSync(path.join(logs, 'rollout-1.jsonl'), path.join(logs, 'rollout-2.jsonl'));
  assert.equal(await later.refresh(0), false);
  assert.deepEqual(totals(later)[`${dayOf(clock)} /work/app codex gpt-5-codex`], [10, 5, 20, 0, 1]);
  // A call written up to MARGIN after it started is still counted.
  fs.appendFileSync(path.join(logs, 'parent.jsonl'), lines(assistant(clock - MARGIN + 60000, 'msg_slow', [1, 0, 0, 0])));
  clock += 60000;
  assert.equal(await later.refresh(0), true);
});

test('a replaced file, an over-long line, old files and a failing source are handled', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'a.jsonl');
  fs.writeFileSync(file, lines(assistant(now, 'msg_1', [1, 1, 1, 1]), assistant(now, 'msg_2', [1, 1, 1, 1])));
  const good = folderSource(logs);
  const chunks = [];
  const failing = { ...good, id: 'wsl:gone', list: async () => { throw new Error('gone'); } };
  const usage = new TokenUsage({ dataDir: dir, sources: () => [failing, good], now: () => now, pause: async () => {} });
  await usage.scan();
  assert.equal(Object.values(totals(usage))[0][4], 2);
  // Shorter than what was read: read from the start; what it repeats is not counted again.
  fs.writeFileSync(file, lines(assistant(now, 'msg_1', [1, 1, 1, 1]), assistant(now + 1, 'msg_3', [1, 1, 1, 1])).slice(0, 10));
  await usage.refresh(0);
  assert.equal(usage.state.sources.local.files[file].offset, 0);
  fs.writeFileSync(file, lines(assistant(now, 'msg_1', [1, 1, 1, 1]), assistant(now + 1, 'msg_3', [1, 1, 1, 1])));
  await usage.refresh(0);
  assert.equal(Object.values(totals(usage))[0][4], 3);
  // Too old to keep: never read.
  const stale = path.join(logs, 'old.jsonl');
  fs.writeFileSync(stale, lines(assistant(now - 500 * day, 'msg_o', [1, 1, 1, 1])));
  fs.utimesSync(stale, new Date(now - 500 * day), new Date(now - 500 * day));
  // A line longer than any kept is skipped, and reading goes on after it.
  const big = { ...good, read: async (name, start, end) => { chunks.push(start); return name.endsWith('long.jsonl') ? longChunk(start, end) : good.read(name, start, end); },
    list: async () => [...await good.list(), { file: path.join(logs, 'long.jsonl'), size: LONG, mtimeMs: now, kind: 'claude' }] };
  const usage2 = new TokenUsage({ dataDir: path.join(dir, 'other'), sources: () => [big], now: () => now, pause: async () => {} });
  await usage2.scan();
  assert.equal(usage2.state.sources.local.files[stale], undefined);
  assert.equal(usage2.state.sources.local.files[path.join(logs, 'long.jsonl')].offset, LONG);
  assert.ok(Object.keys(totals(usage2)).length > 0);
  assert.deepEqual(Object.values(totals(usage2)).map((counts) => counts[4]).sort(), [3]);
});

// A file whose first line is 72 MB of padding, then a complete call. Read in chunks.
const PAD = 72 * 1024 * 1024;
const TAIL = Buffer.from('\n' + assistant(now, 'msg_long', [5, 5, 5, 5]) + '\n');
const LONG = PAD + TAIL.length;
function longChunk(start, end) {
  const buffer = Buffer.alloc(end - start, 0x61);
  if (end > PAD) TAIL.copy(buffer, Math.max(0, PAD - start), Math.max(0, start - PAD));
  return buffer;
}

test('a stop keeps what was read and writes it once', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(assistant(now, 'msg_1', [1, 1, 1, 1])));
  fs.writeFileSync(path.join(logs, 'b.jsonl'), lines(assistant(now, 'msg_2', [1, 1, 1, 1])));
  let usage;
  usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => usage.stop() });
  await usage.scan();
  assert.equal(Object.values(totals(usage))[0][4], 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
  assert.equal(Object.keys(saved.sources.local.files).length, 1);
  // A broken or older file starts empty.
  fs.writeFileSync(path.join(dir, FILE), '{"version":0}');
  assert.deepEqual(new TokenUsage({ dataDir: dir, sources: () => [] }).state.days, {});
});

test('calls and saved days before the first of the month twelve months back are dropped', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const first = new Date(2025, 11, 1).getTime();
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(assistant(first - 1, 'msg_1', [1, 0, 0, 0]), assistant(first, 'msg_2', [2, 0, 0, 0])));
  let clock = new Date(2026, 11, 31, 23, 59).getTime();
  const options = { dataDir: dir, sources: () => [folderSource(logs)], now: () => clock, pause: async () => {} };
  const usage = new TokenUsage(options);
  await usage.scan();
  assert.deepEqual(totals(usage), { '2025-12-01 /work/app claude claude-opus-5-5': [2, 0, 0, 0, 1] });
  usage.dirty = true;
  usage.save();
  assert.deepEqual(Object.keys(new TokenUsage(options).state.days), ['2025-12-01']);
  clock += 60 * 1000;
  usage.dirty = true;
  usage.save();
  assert.deepEqual(new TokenUsage(options).state.days, {});
});

for (const [zone, now, clock, today, first, before] of [
  ['Asia/Tokyo', '2026-12-31T15:30:00Z', 'Jan 01 2027 00:30:00 GMT+0900', '2027-01-01', '2026-01-01', '2025-12-31'],
  ['America/New_York', '2027-01-01T04:30:00Z', 'Dec 31 2026 23:30:00 GMT-0500', '2026-12-31', '2025-12-01', '2025-11-30'],
]) {
  test(`calls and fix rounds are saved under ${today}, the local date in ${zone}, and days before ${first} are dropped`, async (t) => {
    inZone(t, zone);
    const time = Date.parse(now);
    assert.ok(new Date(time).toString().includes(clock));
    const dir = tempDir(t);
    const logs = path.join(dir, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(said(time - 3, 'u1', human), stopped(time - 2, 'msg_1', 'end_turn'), said(time - 1, 'u2', human)));
    const options = { dataDir: dir, sources: () => [folderSource(logs)], now: () => time, pause: async () => {} };
    const usage = new TokenUsage(options);
    await usage.scan();
    assert.deepEqual([Object.keys(usage.days()), Object.keys(usage.rounds())], [[today], [today]]);
    for (const day of [before, first]) usage.state.days[day] = usage.state.days[today];
    // Old days are dropped when the file is written.
    usage.dirty = true;
    usage.save();
    assert.deepEqual(Object.keys(new TokenUsage(options).state.days).sort(), [first, today]);
  });
}

test('a file in a format no release wrote is read again from the start', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(assistant(now, 'msg_1', [1, 0, 0, 0], { branch: 'main' })));
  const days = { [dayOf(now - 40 * day)]: { '/work/old': { main: { codex: { g: [7, 0, 0, 0, 1] } } } } };
  const base = { seen: {}, sources: { local: { readAt: now - hour, files: {} } }, folders: {}, worktrees: {}, days };
  const legacy = { sources: ['local'], readAt: { local: now - hour }, fresh: {}, days };
  // Development builds of 2026-12-20 wrote these: version 2, version 3 before fix rounds, and
  // version 3 with an older file's counts aside before `offsets`.
  for (const saved of [
    { ...base, version: 2, legacy },
    { ...base, version: VERSION },
    { ...base, version: VERSION, rounds: {}, roundsSince: now - day, legacy },
  ]) {
    fs.writeFileSync(path.join(dir, FILE), JSON.stringify(saved));
    const usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {} });
    assert.deepEqual(usage.state.days, {});
    assert.equal(usage.state.legacy, undefined);
    assert.equal(usage.state.roundsSince, 0);
    await usage.scan();
    assert.deepEqual(totals(usage, { branches: true, days: usage.days() }), { [`${dayOf(now)} /work/app main claude claude-opus-5-5`]: [1, 0, 0, 0, 1] });
  }
});

test('counts are kept per branch, and version 1 is read again once without losing deleted logs', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(
    assistant(now, 'msg_1', [1, 2, 3, 4], { branch: 'feat/a' }),
    assistant(now, 'msg_2', [10, 20, 30, 40], { branch: 'main' }),
    assistant(now - day, 'msg_3', [5, 5, 5, 5]),
  ));
  // Version 1's file: the same calls without branches, one day whose logs are gone since, a
  // folder placed, and a WSL distribution it read.
  // It read them just after the last call.
  const gone = dayOf(now - 40 * day);
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, sources: { local: { readAt: now + 1000, files: {} }, 'wsl:ubuntu': { readAt: now + 1000, files: {} } },
    folders: { '/work/app': { repo: '/work/app', worktree: '/work/app' } },
    days: {
      [dayOf(now)]: { '/work/app': { claude: { 'claude-opus-5-5': [11, 22, 33, 44, 2] } } },
      [dayOf(now - day)]: { '/work/app': { claude: { 'claude-opus-5-5': [5, 5, 5, 5, 1] } } },
      [gone]: { '/work/old': { codex: { g: [7, 0, 0, 0, 1] } } },
    },
  }));
  let sources = [folderSource(logs)];
  const options = { dataDir: dir, sources: () => sources, now: () => now, pause: async () => {} };
  const usage = new TokenUsage(options);
  assert.equal(usage.state.version, VERSION);
  assert.deepEqual(usage.state.folders, { '/work/app': { repo: '/work/app', worktree: '/work/app' } });
  await usage.scan();
  assert.deepEqual(totals(usage, { branches: true }), {
    [`${dayOf(now)} /work/app feat/a claude claude-opus-5-5`]: [1, 2, 3, 4, 1],
    [`${dayOf(now)} /work/app main claude claude-opus-5-5`]: [10, 20, 30, 40, 1],
    [`${dayOf(now - day)} /work/app  claude claude-opus-5-5`]: [5, 5, 5, 5, 1],
  });
  // Until the WSL distribution is read again, days() adds what only version 1 has, on branch ''.
  const merged = totals(usage, { branches: true, days: usage.days() });
  assert.deepEqual(merged[`${gone} /work/old  codex g`], [7, 0, 0, 0, 1]);
  assert.equal(merged[`${dayOf(now)} /work/app  claude claude-opus-5-5`], undefined, 'read again: nothing added');
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).legacy, 'kept aside across a restart');
  assert.ok(new TokenUsage(options).state.legacy);
  // Once it is read again, the difference is kept for good.
  sources = [folderSource(logs), { ...folderSource(path.join(dir, 'empty')), id: 'wsl:ubuntu', list: async () => [] }];
  await usage.scan();
  assert.equal(usage.state.legacy, undefined);
  assert.deepEqual(totals(usage, { branches: true })[`${gone} /work/old  codex g`], [7, 0, 0, 0, 1]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).legacy, undefined);
});

test('the local source finds transcripts, subagent transcripts and rollouts where the agents keep them', async (t) => {
  const home = tempDir(t);
  const claude = path.join(home, 'custom-claude');
  const write = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
  };
  write(path.join(claude, 'projects', 'p', 's.jsonl'));
  write(path.join(claude, 'projects', 'p', 's', 'subagents', 'agent-1.jsonl'));
  write(path.join(claude, 'projects', 'p', 'memory', 'MEMORY.md'));
  write(path.join(home, '.codex', 'sessions', '2026', '12', '20', 'rollout-1.jsonl'));
  write(path.join(home, '.codex', 'sessions', '2026', '12', '20', 'other.jsonl'));
  write(path.join(home, '.codex', 'archived_sessions', 'rollout-2.jsonl'));
  const source = localSource({ env: { CLAUDE_CONFIG_DIR: 'custom-claude' }, home });
  const files = (await source.list()).map(({ file, kind, size }) => [path.relative(home, file), kind, size]).sort();
  assert.deepEqual(files, [
    [path.join('.codex', 'archived_sessions', 'rollout-2.jsonl'), 'codex', 3],
    [path.join('.codex', 'sessions', '2026', '12', '20', 'rollout-1.jsonl'), 'codex', 3],
    [path.join('custom-claude', 'projects', 'p', 's', 'subagents', 'agent-1.jsonl'), 'claude', 3],
    [path.join('custom-claude', 'projects', 'p', 's.jsonl'), 'claude', 3],
  ].sort());
  assert.equal((await source.read(path.join(claude, 'projects', 'p', 's.jsonl'), 1, 10)).toString(), '}\n');
  assert.equal(source.folder(''), '');
  assert.equal(source.folder(home), path.resolve(home));
});

test('a WSL source lists through the agent, leaves to the local source the folders it reads and maps Linux folders', async () => {
  const requests = [];
  const manager = {
    codeServerDir: '/home/me/.worktabs/code-server',
    wsl: {
      name: 'Ubuntu', agent: {},
      async exec(command, args) {
        requests.push([command, ...args.slice(3)]);
        return ['10 1766232000.5 /home/me/.claude/projects/p/s.jsonl', '20 1766232000 /home/me/.claude/projects/p/notes.txt',
          '30 1766232000 /home/me/.codex/sessions/2026/rollout-1.jsonl', '40 1766232000 /home/me/.codex/sessions/2026/x.jsonl', 'junk'].join('\n');
      },
      async request(message) {
        requests.push(message);
        return { data: Buffer.from('hello').toString('base64') };
      },
    },
  };
  // Windows' own Codex folder, seen from WSL: the local source reads it.
  const local = ['C:\\Users\\Me\\.claude\\projects', 'C:\\Users\\Me\\.codex\\sessions', 'C:\\Users\\Me\\.codex\\archived_sessions\\'];
  const source = wslSource(manager, { local, runtime: async () => ({ claude: '/home/me/.claude', codex: '/mnt/c/Users/me/.codex' }) });
  assert.equal(source.id, 'wsl:ubuntu');
  assert.equal(source.label, 'WSL · Ubuntu');
  assert.deepEqual(await source.list(), [{ file: '/home/me/.claude/projects/p/s.jsonl', size: 10, mtimeMs: 1766232000500, kind: 'claude' }]);
  assert.deepEqual(requests[0], ['sh', '/home/me/.claude/projects']);
  assert.equal((await source.read('/home/me/x', 0, 5)).toString(), 'hello');
  assert.deepEqual(requests[1], { op: 'readRange', path: '/home/me/x', start: 0, end: 5 });
  assert.equal(source.folder('/home/me/repo'), '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo');
  assert.equal(source.folder(''), '');
  // A folder on a Windows drive that only WSL's agents use is read through WSL.
  const codex = wslSource(manager, { local, runtime: async () => ({ claude: '/mnt/d/logs/claude', codex: '/home/me/.codex' }) });
  const files = await codex.list();
  assert.deepEqual(files.map((item) => item.kind), ['codex']);
  assert.deepEqual(requests.at(-1), ['sh', '/mnt/d/logs/claude/projects', '/home/me/.codex/sessions', '/home/me/.codex/archived_sessions']);
  requests.length = 0;
  assert.deepEqual(await wslSource(manager, { local, runtime: async () => ({ claude: '/mnt/c/users/me/.claude', codex: '/mnt/c/Users/me/.codex' }) }).list(), []);
  assert.deepEqual(requests, []);
  assert.equal(mountedPath('/mnt/d'), 'd:\\');
  assert.equal(mountedPath('/mnt/data/x'), '');
  assert.equal(mountedPath('/home/me'), '');
  // Only direct connections with code-server's node there; never SSH hosts.
  assert.equal(connectedWsl(manager), true);
  assert.equal(connectedWsl({ ...manager, host: 'server' }), false);
  assert.equal(connectedWsl({ ...manager, codeServerDir: null }), false);
  assert.deepEqual(usageSources({ wsl: new Map([['ubuntu', manager], ['ssh:server', { ...manager, host: 'server' }]]) }).map((item) => item.id), ['local', 'wsl:ubuntu']);
});

// An assistant line whose content block is a tool call, as Claude Code writes one per block.
function toolUse(time, id, usage, name, input, { cwd = '/work/app', branch = 'main' } = {}) {
  const line = JSON.parse(assistant(time, id, usage, { cwd, branch }));
  line.message.content = [{ type: 'tool_use', id: `tool_${id}`, name, input }];
  return JSON.stringify(line);
}
const codexTool = (time, payload) => JSON.stringify({ type: 'response_item', timestamp: at(time), payload });
// Worktrees as worktreeLister lists them: the main worktree and a task worktree next to it.
const worktreeList = () => [{ folder: '/work/app', branch: 'main' }, { folder: '/work/app-task', branch: 'feat/task' }];

test('calls go to the worktree the conversation\'s tool calls work in, sticky per file and across reads', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'main.jsonl');
  fs.writeFileSync(file, lines(
    // Before any path: the transcript's folder and branch.
    assistant(now, 'msg_1', [1, 0, 0, 0], { branch: 'main' }),
    // A reply's text block, then its tool call: the whole reply goes where the tool works.
    assistant(now + 1, 'msg_2', [2, 0, 0, 0], { branch: 'main' }),
    toolUse(now + 1, 'msg_2', [2, 0, 0, 0], 'Bash', { command: 'cd /work/app-task && git status', description: 'TOOL TEXT' }),
    user(now + 2),
    // Later replies stay there; a path in no known worktree changes nothing.
    assistant(now + 3, 'msg_3', [4, 0, 0, 0], { branch: 'main' }),
    toolUse(now + 4, 'msg_4', [8, 0, 0, 0], 'Read', { file_path: '/elsewhere/notes.md' }),
  ));
  // A subagent's transcript keeps its own state: it starts on its own folder.
  fs.writeFileSync(path.join(logs, 'agent-1.jsonl'), lines(assistant(now + 5, 'msg_s', [16, 0, 0, 0], { branch: 'main' })));
  const options = { dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {}, worktrees: async () => worktreeList() };
  const usage = new TokenUsage(options);
  await usage.scan();
  const key = (folder, branch) => `${dayOf(now)} ${folder} ${branch} claude claude-opus-5-5`;
  assert.deepEqual(totals(usage, { branches: true }), {
    [key('/work/app', 'main')]: [17, 0, 0, 0, 2],
    [key('/work/app-task', 'feat/task')]: [14, 0, 0, 0, 3],
  });
  const state = usage.state.sources.local.files[file];
  assert.deepEqual([state.offset, state.worktree, state.worktreeBranch], [fs.statSync(file).size, '/work/app-task', 'feat/task']);
  // After a restart, the next lines continue in that worktree until the main one is named. Back
  // in its own folder, a call keeps the branch the transcript says was checked out then.
  fs.appendFileSync(file, lines(
    assistant(now + 6, 'msg_5', [32, 0, 0, 0], { branch: 'main' }),
    toolUse(now + 7, 'msg_6', [64, 0, 0, 0], 'Edit', { file_path: '/work/app/src/a.js', old_string: 'x', new_string: 'y' }, { branch: 'feat/then' }),
  ));
  const again = new TokenUsage(options);
  await again.scan();
  const counts = totals(again, { branches: true });
  assert.deepEqual(counts[key('/work/app-task', 'feat/task')], [46, 0, 0, 0, 4]);
  assert.deepEqual(counts[key('/work/app', 'main')], [17, 0, 0, 0, 2]);
  assert.deepEqual(counts[key('/work/app', 'feat/then')], [64, 0, 0, 0, 1]);
  const saved = fs.readFileSync(path.join(dir, FILE), 'utf8');
  assert.ok(!saved.includes('TOOL TEXT') && !saved.includes('git status') && !saved.includes('notes.md'), 'tool inputs are never kept');
  assert.deepEqual(again.state.worktrees, {
    [folderKey('/work/app-task')]: { folder: '/work/app-task', branch: 'feat/task' },
    [folderKey('/work/app')]: { folder: '/work/app', branch: 'main' },
  });
  // A reply whose tool call is read after its text block still moves, once.
  fs.appendFileSync(file, lines(assistant(now + 7, 'msg_8', [256, 0, 0, 0], { branch: 'main' })));
  await again.refresh(0);
  fs.appendFileSync(file, lines(toolUse(now + 7, 'msg_8', [256, 0, 0, 0], 'Read', { file_path: '/work/app-task/b.js' }, { branch: 'main' })));
  await again.refresh(0);
  const moved = totals(again, { branches: true });
  assert.deepEqual(moved[key('/work/app-task', 'feat/task')], [302, 0, 0, 0, 5]);
  assert.deepEqual(moved[key('/work/app', 'main')], [17, 0, 0, 0, 2]);
  // On a detached HEAD in its own worktree, a call keeps having no branch.
  fs.writeFileSync(path.join(logs, 'detached.jsonl'), lines(toolUse(now + 8, 'msg_d', [1, 0, 0, 0], 'Read', { file_path: '/work/app/a.js' }, { branch: 'HEAD' })));
  await again.refresh(0);
  assert.deepEqual(totals(again, { branches: true })[key('/work/app', '')], [1, 0, 0, 0, 1]);
  // Removed since: the worktree is no longer listed, yet keeps its folder and branch.
  fs.writeFileSync(path.join(logs, 'later.jsonl'), lines(toolUse(now + 8, 'msg_7', [128, 0, 0, 0], 'Read', { file_path: '/work/app-task/README.md' })));
  const removed = new TokenUsage({ ...options, worktrees: async () => [] });
  await removed.scan();
  assert.deepEqual(totals(removed, { branches: true })[key('/work/app-task', 'feat/task')], [430, 0, 0, 0, 6]);
});

test('branches and models named like what every object has are counted, moved and kept like others', async (t) => {
  for (const name of ['constructor', '__proto__']) {
    const dir = tempDir(t);
    const logs = path.join(dir, 'logs');
    fs.mkdirSync(logs);
    const file = path.join(logs, 'main.jsonl');
    fs.writeFileSync(file, lines(
      said(now, 'u1', human),
      stopped(now + 1, 'msg_1', 'end_turn', { branch: name }),
      said(now + 2, 'u2', human, { branch: name }),
      assistant(now + 3, 'msg_2', [10, 0, 0, 0], { branch: name, model: name }),
    ));
    // Version 1 has a day whose logs are gone since, and the calls above.
    const gone = dayOf(now - 40 * day);
    fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
      version: 1, seen: {}, sources: { local: { readAt: now + 1000, files: {} } }, folders: {},
      days: { [gone]: { '/work/app': { claude: Object.fromEntries([[name, [7, 0, 0, 0, 1]]]) } } },
    }));
    const options = { dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {}, worktrees: async () => worktreeList() };
    const usage = new TokenUsage(options);
    await usage.scan();
    const key = (folder, branch, model) => `${dayOf(now)} ${folder} ${branch} claude ${model}`;
    const before = totals(usage, { branches: true });
    assert.deepEqual(before[key('/work/app', name, name)], [10, 0, 0, 0, 1]);
    assert.deepEqual(before[`${gone} /work/app  claude ${name}`], [7, 0, 0, 0, 1]);
    assert.deepEqual(Object.entries(usage.rounds()[dayOf(now)]['/work/app']), [[name, { claude: 1 }]]);
    // After a restart, a later block of the reply moves it.
    fs.appendFileSync(file, lines(toolUse(now + 3, 'msg_2', [10, 0, 0, 0], 'Read', { file_path: '/work/app-task/b.js' }, { branch: name })));
    const again = new TokenUsage(options);
    assert.deepEqual(totals(again, { branches: true }), before);
    await again.scan();
    const after = totals(again, { branches: true });
    assert.deepEqual(after[key('/work/app-task', 'feat/task', name)], [10, 0, 0, 0, 1]);
    assert.equal(after[key('/work/app', name, name)], undefined);
    assert.equal(Object.hasOwn(Object, 'claude') || Object.hasOwn(Object.prototype, 'claude'), false, 'nothing is written outside the counts');
  }
});

test('Codex calls go to the worktree of the workdir or paths of the tool call before them', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'rollout-1.jsonl'), lines(
    meta(now, '/work/app', 'main'),
    turn(now),
    tokens(now, 100, [10, 0, 1]),
    codexTool(now + 1, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status', workdir: '/work/app-task' }) }),
    tokens(now + 1, 200, [20, 0, 1]),
    tokens(now + 2, 300, [40, 0, 1]),
    codexTool(now + 3, { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"ls", workdir:"/work/app"})' }),
    tokens(now + 3, 400, [80, 0, 1]),
  ));
  const usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs, { kinds: { 'rollout-1.jsonl': 'codex' } })],
    now: () => now, pause: async () => {}, worktrees: async () => worktreeList() });
  await usage.scan();
  const key = (folder, branch) => `${dayOf(now)} ${folder} ${branch} codex gpt-5-codex`;
  assert.deepEqual(totals(usage, { branches: true }), {
    [key('/work/app', 'main')]: [90, 2, 0, 0, 2],
    [key('/work/app-task', 'feat/task')]: [60, 2, 0, 0, 2],
  });
});

test('version 1 is read again once for worktrees, keeping the days whose logs are gone without counting moved calls twice', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  // Today's logs are still there: one call worked in the task worktree, and one in a worktree
  // removed since that only version 1's folder places know.
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(
    assistant(now, 'msg_1', [1, 0, 0, 0], { branch: 'main' }),
    toolUse(now, 'msg_2', [10, 0, 0, 0], 'Read', { file_path: '/work/app-task/a.js' }),
    toolUse(now, 'msg_3', [100, 0, 0, 0], 'Read', { file_path: '/work/app-old/b.js' }),
  ));
  const gone = dayOf(now - 40 * day);
  const opus = (counts) => ({ claude: { 'claude-opus-5-5': counts } });
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, sources: { local: { readAt: now + 1000, files: {} }, 'wsl:ubuntu': { readAt: now + 1000, files: {} } },
    folders: {
      [folderKey('/work/app')]: { repo: '/work/app', worktree: '/work/app' },
      [folderKey('/work/app-old')]: { repo: '/work/app', worktree: '/work/app-old' },
    },
    days: {
      [dayOf(now)]: { '/work/app': opus([111, 0, 0, 0, 3]) },
      [gone]: { '/work/app': opus([7, 0, 0, 0, 1]), '/work/app-old': opus([5, 0, 0, 0, 1]) },
    },
  }));
  let sources = [folderSource(logs)];
  const options = { dataDir: dir, sources: () => sources, now: () => now, pause: async () => {}, worktrees: async () => worktreeList() };
  const usage = new TokenUsage(options);
  assert.equal(usage.state.version, VERSION);
  await usage.scan();
  // The removed worktree is found through its folder place, without a branch.
  const today = (folder, branch) => `${dayOf(now)} ${folder} ${branch} claude claude-opus-5-5`;
  const expected = {
    [today('/work/app', 'main')]: [1, 0, 0, 0, 1],
    [today('/work/app-task', 'feat/task')]: [10, 0, 0, 0, 1],
    [today('/work/app-old', '')]: [100, 0, 0, 0, 1],
    [`${gone} /work/app  claude claude-opus-5-5`]: [7, 0, 0, 0, 1],
    [`${gone} /work/app-old  claude claude-opus-5-5`]: [5, 0, 0, 0, 1],
  };
  // Until the WSL distribution is read again, days() shows the old counts only where the logs
  // are gone, and today's calls once, in their worktrees.
  assert.deepEqual(totals(usage, { branches: true, days: usage.days() }), expected);
  assert.ok(new TokenUsage(options).state.legacy, 'kept aside across a restart');
  sources = [folderSource(logs), { ...folderSource(path.join(dir, 'empty')), id: 'wsl:ubuntu', list: async () => [] }];
  await usage.scan();
  assert.equal(usage.state.legacy, undefined);
  assert.deepEqual(totals(usage, { branches: true }), expected);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).version, VERSION);
});

test('the Usage, worktree scope and PR views take the worktree the calls went to', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(toolUse(now, 'msg_1', [10, 0, 0, 0], 'Bash', { command: 'git -C /work/app-task diff' })));
  const usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {}, worktrees: async () => worktreeList() });
  await usage.scan();
  /** @type {any} */
  const pulls = { refreshing: null, repo: () => undefined, want(wanted) { this.wanted = wanted; } };
  const known = [{ folder: '/work/app', repo: '/work/app' }, { folder: '/work/app-task', repo: '/work/app' }];
  const data = await usageData(usage, { known, active: { repo: '/work/app', folder: '/work/app-task' }, now, pulls });
  // Flags 3: the active tab's repository and its worktree.
  assert.deepEqual(data.rows, [[dayOf(now), 0, 0, 0, 3, 10, 0, 0, 0]]);
  assert.deepEqual([...pulls.wanted.get(keyOf('/work/app')).branches.keys()], ['feat/task']);
});

test('a day whose old logs are gone keeps the calls the older file could not have counted', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const readAt = now - 3 * hour;
  // Version 1 counted two calls this morning; their logs are gone. Two calls came after its read:
  // as many as it had, which must not hide the two it counted.
  fs.writeFileSync(path.join(logs, 'a.jsonl'), lines(
    assistant(now - hour, 'msg_new', [5, 0, 0, 0], { branch: 'main' }),
    assistant(now - hour + 1, 'msg_new2', [5, 0, 0, 0], { branch: 'main' }),
  ));
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, sources: { local: { readAt, files: {} } }, folders: {},
    days: { [dayOf(now)]: { '/work/app': { claude: { 'claude-opus-5-5': [20, 0, 0, 0, 2] } } } },
  }));
  const usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {} });
  await usage.scan();
  assert.equal(usage.state.legacy, undefined, 'settled: its only source was read again');
  const key = (branch) => `${dayOf(now)} /work/app ${branch} claude claude-opus-5-5`;
  assert.deepEqual(totals(usage, { branches: true }), { [key('')]: [20, 0, 0, 0, 2], [key('main')]: [10, 0, 0, 0, 2] });
});

test('a call the older file had read is not fresh, however late its time', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'a.jsonl');
  const readAt = now - 3 * hour;
  // Version 1's last read started at readAt and, while it ran, also read msg_during, written
  // later. It counted that call with two this morning whose logs are gone; msg_after came later.
  const read = lines(assistant(readAt + 1000, 'msg_during', [5, 0, 0, 0], { branch: 'main' }));
  fs.writeFileSync(file, read + lines(assistant(now - hour, 'msg_after', [5, 0, 0, 0], { branch: 'main' })));
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, folders: {},
    sources: { local: { readAt, files: { [file]: { offset: Buffer.byteLength(read) } } }, 'wsl:ubuntu': { readAt, files: {} } },
    days: { [dayOf(now)]: { '/work/app': { claude: { 'claude-opus-5-5': [25, 0, 0, 0, 3] } } } },
  }));
  let sources = [folderSource(logs)];
  const options = { dataDir: dir, sources: () => sources, now: () => now, pause: async () => {} };
  const usage = new TokenUsage(options);
  await usage.scan();
  const key = (branch) => `${dayOf(now)} /work/app ${branch} claude claude-opus-5-5`;
  // Only msg_after is added to what version 1 counted.
  assert.deepEqual(totals(usage, { branches: true, days: usage.days() }), { [key('')]: [25, 0, 0, 0, 3], [key('main')]: [5, 0, 0, 0, 1] });
  // The offsets are kept until the WSL distribution is read again, also across a restart.
  fs.appendFileSync(file, lines(assistant(now, 'msg_later', [5, 0, 0, 0], { branch: 'main' })));
  const restarted = new TokenUsage(options);
  assert.ok(restarted.state.legacy?.offsets);
  await restarted.scan();
  const expected = { [key('')]: [25, 0, 0, 0, 3], [key('main')]: [10, 0, 0, 0, 2] };
  assert.deepEqual(totals(restarted, { branches: true, days: restarted.days() }), expected);
  sources = [folderSource(logs), { ...folderSource(path.join(dir, 'empty')), id: 'wsl:ubuntu', list: async () => [] }];
  await restarted.scan();
  assert.equal(restarted.state.legacy, undefined);
  assert.deepEqual(totals(restarted, { branches: true }), expected);
});

// This machine's Codex folders under `home`, with the folders as the logs give them.
const codexHome = (home) => ({ ...localSource({ env: {}, home }), folder: (cwd) => cwd });

test('a rollout moved to archived_sessions since the older read keeps where that read had stopped', async (t) => {
  const dir = tempDir(t);
  const name = 'rollout-2026-12-20T09-00-00-0193d8f2.jsonl';
  const sessions = path.join(dir, '.codex', 'sessions', '2026', '12', '20');
  const archived = path.join(dir, '.codex', 'archived_sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(archived, { recursive: true });
  const readAt = now - 3 * hour;
  // Version 1's last read started at readAt and, while it ran, also read the call written just
  // after. It counted that call with two this morning whose logs are gone. One call came later,
  // and Codex then moved the rollout to its archive.
  const read = lines(meta(readAt, '/work/app', 'main'), turn(readAt), tokens(readAt + 1000, 100, [10, 0, 1]));
  fs.writeFileSync(path.join(archived, name), read + lines(tokens(now - hour, 200, [10, 0, 1])));
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, folders: {},
    sources: { local: { readAt, files: { [path.join(sessions, name)]: { offset: Buffer.byteLength(read) } } } },
    days: { [dayOf(now)]: { '/work/app': { codex: { 'gpt-5-codex': [30, 3, 0, 0, 3] } } } },
  }));
  const usage = new TokenUsage({ dataDir: dir, sources: () => [codexHome(dir)], now: () => now, pause: async () => {} });
  await usage.scan();
  // The call the older read counted is not counted again; the one past it is.
  assert.equal(usage.state.legacy, undefined);
  const key = (branch) => `${dayOf(now)} /work/app ${branch} codex gpt-5-codex`;
  assert.deepEqual(totals(usage, { branches: true }), { [key('')]: [30, 3, 0, 0, 3], [key('main')]: [10, 1, 0, 0, 1] });
});

test('a moved rollout whose name the older read had more than once, or only in another source, goes by its time', async (t) => {
  const dir = tempDir(t);
  const archived = path.join(dir, '.codex', 'archived_sessions');
  fs.mkdirSync(archived, { recursive: true });
  const readAt = now - 3 * hour;
  const rollout = (name, time, total) => {
    const text = lines(meta(readAt, '/work/app', 'main'), turn(readAt), tokens(time, total, [10, 0, 1]));
    fs.writeFileSync(path.join(archived, name), text);
    return Buffer.byteLength(text);
  };
  // Both calls came after readAt and lie before the offsets the older file has for these names.
  const twice = rollout('rollout-2026-12-20T09-00-00-aaaa.jsonl', readAt + 1000, 100);
  const elsewhere = rollout('rollout-2026-12-20T09-00-00-bbbb.jsonl', readAt + 2000, 300);
  const old = (folder, name) => path.join(dir, '.codex', 'sessions', folder, name);
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, folders: {},
    sources: {
      local: { readAt, files: {
        [old('19', 'rollout-2026-12-20T09-00-00-aaaa.jsonl')]: { offset: twice },
        [old('20', 'rollout-2026-12-20T09-00-00-aaaa.jsonl')]: { offset: twice },
      } },
      'wsl:ubuntu': { readAt, files: { '/home/me/.codex/sessions/rollout-2026-12-20T09-00-00-bbbb.jsonl': { offset: elsewhere } } },
    },
    days: { [dayOf(now)]: { '/work/app': { codex: { 'gpt-5-codex': [100, 10, 0, 0, 5] } } } },
  }));
  const usage = new TokenUsage({ dataDir: dir, sources: () => [codexHome(dir)], now: () => now, pause: async () => {} });
  await usage.scan();
  // Neither offset is used, so both calls count as fresh by the readAt rule.
  const key = (branch) => `${dayOf(now)} /work/app ${branch} codex gpt-5-codex`;
  assert.deepEqual(totals(usage, { branches: true, days: usage.days() }), { [key('')]: [100, 10, 0, 0, 5], [key('main')]: [20, 2, 0, 0, 2] });
});

test('a followed worktree that switched branches gives new calls its branch now', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'a.jsonl');
  fs.writeFileSync(file, lines(toolUse(now, 'msg_1', [1, 0, 0, 0], 'Read', { file_path: '/work/app-task/a.js' })));
  let branch = 'feat/task';
  const usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {},
    worktrees: async () => [{ folder: '/work/app', branch: 'main' }, { folder: '/work/app-task', branch }] });
  await usage.scan();
  branch = 'feat/next';
  fs.appendFileSync(file, lines(assistant(now + 1, 'msg_2', [2, 0, 0, 0], { branch: 'main' })));
  await usage.refresh(0);
  const key = (name) => `${dayOf(now)} /work/app-task ${name} claude claude-opus-5-5`;
  assert.deepEqual(totals(usage, { branches: true })[key('feat/task')], [1, 0, 0, 0, 1]);
  assert.deepEqual(totals(usage, { branches: true })[key('feat/next')], [2, 0, 0, 0, 1]);
});

test('a reply read apart during a rebuild moves with its fresh copy', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'a.jsonl');
  // Version 1 counted two calls whose logs are gone; a reply came after its read.
  fs.writeFileSync(file, lines(assistant(now - hour, 'msg_r', [5, 0, 0, 0], { branch: 'main' })));
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1, seen: {}, sources: { local: { readAt: now - 3 * hour, files: {} }, 'wsl:ubuntu': { readAt: now - 3 * hour, files: {} } }, folders: {},
    days: { [dayOf(now)]: { '/work/app': { claude: { 'claude-opus-5-5': [20, 0, 0, 0, 2] } } } },
  }));
  const usage = new TokenUsage({ dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {}, worktrees: async () => worktreeList() });
  await usage.scan();
  fs.appendFileSync(file, lines(toolUse(now - hour, 'msg_r', [5, 0, 0, 0], 'Read', { file_path: '/work/app-task/a.js' })));
  await usage.refresh(0);
  assert.ok(usage.state.legacy, 'the WSL distribution is not read again yet');
  const key = (folder, name) => `${dayOf(now)} ${folder} ${name} claude claude-opus-5-5`;
  assert.deepEqual(totals(usage, { branches: true, days: usage.days() }), {
    [key('/work/app', '')]: [20, 0, 0, 0, 2],
    [key('/work/app-task', 'feat/task')]: [5, 0, 0, 0, 1],
  });
});

// A reply that stopped (end_turn ends the turn, tool_use does not), and lines Claude Code writes
// as the user's: a prompt typed (origin human) and the rest (meta lines, tool results, task
// notifications, a subagent's delegation prompt, a compaction's summary).
function stopped(time, id, stop, options = {}) {
  const line = JSON.parse(assistant(time, id, [1, 0, 0, 0], options));
  line.message.stop_reason = stop;
  if (options.sidechain) line.isSidechain = true;
  return JSON.stringify(line);
}
function said(time, uuid, extra = {}, { cwd = '/work/app', branch = 'main' } = {}) {
  return JSON.stringify({ type: 'user', uuid, timestamp: at(time), cwd, gitBranch: branch, sessionId: 's1',
    message: { role: 'user', content: [{ type: 'text', text: 'PROMPT TEXT' }] }, ...extra });
}
const human = { origin: { kind: 'human' }, promptSource: 'sdk' };
const toolResult = (time, uuid) => JSON.stringify({ type: 'user', uuid, timestamp: at(time), origin: { kind: 'human' },
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'TOOL OUTPUT' }] } });

test('fix rounds are prompts typed after a turn ended, never the first, a queued one or the agent\'s own lines', () => {
  const state = {};
  const prompts = [];
  claudeCalls(lines(
    // The first prompt of a conversation starts the work.
    said(now, 'u1', human),
    stopped(now + 1, 'msg_1', 'tool_use'),
    toolResult(now + 2, 'u2'),
    // Typed while the agent works: queued, not after a finished turn.
    said(now + 3, 'u3', human),
    stopped(now + 4, 'msg_2', 'end_turn'),
    // Lines that are not the user's prompts, after the turn ended.
    said(now + 5, 'u4', { isMeta: true }),
    said(now + 6, 'u5', { origin: { kind: 'task-notification' } }),
    said(now + 7, 'u6', { origin: { kind: 'peer' }, isMeta: true }),
    said(now + 8, 'u7', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    said(now + 9, 'u8', {}),
    // A subagent's reply in its parent's file does not end or start the parent's turn.
    stopped(now + 10, 'msg_s', 'tool_use', { sidechain: true }),
    said(now + 11, 'u9', human),
    stopped(now + 12, 'msg_3', 'end_turn'),
    said(now + 13, 'u10', { ...human, isSidechain: true }),
  ), state, null, prompts);
  assert.deepEqual(prompts, [{ time: now + 11, cwd: '/work/app', branch: 'main', key: 'prompt:u9' }]);
  // The turn state carries to the next read of the file.
  assert.equal(state.ended, true);
  const next = [];
  claudeCalls(lines(said(now + 14, 'u11', human)), state, null, next);
  assert.deepEqual(next.map((prompt) => prompt.key), ['prompt:u11']);
  assert.equal(state.ended, false);
  assert.ok(!JSON.stringify([prompts, next]).includes('TEXT'));
  // A subagent's transcript: its delegation prompt and tool results are sidechain lines.
  const sub = [];
  claudeCalls(lines(
    said(now, 'a1', { isSidechain: true }),
    stopped(now + 1, 'msg_a', 'end_turn', { sidechain: true }),
    said(now + 2, 'a2', { isSidechain: true, origin: { kind: 'coordinator' } }),
  ), {}, null, sub);
  assert.deepEqual(sub, []);
});

test('Codex fix rounds are user messages after a completed or aborted turn', () => {
  const event = (time, type) => JSON.stringify({ type: 'event_msg', timestamp: at(time), payload: { type, message: 'PROMPT TEXT', images: [] } });
  const state = {};
  const prompts = [];
  codexCalls(lines(
    meta(now, '/work/app', 'main'), turn(now),
    event(now + 1, 'user_message'),
    event(now + 2, 'task_complete'),
    event(now + 3, 'user_message'),
    event(now + 4, 'turn_aborted'),
    event(now + 5, 'user_message'),
    event(now + 6, 'user_message'),
  ), state, null, prompts);
  assert.deepEqual(prompts, [
    { time: now + 3, cwd: '/work/app', branch: 'main', key: `codex-prompt:${at(now + 3)}` },
    { time: now + 5, cwd: '/work/app', branch: 'main', key: `codex-prompt:${at(now + 5)}` },
  ]);
});

test('fix rounds go where the conversation works, once, and count from when they were added', async (t) => {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const file = path.join(logs, 'main.jsonl');
  fs.writeFileSync(file, lines(
    said(now, 'u1', human),
    toolUse(now + 1, 'msg_1', [1, 0, 0, 0], 'Edit', { file_path: '/work/app-task/a.js', old_string: 'x', new_string: 'y' }),
    stopped(now + 2, 'msg_2', 'end_turn'),
    // Sticky: the transcript's own folder says main, the conversation works in the task worktree.
    said(now + 3, 'u2', human),
    stopped(now + 4, 'msg_3', 'end_turn'),
    said(now + 5, 'u3', human),
  ));
  // A resumed conversation's copy of the same lines is not counted again.
  fs.writeFileSync(path.join(logs, 'resumed.jsonl'), lines(stopped(now + 2, 'msg_2', 'end_turn'), said(now + 3, 'u2', human)));
  const options = { dataDir: dir, sources: () => [folderSource(logs)], now: () => now, pause: async () => {}, worktrees: async () => worktreeList() };
  const usage = new TokenUsage(options);
  await usage.scan();
  assert.deepEqual(usage.rounds(), { [dayOf(now)]: { '/work/app-task': { 'feat/task': { claude: 2 } } } });
  assert.equal(usage.state.roundsSince, 0, 'a new file read the logs from the start');
  const saved = fs.readFileSync(path.join(dir, FILE), 'utf8');
  assert.ok(!saved.includes('PROMPT TEXT') && !saved.includes('u2'), 'neither the text nor the IDs are kept');
  // A version 1 file is read again, but the days it kept from deleted logs have no fix rounds:
  // they count from the rebuild.
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ version: 1, seen: {}, sources: {}, folders: {}, days: {} }));
  const later = now + 5 * hour;
  const upgraded = new TokenUsage({ ...options, now: () => later });
  assert.equal(upgraded.state.roundsSince, later);
  await upgraded.scan();
  assert.deepEqual(upgraded.rounds(), usage.rounds());
  assert.equal(new TokenUsage({ ...options, now: () => later + day }).state.roundsSince, later);
  // Kept as long as the tokens.
  const year = new TokenUsage({ ...options, now: () => now + 400 * day });
  assert.ok(year.rounds()[dayOf(now)]);
  year.dirty = true;
  year.save();
  assert.deepEqual(new TokenUsage({ ...options, now: () => now + 400 * day }).rounds(), {});
});

const codedError = (code, file) => Object.assign(new Error(`${code}: '${file}'`), { code });

// Logs in a folder, those in `refused` (by name) not readable, and the calls counted from them.
function refusableLogs(t, { kinds = {} } = {}) {
  const dir = tempDir(t);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const base = folderSource(logs, { kinds });
  const env = {
    dir,
    clock: now,
    refused: new Set(),
    lines: [],
    source: { ...base, read: async (file, start, end) => {
      if (env.refused.has(path.basename(file))) throw codedError('EBUSY', file);
      return base.read(file, start, end);
    } },
    write: (name, ...items) => fs.appendFileSync(path.join(logs, name), lines(...items)),
    fileOf: (name) => path.join(logs, name),
    usage: /** @type {any} */ (null),
    restart: () => {
      env.usage = new TokenUsage({ dataDir: dir, sources: () => [env.source], now: () => env.clock, pause: async () => {}, log: (line) => env.lines.push(line) });
    },
    calls: async () => {
      await env.usage.refresh(0);
      return Object.values(totals(env.usage)).reduce((sum, counts) => sum + counts[4], 0);
    },
  };
  env.restart();
  return env;
}

test('a log that cannot be read does not keep back the others, and is counted once it can', async (t) => {
  const kinds = { 'd.jsonl': 'codex' };
  const old = now - 5 * day;
  for (const refused of ['a.jsonl', 'b.jsonl', 'd.jsonl']) {
    const env = refusableLogs(t, { kinds });
    env.write('a.jsonl', assistant(old, 'msg_a', [1, 1, 1, 1]));
    env.write('b.jsonl', assistant(old, 'msg_b', [1, 1, 1, 1]));
    env.write('d.jsonl', turn(old), tokens(old, 100, [2, 1, 1]));
    env.refused.add(refused);
    assert.equal(await env.calls(), 2, refused);
    assert.equal(await env.calls(), 2, refused);
    assert.equal(env.lines.length, 1, env.lines.join('\n'));
    assert.ok(env.lines[0].includes(env.fileOf(refused)) && env.lines[0].includes('EBUSY'));
    env.refused.clear();
    assert.equal(await env.calls(), 3, refused);
    assert.equal(await env.calls(), 3, refused);
    // The refusal is over: another one leaves a trace again.
    env.write(refused, refused === 'd.jsonl' ? tokens(now, 200, [2, 1, 1]) : assistant(now, 'msg_later', [1, 1, 1, 1]));
    env.refused.add(refused);
    await env.calls();
    assert.equal(env.lines.length, 2);
  }
});

test('calls copied between logs are counted once although one could not be read for days', async (t) => {
  const old = now - 5 * day;
  const parent = assistant(old, 'msg_parent', [1, 1, 1, 1]);
  for (const first of [true, false]) {
    const env = refusableLogs(t);
    if (!first) {
      env.write('0.jsonl', assistant(now - 9 * day, 'msg_0', [1, 1, 1, 1]));
      env.clock = now - 6 * day;
      assert.equal(await env.calls(), 1);
      env.clock = now;
    }
    const before = first ? 0 : 1;
    env.write('a.jsonl', parent, assistant(old + hour, 'msg_a', [1, 1, 1, 1]));
    env.write('b.jsonl', parent, assistant(old + hour, 'msg_b', [1, 1, 1, 1]));
    env.refused.add('b.jsonl');
    assert.equal(await env.calls(), before + 2);
    for (const days of [1, 4]) {
      env.clock = now + days * day;
      env.restart();
      env.write(`fork-${days}.jsonl`, parent, assistant(now + days * day, `msg_fork_${days}`, [1, 1, 1, 1]));
      await env.calls();
    }
    assert.equal(await env.calls(), before + 4);
    env.refused.clear();
    env.restart();
    assert.equal(await env.calls(), before + 5);
    // Then the hashes of older calls go, as copies are told by their time again.
    env.usage.dirty = true;
    env.usage.save();
    const { seen, sources } = JSON.parse(fs.readFileSync(path.join(env.dir, FILE), 'utf8'));
    assert.ok(Object.values(seen).every((time) => time >= env.clock - 2 * day));
    assert.equal(sources.local.readAt, env.clock);
  }
});

test('a first read that was stopped goes on after a restart without counting copies twice', async (t) => {
  const env = refusableLogs(t);
  const copied = assistant(now - 5 * day, 'msg_copied', [1, 1, 1, 1]);
  env.write('a.jsonl', copied);
  env.write('b.jsonl', copied, assistant(now - 4 * day, 'msg_b', [1, 1, 1, 1]));
  const usage = env.usage;
  usage.pause = async () => usage.stop();
  assert.equal(await env.calls(), 1);
  env.restart();
  assert.equal(await env.calls(), 2);
});

test('a read that is stopped is not logged as a refusal', async (t) => {
  const env = refusableLogs(t);
  env.write('a.jsonl', assistant(now, 'msg_a', [1, 1, 1, 1]));
  env.source.read = async () => {
    env.usage.stop();
    throw new DOMException('This operation was aborted', 'AbortError');
  };
  assert.equal(await env.calls(), 0);
  assert.deepEqual(env.lines, []);
});

test('a log refused in the middle keeps what was read of it', async (t) => {
  const env = refusableLogs(t);
  env.write('a.jsonl', assistant(now, 'msg_1', [1, 1, 1, 1]), JSON.stringify({ type: 'user', text: 'x'.repeat(8 * 1024 * 1024) }), assistant(now, 'msg_2', [1, 1, 1, 1]));
  env.write('b.jsonl', assistant(now, 'msg_b', [1, 1, 1, 1]));
  const { read } = env.source;
  let refuse = true;
  env.source.read = async (file, start, end) => {
    if (refuse && start > 0) throw codedError('EBUSY', file);
    return read(file, start, end);
  };
  assert.equal(await env.usage.refresh(0), true);
  assert.equal(await env.calls(), 2);
  refuse = false;
  assert.equal(await env.calls(), 3);
});

test('what was read of a log before its refusal is a change', async (t) => {
  const env = refusableLogs(t);
  env.write('a.jsonl', assistant(now, 'msg_1', [1, 1, 1, 1]), JSON.stringify({ type: 'user', text: 'x'.repeat(8 * 1024 * 1024) }));
  const { read } = env.source;
  env.source.read = async (file, start, end) => {
    if (start > 0) throw codedError('EBUSY', file);
    return read(file, start, end);
  };
  assert.equal(await env.usage.refresh(0), true);
  assert.equal(await env.usage.refresh(0), false);
});

test('a log moved between the listing and its reading is counted where it went', async (t) => {
  const env = refusableLogs(t, { kinds: { 'rollout-1.jsonl': 'codex', 'rollout-2.jsonl': 'codex' } });
  assert.equal(await env.calls(), 0);
  env.clock = now + 3 * day;
  env.write('rollout-1.jsonl', turn(now + day), tokens(now + day, 100, [2, 1, 1]));
  const { list } = env.source;
  env.source.list = async () => {
    const files = await list();
    if (fs.existsSync(env.fileOf('rollout-1.jsonl'))) fs.renameSync(env.fileOf('rollout-1.jsonl'), env.fileOf('rollout-2.jsonl'));
    return files;
  };
  assert.equal(await env.calls(), 0);
  assert.equal(await env.calls(), 1);
});

test('a source that goes away in the middle is left for later, without asking for its other logs', async (t) => {
  const env = refusableLogs(t);
  for (const name of ['a', 'b', 'c']) env.write(`${name}.jsonl`, assistant(now - 5 * day, `msg_${name}`, [1, 1, 1, 1]));
  const { read } = env.source;
  let asked = 0;
  env.source.read = async (file, start, end) => {
    asked += 1;
    if (file.endsWith('a.jsonl')) return read(file, start, end);
    throw new Error('The WSL agent ended');
  };
  assert.equal(await env.usage.refresh(0), true, 'a call was counted');
  assert.equal(await env.calls(), 1);
  assert.equal(asked, 3);
  assert.equal(env.usage.state.sources.local.readAt, undefined);
  assert.equal(env.lines.length, 1, env.lines.join('\n'));
  assert.match(env.lines[0], /The WSL agent ended/);
  env.source.read = read;
  assert.equal(await env.calls(), 3);
});

test('folders and logs that cannot be listed are not taken for deleted ones', async (t) => {
  for (const [method, name] of /** @type {const} */ ([['readdir', 'b'], ['stat', 's.jsonl']])) {
    for (const known of [false, true]) {
      const home = tempDir(t);
      const write = (project, ...items) => {
        const file = path.join(home, '.claude', 'projects', project, 's.jsonl');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, lines(...items));
      };
      let clock = now;
      const logged = [];
      const usage = new TokenUsage({ dataDir: path.join(home, 'data'), sources: () => [localSource({ env: {}, home })], now: () => clock, pause: async () => {}, log: (line) => logged.push(line) });
      const calls = async () => {
        await usage.refresh(0);
        return Object.values(totals(usage)).reduce((sum, counts) => sum + counts[4], 0);
      };
      write('a', assistant(now - 5 * day, 'msg_a', [1, 1, 1, 1]));
      write('b', assistant(now - 5 * day, 'msg_b', [1, 1, 1, 1]));
      if (known) assert.equal(await calls(), 2);
      clock = now + 3 * day;
      write('b', assistant(now + day, 'msg_b2', [1, 1, 1, 1]));
      const real = /** @type {any} */ (fs.promises[method]);
      const refused = t.mock.method(fs.promises, method, async (file, ...rest) => {
        if (path.basename(file) === name && String(file).includes(`${path.sep}b`)) throw codedError('EACCES', file);
        return real(file, ...rest);
      });
      const label = `${method}, ${known ? 'read before' : 'first read'}`;
      assert.equal(await calls(), known ? 2 : 1, label);
      assert.equal(await calls(), known ? 2 : 1, label);
      assert.equal(logged.length, 1, label);
      refused.mock.restore();
      assert.equal(await calls(), 3, label);
      assert.equal(await calls(), 3, label);
    }
  }
});

test('a listing names the log folders that are missing, not a folder or log deleted meanwhile', async (t) => {
  const home = tempDir(t);
  const failed = [];
  const list = () => localSource({ env: {}, home }).list(undefined, (file, error) => failed.push([path.relative(home, file), error.code]));
  assert.deepEqual(await list(), []);
  const codex = [[path.join('.codex', 'sessions'), 'ENOENT'], [path.join('.codex', 'archived_sessions'), 'ENOENT']];
  assert.deepEqual(failed, [[path.join('.claude', 'projects'), 'ENOENT'], ...codex]);
  failed.length = 0;
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 's.jsonl'), '');
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (/** @type {any[]} */ ...args) => {
    if (path.basename(args[0]) === 'p') throw codedError('ENOENT', args[0]);
    return readdir(.../** @type {[any]} */ (args));
  });
  assert.deepEqual(await list(), []);
  assert.deepEqual(failed, codex);
  t.mock.restoreAll();
  failed.length = 0;
  t.mock.method(fs.promises, 'stat', async (file) => { throw codedError('ENOENT', file); });
  assert.deepEqual(await list(), []);
  assert.deepEqual(failed, codex);
});

test('a log folder that goes away while it is listed is left for later', async (t) => {
  for (const [name, known] of /** @type {const} */ ([['projects', true], ['projects', false], ['a', true]])) {
    const home = tempDir(t);
    const root = path.join(home, '.claude', 'projects');
    const file = path.join(root, 'a', 's.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let clock = now;
    const logged = [];
    const usage = new TokenUsage({ dataDir: path.join(home, 'data'), sources: () => [localSource({ env: {}, home })], now: () => clock, pause: async () => {}, log: (line) => logged.push(line) });
    const calls = async () => {
      await usage.refresh(0);
      return Object.values(totals(usage)).reduce((sum, counts) => sum + counts[4], 0);
    };
    fs.writeFileSync(file, lines(assistant(now - 5 * day, 'msg_1', [1, 1, 1, 1])));
    if (known) assert.equal(await calls(), 1);
    fs.appendFileSync(file, lines(assistant(now + hour, 'msg_2', [1, 1, 1, 1])));
    clock = now + day;
    const readdir = fs.promises.readdir;
    // The drive goes away right after the folder `name` was listed.
    const away = t.mock.method(fs.promises, 'readdir', async (/** @type {any[]} */ ...args) => {
      const entries = await readdir(.../** @type {[any]} */ (args));
      if (path.basename(args[0]) === name) fs.renameSync(root, path.join(home, 'away'));
      return entries;
    });
    const label = `${name}, ${known ? 'read before' : 'first read'}`;
    assert.equal(await calls(), known ? 1 : 0, label);
    away.mock.restore();
    assert.equal(logged.length, 1, label);
    assert.ok(logged[0].includes(root), label);
    fs.renameSync(path.join(home, 'away'), root);
    clock += hour;
    assert.equal(await calls(), 2, label);
  }
});

test('a source that cannot be listed leaves one trace, also beside a refused log', async (t) => {
  const env = refusableLogs(t);
  env.write('a.jsonl', assistant(now, 'msg_a', [1, 1, 1, 1]));
  env.write('b.jsonl', assistant(now, 'msg_b', [1, 1, 1, 1]));
  const { list, read } = env.source;
  env.source.list = async () => { throw new Error('The WSL agent does not answer (exec)'); };
  await env.calls();
  await env.calls();
  assert.equal(env.lines.length, 1);
  // a.jsonl is refused before the source goes away at b.jsonl.
  env.source.list = list;
  env.source.read = async (file) => { throw file.endsWith('a.jsonl') ? codedError('EBUSY', file) : new Error('The WSL agent ended'); };
  await env.calls();
  await env.calls();
  assert.equal(env.lines.length, 3, env.lines.join('\n'));
  env.source.read = read;
  assert.equal(await env.calls(), 2);
});

test('copies are told for a source that was away for days, and older hashes are not kept for it', async (t) => {
  const env = refusableLogs(t);
  const logs = path.join(env.dir, 'wsl');
  fs.mkdirSync(logs);
  const wsl = { ...folderSource(logs, { kinds: { 'rollout-1.jsonl': 'codex', 'rollout-2.jsonl': 'codex' } }), id: 'wsl:ubuntu' };
  let sources = [env.source, wsl];
  env.usage.sources = () => sources;
  // Read once with a refusal, then whole, between its two calls (a call can be written while the read runs).
  fs.writeFileSync(path.join(logs, 'rollout-1.jsonl'), lines(turn(now - hour / 2), tokens(now - hour / 2, 100, [2, 1, 1]), tokens(now + hour / 2, 200, [2, 1, 1])));
  const { read } = wsl;
  wsl.read = async (file) => { throw codedError('EBUSY', file); };
  assert.equal(await env.calls(), 0);
  wsl.read = read;
  assert.equal(await env.calls(), 2);
  sources = [env.source];
  for (const days of [2, 5, 8]) {
    env.clock = now + days * day;
    env.write('a.jsonl', assistant(env.clock, `msg_${days}`, [1, 1, 1, 1]));
    await env.calls();
  }
  // Its own last hour and the last two days.
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(env.dir, FILE), 'utf8')).seen).length, 3);
  env.restart();
  env.usage.sources = () => [env.source, wsl];
  fs.renameSync(path.join(logs, 'rollout-1.jsonl'), path.join(logs, 'rollout-2.jsonl'));
  assert.equal(await env.calls(), 5);
});

test('logs in a folder that is away for a while are not taken for deleted ones', async (t) => {
  const home = tempDir(t);
  const file = path.join(home, '.claude', 'projects', 'p', 's.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines(assistant(now, 'msg_1', [1, 1, 1, 1])));
  let clock = now;
  const logged = [];
  const usage = new TokenUsage({ dataDir: path.join(home, 'data'), sources: () => [localSource({ env: {}, home })], now: () => clock, pause: async () => {}, log: (line) => logged.push(line) });
  const calls = async () => {
    await usage.refresh(0);
    return Object.values(totals(usage)).reduce((sum, counts) => sum + counts[4], 0);
  };
  assert.equal(await calls(), 1);
  assert.deepEqual(logged, [], 'Codex is not used here');
  fs.appendFileSync(file, lines(assistant(now + 60000, 'msg_2', [1, 1, 1, 1])));
  fs.renameSync(path.join(home, '.claude'), path.join(home, 'away'));
  clock = now + 3 * hour;
  assert.equal(await calls(), 1);
  assert.equal(await calls(), 1);
  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes(path.join(home, '.claude', 'projects')));
  fs.renameSync(path.join(home, 'away'), path.join(home, '.claude'));
  assert.equal(await calls(), 2);
});

// The script runs in WSL only, and macOS' find has no -printf.
test('the WSL listing names a folder that it may not read', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async (t) => {
  const home = tempDir(t);
  for (const project of ['open', 'closed']) {
    fs.mkdirSync(path.join(home, '.claude', 'projects', project), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', project, 's.jsonl'), '{}\n');
  }
  fs.mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
  const closed = path.join(home, '.claude', 'projects', 'closed');
  const manager = { wsl: { name: 'Ubuntu', exec: async (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } };
  const failed = [];
  const source = wslSource(manager, { local: [], runtime: async () => ({ claude: path.join(home, '.claude'), codex: path.join(home, '.codex') }) });
  fs.chmodSync(closed, 0);
  // Opened again here, as the temporary folder is removed before any hook added now would run.
  const files = await source.list(undefined, (file, error) => failed.push([file, error.code, error.message.includes(closed)]))
    .finally(() => fs.chmodSync(closed, 0o755));
  assert.deepEqual(files.map(({ file }) => file), [path.join(home, '.claude', 'projects', 'open', 's.jsonl')]);
  assert.deepEqual(failed, [[path.join(home, '.claude', 'projects'), undefined, true], [path.join(home, '.codex', 'archived_sessions'), 'ENOENT', false]]);
});

test('a WSL source names the folders that find could not list', async () => {
  const out = ['10 1766232000 /home/me/.claude/projects/p/s.jsonl',
    '! /home/me/.claude/projects\tfind: /home/me/.claude/projects/q: Permission denied', '? /home/me/.codex/sessions', '! /home/me/.codex/archived_sessions'];
  const manager = { wsl: { name: 'Ubuntu', exec: async () => out.join('\n') + '\n' } };
  const failed = [];
  const files = await wslSource(manager, { local: [], runtime: async () => ({ claude: '/home/me/.claude', codex: '/home/me/.codex' }) })
    .list(undefined, (file, error) => failed.push([file, error.code, error.message]));
  assert.equal(files.length, 1);
  assert.deepEqual(failed, [
    ['/home/me/.claude/projects', undefined, 'find: /home/me/.claude/projects/q: Permission denied'],
    ['/home/me/.codex/sessions', 'ENOENT', 'no such folder'],
    ['/home/me/.codex/archived_sessions', undefined, 'find failed'],
  ]);
});
