// #772: a record that cannot be read for a moment is not a missing one.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { repoIdFor } = require('../src/code-server/settings-sync');
const { ActivityLog, FILE: ACTIVITY, MAX_ENTRIES, MAX_SAMPLES, dayOf } = require('../src/conversations/activity-log');
const { HarnessRecord } = require('../src/harness/harness-record');
const { readSavedSync } = require('../src/read-saved');
const { PullUsage, FILE: PULLS } = require('../src/usage/pull-usage');
const { TokenUsage, FILE: TOKENS } = require('../src/usage/token-usage');
const { usageData } = require('../src/usage/usage-view');
const { tempDir } = require('./support');

const MINUTE = 60 * 1000;
const NOW = new Date(2026, 11, 20, 12).getTime();
const TODAY = dayOf(NOW);
const FOLDER = path.resolve('/work/app');

// Reads of `file` end as `outcomes` says, the last one from then on: an error code, or 'ok'.
function reads(t, file, outcomes) {
  const plan = { outcomes, tries: 0 };
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...rest) => {
    if (name !== file) return read(name, ...rest);
    plan.tries += 1;
    const outcome = plan.outcomes.length > 1 ? plan.outcomes.shift() : plan.outcomes[0];
    if (outcome === 'ok') return read(name, ...rest);
    throw Object.assign(new Error(`${outcome}: refused`), { code: outcome });
  });
  return { plan, disk: () => JSON.parse(read(file, 'utf8')), text: () => read(file, 'utf8') };
}

// Timers the test runs itself.
function timers() {
  const waiting = new Set();
  return {
    schedule: (fn) => { const timer = { fn }; waiting.add(timer); return timer; },
    cancel: (timer) => waiting.delete(timer),
    run() { for (const timer of [...waiting]) { waiting.delete(timer); timer.fn(); } },
    get size() { return waiting.size; },
  };
}

function activity(dir, { now = NOW, timelines } = {}) {
  const clock = { now };
  const timer = timers();
  const log = new ActivityLog({ dataDir: dir, now: () => clock.now, timelines, schedule: timer.schedule, cancel: timer.cancel });
  // The conversation works for `minutes`, then waits a minute for an approval that is given.
  const work = (id, minutes, folder = FOLDER) => {
    for (const [state, length] of [['working', minutes], ['waiting', 1], ['working', 0]]) {
      log.sync([{ id, folder, state }]);
      clock.now += length * MINUTE;
    }
    log.sync([]);
  };
  const sum = (days = log.state.days) => Object.values(days).flatMap(Object.values).reduce((all, entry) => ({
    work: all.work + entry.work / MINUTE, approvals: all.approvals + entry.approvals, times: all.times + entry.approvalTimes.length,
  }), { work: 0, approvals: 0, times: 0 });
  return { log, clock, timer, work, sum };
}

test('activity: the times of a file that is refused for a moment are kept', (t) => {
  const dir = tempDir(t);
  const before = activity(dir);
  before.work('a', 5);
  before.log.save();
  const { disk } = reads(t, path.join(dir, ACTIVITY), ['EBUSY', 'EPERM', 'ok']);
  const { log, work, sum } = activity(dir, { now: before.clock.now });
  assert.equal(sum().work, 5);
  work('a', 1);
  log.save();
  assert.equal(sum(disk().days).work, 6);
});

test('activity: while the file stays refused nothing is written, and what was observed is added later', (t) => {
  const dir = tempDir(t);
  const before = activity(dir);
  before.work('a', 5);
  before.log.save();
  const { plan, disk, text } = reads(t, path.join(dir, ACTIVITY), ['EBUSY']);
  const old = text();
  const { log, timer, work, sum, clock } = activity(dir, { now: before.clock.now });
  assert.equal(log.recall('a'), null);
  // Nothing observed yet, and still it goes on trying.
  assert.equal(timer.size, 1);
  work('a', 2);
  work('b', 3, path.resolve('/work/other'));
  timer.run();
  assert.equal(text(), old);
  assert.equal(timer.size, 1);
  assert.equal(sum().work, 5, 'the view has what was observed');
  plan.outcomes = ['ok'];
  timer.run();
  assert.deepEqual(sum(disk().days), { work: 10, approvals: 3, times: 3 });
  assert.deepEqual(sum(), { work: 10, approvals: 3, times: 3 });
  assert.equal(Object.keys(disk().days[TODAY]).length, 2);
  // Added once.
  log.save();
  log.stop();
  assert.equal(sum(disk().days).work, 10);
  assert.equal(activity(dir, { now: clock.now }).sum().work, 10);
});

test('activity: a row shown before the file could be read keeps its older intervals for the next start', (t) => {
  const dir = tempDir(t);
  const span = (start, end) => ({ state: 'working', start: NOW + start * MINUTE, end: NOW + end * MINUTE });
  const row = { id: 'a', spans: [span(0, 5)], completedAt: NOW + 5 * MINUTE };
  activity(dir, { now: NOW + 6 * MINUTE, timelines: () => [row, { ...row, id: 'b' }] }).log.save();
  const { plan } = reads(t, path.join(dir, ACTIVITY), ['EBUSY']);
  const late = activity(dir, { now: NOW + 20 * MINUTE, timelines: () => [{ id: 'a', spans: [span(10, 15)], completedAt: null }] });
  assert.equal(late.log.recall('a'), null);
  plan.outcomes = ['ok'];
  late.log.save();
  const next = activity(dir, { now: NOW + 21 * MINUTE }).log;
  assert.deepEqual(next.recall('a'), { spans: [span(0, 5), span(10, 15)], completedAt: NOW + 5 * MINUTE });
  assert.deepEqual(next.recall('b')?.spans, [span(0, 5)]);
});

test('activity: adding later keeps to the limits per day', (t) => {
  const dir = tempDir(t);
  // All of it on one day.
  const before = activity(dir, { now: new Date(2026, 11, 20).getTime() });
  for (let i = 0; i < MAX_ENTRIES - 1; i++) before.work(`old${i}`, 1);
  for (let i = 0; i < MAX_SAMPLES - 1; i++) before.work('a', 1);
  before.clock.now = NOW;
  before.log.save();
  const work = MAX_ENTRIES + MAX_SAMPLES - 2;
  const { plan, disk } = reads(t, path.join(dir, ACTIVITY), ['EBUSY']);
  const late = activity(dir);
  for (const id of ['a', 'a', 'new1', 'new2']) late.work(id, 1);
  plan.outcomes = ['ok'];
  late.log.save();
  const entries = Object.values(disk().days[TODAY]);
  assert.equal(late.sum(disk().days).work, work + 4);
  assert.equal(late.sum(disk().days).approvals, work + 4);
  assert.deepEqual(Object.keys(disk().days), [TODAY]);
  assert.equal(entries.length, MAX_ENTRIES + 1);
  assert.equal(Math.max(...entries.map((entry) => entry.approvalTimes.length)), MAX_SAMPLES);
});

test('activity: a file that is gone or damaged once it can be read starts with what was observed', (t) => {
  for (const damaged of [null, '{ "days": {']) {
    const dir = tempDir(t);
    const file = path.join(dir, ACTIVITY);
    const before = activity(dir);
    before.work('a', 5);
    before.log.save();
    const { plan, disk, text } = reads(t, file, ['EBUSY']);
    const old = text();
    const { log, work, sum } = activity(dir, { now: before.clock.now });
    work('a', 2);
    log.save();
    // Missing for a moment, as while it is being replaced.
    plan.outcomes = ['ENOENT', 'EBUSY'];
    log.save();
    assert.equal(text(), old);
    if (damaged === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, damaged);
    plan.outcomes = [damaged === null ? 'ENOENT' : 'ok'];
    log.save();
    assert.equal(sum(disk().days).work, 2);
    t.mock.restoreAll();
  }
});

test('a file that is gone right after a refused read is not a missing one yet', (t) => {
  const file = path.join(tempDir(t), 'saved.json');
  reads(t, file, ['EBUSY', 'ENOENT']);
  assert.throws(() => readSavedSync(file), /EBUSY/);
});

test('a file that was refused before is asked once each time, so that long refusals do not add up', (t) => {
  const file = path.join(tempDir(t), 'saved.json');
  const { plan } = reads(t, file, ['EBUSY']);
  assert.throws(() => readSavedSync(file, true), /EBUSY/);
  assert.equal(plan.tries, 1);
});

function harness(dir, { now = NOW } = {}) {
  const timer = timers();
  const record = new HarnessRecord({ dataDir: dir, home: path.resolve('/home/me'), now: () => now, schedule: timer.schedule, cancel: timer.cancel });
  const tab = { repo: FOLDER, folder: FOLDER };
  const turn = () => record.takeHook(tab, { hook_event_name: 'Stop', session_id: 's' });
  const load = (reason, type = 'Project') => record.takeHook(tab, { hook_event_name: 'InstructionsLoaded', session_id: 's', memory_type: type,
    file_path: path.join(FOLDER, 'CLAUDE.md'), load_reason: reason });
  return { record, timer, turn, load, codex: () => record.takeCodex(tab, { kind: 'turns', name: '', value: 1 }), file: path.join(dir, 'repos', repoIdFor(FOLDER), 'harness.json') };
}

test('harness: the counts of a file that is refused for a moment are kept', (t) => {
  const dir = tempDir(t);
  const before = harness(dir);
  before.turn();
  before.record.flush();
  const { disk } = reads(t, before.file, ['EACCES', 'EBUSY', 'ok']);
  const { record, turn } = harness(dir);
  assert.equal(record.recordOf(FOLDER).days[TODAY].turns, 1);
  turn();
  record.flush();
  assert.equal(disk().days[TODAY].turns, 2);
});

test('harness: while the file stays refused nothing is written, and what was counted is added later', (t) => {
  const dir = tempDir(t);
  const yesterday = dayOf(NOW - 24 * 60 * MINUTE);
  const early = harness(dir, { now: NOW - 24 * 60 * MINUTE });
  early.turn();
  early.record.flush();
  const before = harness(dir);
  before.turn();
  before.load('session_start');
  before.codex();
  before.record.flush();
  const { plan, disk, text } = reads(t, before.file, ['EBUSY']);
  const old = text();
  const { record, timer, turn, load, codex } = harness(dir, { now: NOW + MINUTE });
  assert.deepEqual(record.recordOf(FOLDER).days, {});
  // Nothing counted yet, and still it goes on trying.
  assert.equal(timer.size, 1);
  turn();
  load('session_start', '');
  load('compact', '');
  codex();
  timer.run();
  record.flush();
  assert.equal(text(), old);
  assert.equal(timer.size, 1);
  assert.equal(record.recordOf(FOLDER).days[TODAY].turns, 1, 'the view has what was counted');
  // Missing for a moment, as while it is being replaced.
  plan.outcomes = ['ENOENT', 'ok'];
  timer.run();
  for (const saved of [disk(), record.recordOf(FOLDER)]) {
    assert.equal(saved.version, 1);
    assert.equal(saved.repo, FOLDER);
    assert.equal(saved.days[yesterday].turns, 1);
    assert.equal(saved.days[TODAY].turns, 2);
    assert.equal(saved.codexDays[TODAY].turns, 2);
    assert.deepEqual(saved.days[TODAY].loads['CLAUDE.md'], { type: 'Project', reasons: { session_start: 2, compact: 1 } });
    assert.equal(saved.counting.turns, JSON.parse(old).counting.turns);
  }
  turn();
  record.flush();
  assert.equal(disk().days[TODAY].turns, 3);
});

test('harness: a count that the saved file does not have started when it was first counted', (t) => {
  const dir = tempDir(t);
  const { file } = harness(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, repo: FOLDER, days: { [TODAY]: { turns: 4 } }, counting: { turns: '2026-12-01T00:00:00.000Z' } }));
  const { plan, disk } = reads(t, file, ['EBUSY']);
  let now = NOW;
  const record = new HarnessRecord({ dataDir: dir, now: () => now, schedule: () => null, cancel: () => {} });
  record.takeHook({ repo: FOLDER, folder: FOLDER }, { hook_event_name: 'Stop' });
  now += 60 * MINUTE;
  plan.outcomes = ['ok'];
  record.flush();
  assert.equal(disk().days[TODAY].turns, 5);
  assert.equal(disk().counting.turns, '2026-12-01T00:00:00.000Z');
  assert.equal(disk().counting.tools, new Date(NOW).toISOString());
});

// Claude logs with a call per line.
function tokens(dir) {
  const log = path.join(dir, 'a.jsonl');
  const next = path.join(dir, 'b.jsonl');
  let listed = 0;
  const source = {
    id: 'local', folder: (cwd) => cwd,
    async list() {
      listed += 1;
      return [log, next].filter((file) => fs.existsSync(file)).map((file) => {
        const { size, mtimeMs } = fs.statSync(file);
        return { file, size, mtimeMs, kind: 'claude' };
      });
    },
    read: async (file, start, end) => fs.readFileSync(file).subarray(start, end),
  };
  const call = (id, file = log) => fs.appendFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: new Date(NOW).toISOString(), cwd: FOLDER, requestId: id,
    message: { id, model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } })}\n`);
  const open = () => new TokenUsage({ dataDir: dir, sources: () => [source], now: () => NOW, pause: async () => {} });
  const count = (days) => Object.values(days).flatMap(Object.values).flatMap(Object.values).flatMap(Object.values).flatMap(Object.values)
    .reduce((sum, counts) => sum + counts.at(-1), 0);
  return { log, next, call, open, count, listed: () => listed };
}

test('tokens: the counts of a file that is refused for a moment are kept, also without their logs', async (t) => {
  const dir = tempDir(t);
  const { log, call, open, count } = tokens(dir);
  call('a');
  call('b');
  await open().scan();
  fs.unlinkSync(log);
  const { disk } = reads(t, path.join(dir, TOKENS), ['EBUSY', 'EBUSY', 'ok']);
  const usage = open();
  assert.equal(count(usage.days()), 2);
  await usage.scan();
  usage.stop();
  assert.equal(count(disk().days), 2);
});

test('tokens: while the file stays refused no log is read, and later the count goes on where it was', async (t) => {
  const dir = tempDir(t);
  const { log, next, call, open, count, listed } = tokens(dir);
  call('a');
  await open().scan();
  fs.unlinkSync(log);
  call('b', next);
  await open().scan();
  const { plan, disk, text } = reads(t, path.join(dir, TOKENS), ['EBUSY']);
  const old = text();
  const before = listed();
  const usage = open();
  call('c', next);
  assert.equal(await usage.scan(), false);
  const page = await usageData(usage, { known: [], active: null });
  assert.match(page.usageError, /EBUSY/);
  const { tries } = plan;
  usage.days();
  assert.equal(plan.tries, tries, 'only a scan tries again, as each try can wait');
  usage.save();
  assert.equal(text(), old);
  assert.equal(listed(), before);
  plan.outcomes = ['ENOENT', 'ok'];
  // The page asks again soon, not only when the last read is a minute old.
  assert.equal(await usage.refresh(), true);
  assert.equal(count(usage.days()), 3);
  assert.equal(count(disk().days), 3);
  assert.equal((await usageData(usage, { known: [], active: null })).usageError, undefined);
  assert.equal(await usage.scan(), false);
  // Turned off or quit while refused.
  plan.outcomes = ['EBUSY'];
  const text3 = text();
  const stopped = open();
  await stopped.scan();
  stopped.stop();
  assert.equal(text(), text3);
});

test('tokens: a scan tells the page that the counts are back even if no log gained anything', async (t) => {
  const dir = tempDir(t);
  const { call, open } = tokens(dir);
  call('a');
  await open().scan();
  const { plan } = reads(t, path.join(dir, TOKENS), ['EBUSY']);
  const usage = open();
  assert.equal(await usage.scan(), false);
  plan.outcomes = ['ok'];
  assert.equal(await usage.scan(), true);
  assert.equal(await usage.scan(), false);
});

test('the page is told that the times could not be read, beside the times observed', async (t) => {
  const dir = tempDir(t);
  const before = activity(dir);
  before.work('a', 5);
  before.log.save();
  const { plan } = reads(t, path.join(dir, ACTIVITY), ['EBUSY']);
  const { log, work, clock } = activity(dir, { now: before.clock.now });
  work('a', 2);
  const page = await usageData(null, { known: [], active: null, now: clock.now, activity: log });
  assert.match(page.timeError, /EBUSY/);
  assert.equal(page.time.rows.length > 0, true);
  plan.outcomes = ['ok'];
  log.save();
  assert.equal((await usageData(null, { known: [], active: null, now: clock.now, activity: log })).timeError, undefined);
});

test('pull requests: the answers in a file that is refused are kept, also those GitHub cannot be asked for again', async (t) => {
  const dir = tempDir(t);
  const url = 'https://github.com/o/app';
  let now = NOW;
  let asked = 0;
  const open = (remote) => {
    const usage = new PullUsage({ dataDir: dir, now: () => now, remote, mergedPulls: async () => { asked += 1; return new Map(); } });
    usage.want(new Map([['gone', { folder: FOLDER, branches: new Map([['b', TODAY]]) }]]));
    return usage;
  };
  const before = open(async () => ({ url, slug: 'o/app' }));
  await before.refresh();
  // The repository's folder is gone since: only the file still knows its address.
  let tried = 0;
  const gone = async () => { tried += 1; throw new Error('gone'); };
  const { plan, disk, text } = reads(t, path.join(dir, PULLS), ['EBUSY', 'ok']);
  const old = text();
  assert.equal(open(gone).repo('gone')?.url, url, 'refused for a moment');
  plan.outcomes = ['EBUSY'];
  const usage = open(gone);
  await usage.refresh();
  assert.equal(text(), old);
  now += MINUTE;
  await usage.refresh();
  assert.equal(tried, 1, 'not asked again each minute');
  const late = open(gone);
  await late.refresh();
  plan.outcomes = ['ok'];
  assert.equal(await late.refresh(), true, 'the page is told, although GitHub is not asked');
  plan.outcomes = ['ENOENT', 'ok'];
  asked = 0;
  await usage.refresh({ force: true });
  assert.equal(asked, 1);
  assert.deepEqual(disk().repos.gone, { ...JSON.parse(old).repos.gone, checkedAt: now, branches: { b: { checkedAt: now, pulls: [], since: null } } });
});

test('a missing record is not waited for', (t) => {
  const dir = tempDir(t);
  const { file, record } = harness(dir);
  for (const [name, start] of /** @type {[string, () => any][]} */ ([
    [path.join(dir, ACTIVITY), () => activity(dir).log.state], [file, () => record.recordOf(FOLDER)],
    [path.join(dir, TOKENS), () => tokens(dir).open().state], [path.join(dir, PULLS), () => new PullUsage(/** @type {any} */ ({ dataDir: dir })).state],
  ])) {
    const { plan } = reads(t, name, ['ENOENT']);
    start();
    assert.equal(plan.tries, 1, path.basename(name));
    t.mock.restoreAll();
  }
});
