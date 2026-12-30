const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { inZone, tempDir } = require('./support');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { WINDOW_MS } = require('../src/conversations/activity-history');
const { ActivityLog, FILE, PROMPT_CAP, RECENT_ROWS, RECENT_SPANS, MAX_SAMPLES, MAX_ENTRIES, SAVE_DELAY, dayOf } = require('../src/conversations/activity-log');

const minute = 60 * 1000;
const hour = 60 * minute;
// Noon local time, so the day boundaries below are local midnights.
const start = new Date(2026, 11, 20, 12).getTime();
const folder = path.resolve('/work/app');

function fixture(t, { timelines } = {}) {
  const dir = tempDir(t);
  let now = start;
  const timers = [];
  const log = new ActivityLog({
    dataDir: dir, now: () => now, timelines,
    schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    cancel: (timer) => timers.splice(timers.indexOf(timer), 1),
  });
  const at = (minutes) => { now = start + minutes * minute; return now; };
  const state = (id, value, minutes, where = folder) => log.sync([{ id, folder: where, state: value }], at(minutes));
  const totals = (entries = log.entries(now)) => entries.reduce((sum, entry) => ({
    work: sum.work + entry.work, approval: sum.approval + entry.approval, prompt: sum.prompt + entry.prompt,
    approvals: sum.approvals + entry.approvals, prompts: sum.prompts + entry.prompts,
    approvalTimes: [...sum.approvalTimes, ...entry.approvalTimes], promptTimes: [...sum.promptTimes, ...entry.promptTimes],
  }), { work: 0, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] });
  return { dir, log, at, state, totals, timers, file: path.join(dir, FILE), now: () => now };
}

test('work, approval waits and next-prompt waits come from the state changes', (t) => {
  const { log, state, totals } = fixture(t);
  state('a', 'working', 0);
  state('a', 'waiting', 10);
  state('a', 'working', 13);
  state('a', 'done', 20);
  // Seen or not, a finished turn waits for the next prompt until one starts work.
  state('a', 'idle', 22);
  state('a', 'working', 25);
  state('a', 'done', 30);
  assert.deepEqual(totals(log.state.days[dayOf(start)] ? Object.values(log.state.days[dayOf(start)]) : []), {
    work: 22 * minute, approval: 3 * minute, prompt: 5 * minute, approvals: 1, prompts: 1, approvalTimes: [180], promptTimes: [300],
  });
  // What is open counts up to now, without a duration for the medians.
  const open = totals(log.entries(start + 40 * minute));
  assert.equal(open.prompt, 15 * minute);
  assert.equal(open.prompts, 1);
});

test('a wait for the next prompt counts at most an hour, and its median uses the capped value', (t) => {
  const { log, state, totals } = fixture(t);
  state('a', 'working', 0);
  state('a', 'done', 10);
  state('a', 'working', 10 + 5 * 60);
  const sum = totals();
  assert.equal(sum.prompt, PROMPT_CAP);
  assert.deepEqual(sum.promptTimes, [PROMPT_CAP / 1000]);
  assert.equal(totals(log.entries(start + 20 * hour)).work, 10 * minute + 20 * hour - (10 + 5 * 60) * minute);
});

test('a gap without observations is never counted, and a row first seen finished waits for nothing', (t) => {
  const { log, state, totals } = fixture(t);
  state('a', 'working', 0);
  state('a', 'done', 10);
  // The family goes unobserved (the tab stopped): the wait so far counts, without a median.
  log.sync([], start + 15 * minute);
  // Seen again, finished, then a prompt: nothing between counts.
  state('a', 'idle', 120);
  state('a', 'working', 130);
  state('a', 'waiting', 135);
  log.sync([{ id: 'a', folder, state: null }], start + 140 * minute);
  const sum = totals();
  assert.equal(sum.work, 15 * minute);
  assert.equal(sum.prompt, 5 * minute);
  assert.equal(sum.approval, 5 * minute);
  assert.deepEqual([sum.prompts, sum.approvals], [0, 0]);
  assert.equal(log.live.size, 0);
});

test('time is split at local midnight, and a wait belongs to the day it started', (t) => {
  const { log } = fixture(t);
  const before = new Date(2026, 11, 20, 23, 50).getTime();
  log.sync([{ id: 'a', folder, state: 'working' }], before);
  log.sync([{ id: 'a', folder, state: 'waiting' }], before + 20 * minute);
  log.sync([{ id: 'a', folder, state: 'working' }], before + 30 * minute);
  const days = log.state.days;
  const sum = (day, field) => Object.values(days[day] || {}).reduce((total, entry) => total + entry[field], 0);
  assert.equal(sum('2026-12-20', 'work'), 10 * minute);
  assert.equal(sum('2026-12-21', 'work'), 10 * minute);
  assert.equal(sum('2026-12-21', 'approval'), 10 * minute);
  assert.equal(sum('2026-12-21', 'approvals'), 1);
});

test('entries keep the working folder and fold conversations past the daily limit into one per folder', (t) => {
  const { log, state } = fixture(t);
  state('a', 'working', 0, path.resolve('/work/lib'));
  state('a', 'done', 10, path.resolve('/work/lib'));
  for (let i = 0; i < MAX_ENTRIES + 3; i++) {
    log.sync([{ id: `c${i}`, folder, state: 'working' }], start + 20 * minute);
    log.sync([{ id: `c${i}`, folder, state: 'done' }], start + 21 * minute);
    log.sync([], start + 21 * minute);
  }
  const entries = Object.values(log.state.days[dayOf(start)]);
  assert.equal(entries.length, MAX_ENTRIES + 1);
  assert.equal(entries.find((entry) => entry.folder === path.resolve('/work/lib')).work, 10 * minute);
  assert.equal(entries.filter((entry) => entry.folder === folder).reduce((total, entry) => total + entry.work, 0), (MAX_ENTRIES + 3) * minute);
});

test('durations for medians are bounded per entry, while the counts go on', (t) => {
  const { log, at } = fixture(t);
  for (let i = 0; i < MAX_SAMPLES + 5; i++) {
    log.sync([{ id: 'a', folder, state: 'waiting' }], at(i));
    log.sync([{ id: 'a', folder, state: 'working' }], at(i + 0.5));
  }
  const [entry] = Object.values(log.state.days[dayOf(start)]);
  assert.equal(entry.approvals, MAX_SAMPLES + 5);
  assert.equal(entry.approvalTimes.length, MAX_SAMPLES);
});

test('the record survives a restart, writes are throttled and atomic, and old days are dropped', (t) => {
  const { dir, state, timers, file } = fixture(t);
  state('a', 'working', 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, SAVE_DELAY);
  state('a', 'done', 10);
  assert.equal(timers.length, 1, 'one write for a burst of changes');
  timers[0].fn();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved.days), [dayOf(start)]);
  // Keys and states only: no conversation ID, title or prompt.
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"a"/);
  assert.deepEqual(fs.readdirSync(dir), [FILE]);

  saved.days['2025-01-01'] = { x: { folder, work: 1, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] } };
  fs.writeFileSync(file, JSON.stringify(saved));
  const again = new ActivityLog({ dataDir: dir, now: () => start + 11 * minute, schedule: () => null });
  assert.equal(again.entries().reduce((total, entry) => total + entry.work, 0), 10 * minute + 1);
  again.stop();
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).days), [dayOf(start)]);
});

test('the first of the month twelve months back is the oldest day kept', (t) => {
  const { dir, file } = fixture(t);
  const entry = { folder, work: 1, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] };
  const kept = (/** @type {string[]} */ days, /** @type {Date} */ now) => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: 0, days: Object.fromEntries(days.map((day) => [day, { x: entry }])), recent: {} }));
    new ActivityLog({ dataDir: dir, now: () => now.getTime(), schedule: () => null }).stop();
    return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).days);
  };
  assert.deepEqual(kept(['2025-11-30', '2025-12-01'], new Date(2026, 11, 31, 23, 59)), ['2025-12-01']);
  assert.deepEqual(kept(['2025-12-31', '2026-01-01'], new Date(2027, 0, 1)), ['2026-01-01']);
});

for (const [zone, midnight, clock] of [
  ['Asia/Tokyo', '2026-12-31T15:00:00Z', 'Jan 01 2027 00:00:00 GMT+0900'],
  ['America/New_York', '2027-01-01T05:00:00Z', 'Jan 01 2027 00:00:00 GMT-0500'],
]) {
  test(`a new day starts, and the oldest month goes, at midnight in ${zone}`, (t) => {
    inZone(t, zone);
    const time = Date.parse(midnight);
    assert.ok(new Date(time).toString().includes(clock));
    const { dir, log, file } = fixture(t);
    log.sync([{ id: 'a', folder, state: 'waiting' }], time - 20 * minute);
    log.sync([{ id: 'a', folder, state: 'working' }], time - 10 * minute);
    log.sync([{ id: 'a', folder, state: 'waiting' }], time + 5 * minute);
    log.sync([{ id: 'a', folder, state: 'working' }], time + 7 * minute);
    const days = Object.entries(log.state.days).map(([day, entries]) => [day, ...Object.values(entries).map((entry) => [entry.work, entry.approval, entry.approvals])]);
    assert.deepEqual(days, [['2026-12-31', [10 * minute, 10 * minute, 1]], ['2027-01-01', [5 * minute, 2 * minute, 1]]]);

    const entry = { folder, work: 1, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] };
    const kept = (/** @type {number} */ now) => {
      const saved = Object.fromEntries(['2025-11-30', '2025-12-01', '2025-12-31', '2026-01-01'].map((day) => [day, { x: entry }]));
      fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: 0, days: saved, recent: {} }));
      new ActivityLog({ dataDir: dir, now: () => now, schedule: () => null }).stop();
      return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).days);
    };
    assert.deepEqual(kept(time - 1), ['2025-12-01', '2025-12-31', '2026-01-01']);
    assert.deepEqual(kept(time), ['2026-01-01']);
  });
}

test('a corrupt or foreign file starts empty, and a bad entry is dropped alone', (t) => {
  const { dir, file } = fixture(t);
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(new ActivityLog({ dataDir: dir }).entries(), []);
  fs.writeFileSync(file, JSON.stringify({ version: 2, savedAt: 0, days: {}, recent: {} }));
  assert.deepEqual(new ActivityLog({ dataDir: dir }).state.days, {});
  const good = { folder, work: 5, approval: 0, prompt: 0, approvals: 0, prompts: 0, approvalTimes: [], promptTimes: [] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: start, days: {
    '2026-12-20': { good, bad: { ...good, work: 'x' }, worse: null }, 'not a day': { good },
  }, recent: { ok: { spans: [['working', start - minute, null]], completedAt: null }, bad: { spans: [['typing', 1, 2]], completedAt: null } } }));
  const log = new ActivityLog({ dataDir: dir, now: () => start + minute });
  assert.deepEqual(Object.keys(log.state.days), ['2026-12-20']);
  assert.deepEqual(Object.keys(log.state.days['2026-12-20']), ['good']);
  assert.deepEqual(Object.keys(log.state.recent), ['ok']);
});

test('recent intervals are kept for 24 hours and bounded in rows and intervals', (t) => {
  const rows = [];
  const { dir, log, file, at } = fixture(t, { timelines: () => rows });
  at(0);
  const spans = Array.from({ length: RECENT_SPANS + 10 }, (_, i) => ({ state: 'working', start: start - (RECENT_SPANS + 10 - i) * minute, end: start - (RECENT_SPANS + 9.5 - i) * minute }));
  rows.push({ id: 'busy', spans, completedAt: null });
  rows.push({ id: 'old', spans: [{ state: 'working', start: start - WINDOW_MS - 2 * hour, end: start - WINDOW_MS - hour }], completedAt: null });
  rows.push({ id: 'open', spans: [{ state: 'waiting', start: start - minute, end: null }], completedAt: start - 2 * hour });
  for (let i = 0; i < RECENT_ROWS + 5; i++) rows.push({ id: `r${i}`, spans: [{ state: 'working', start: start - 3 * hour - i * 1000, end: start - 3 * hour - i * 1000 + 500 }], completedAt: null });
  log.save();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(saved.recent).length, RECENT_ROWS);
  const restarted = new ActivityLog({ dataDir: dir, now: () => start + hour });
  // An interval open when the record was written ends there: nothing after it was observed.
  assert.deepEqual(restarted.recall('open'), { spans: [{ state: 'waiting', start: start - minute, end: start }], completedAt: start - 2 * hour });
  assert.equal(restarted.recall('open'), null, 'taken back once');
  assert.equal(restarted.recall('busy').spans.length, RECENT_SPANS);
  assert.equal(restarted.recall('old'), null);
  // Rows not taken back yet stay for the next restart, closed where they ended.
  restarted.save();
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(kept.recent).length, RECENT_ROWS - 2);
});

function storeFixture(t) {
  const dir = tempDir(t);
  let now = start;
  const store = new ConversationStore({ now: () => now });
  const log = new ActivityLog({ dataDir: dir, now: () => now, timelines: () => store.timelines(), schedule: () => null });
  store.recall = (id) => log.recall(id);
  const sync = () => log.sync(store.families().map((family) => ({ id: family.id, state: family.state, folder: family.cwd || folder })));
  store.on('change', sync);
  store.on('state', sync);
  const set = (minutes) => { now = start + minutes * minute; };
  const codex = (minutes, threadId, state, extra = {}) => {
    set(minutes);
    store.handleCodex('tab', { threadId, state, conversation: true, cwd: folder, ...extra }, 'p1');
  };
  const totals = () => log.entries(now).reduce((sum, entry) => ({ work: sum.work + entry.work, approval: sum.approval + entry.approval, prompt: sum.prompt + entry.prompt }), { work: 0, approval: 0, prompt: 0 });
  return { dir, store, log, set, codex, totals };
}

test('a parent and its subagents count once, in the state Activity shows for the family', (t) => {
  const { store, codex, totals, set } = storeFixture(t);
  codex(0, 'parent', 'working', { started: true, turnId: 't1' });
  codex(5, 'child', 'working', { subagent: true, parentThreadId: 'parent', turnId: 'c1', started: true });
  // The child's approval makes the family wait, even while the parent works.
  codex(10, 'child', 'waiting', { subagent: true, parentThreadId: 'parent', turnId: 'c1', pending: [{ id: 1, kind: 'approval' }] });
  codex(12, 'child', 'working', { subagent: true, parentThreadId: 'parent', turnId: 'c1' });
  codex(20, 'child', 'done', { subagent: true, parentThreadId: 'parent', turnId: 'c1', outcome: 'completed' });
  codex(30, 'parent', 'done', { turnId: 't1', outcome: 'completed' });
  set(40);
  assert.equal(store.families().length, 1);
  assert.deepEqual(totals(), { work: 28 * minute, approval: 2 * minute, prompt: 10 * minute });
});

test('a resting row is not observed, and a restart gives its intervals back to Activity', (t) => {
  const { dir, store, log, codex, set, totals } = storeFixture(t);
  codex(0, 'thread', 'working', { started: true, turnId: 't1' });
  codex(10, 'thread', 'done', { turnId: 't1', outcome: 'completed' });
  set(15);
  store.clearTab('tab', { keepRows: true });
  set(50);
  assert.equal(totals().prompt, 5 * minute, 'the stopped tab ends the wait');
  const history = store.history('tab');
  log.stop();

  let now = start + 2 * hour;
  const next = new ConversationStore({ now: () => now });
  const restarted = new ActivityLog({ dataDir: dir, now: () => now, schedule: () => null });
  next.recall = (id) => restarted.recall(id);
  next.restoreHistory('tab', history);
  const [row] = next.displayRows('tab', { timeline: true });
  assert.deepEqual(row.timeline.spans, [{ state: 'working', start, end: start + 10 * minute }]);
  assert.equal(row.timeline.completedAt, start + 10 * minute);
  // A restored row is idle and unobserved until its agent reports it.
  assert.equal(next.families()[0].state, null);
  now += minute;
  next.handleCodex('tab', { threadId: 'thread', state: 'working', started: true, turnId: 't2', conversation: true }, 'p2');
  assert.equal(next.families()[0].state, 'working');
  assert.equal(next.displayRows('tab', { timeline: true })[0].timeline.spans.length, 2);
});

test('a save keeps the time still open, so a crash loses at most the time since the last write', (t) => {
  const { dir, log, state, timers, at } = fixture(t);
  state('a', 'working', 0);
  at(10);
  timers[0].fn();
  // Saves go on while time counts, even without state changes.
  assert.equal(timers.length, 2);
  const crashed = new ActivityLog({ dataDir: dir, now: () => start + 20 * minute });
  assert.equal(crashed.entries().reduce((total, entry) => total + entry.work, 0), 10 * minute);
  // The open part is not counted twice in this run.
  state('a', 'done', 15);
  assert.equal(log.entries().reduce((total, entry) => total + entry.work, 0), 15 * minute);
});

test('time goes to the folder it was spent in when a conversation moves, and a wait keeps its whole duration', (t) => {
  const { log, state } = fixture(t);
  const other = path.resolve('/work/app-task');
  state('a', 'working', 0);
  state('a', 'working', 10, other);
  state('a', 'waiting', 15, other);
  state('a', 'waiting', 17, folder);
  state('a', 'working', 20, folder);
  const by = (where, field) => log.entries().filter((entry) => entry.folder === where).reduce((total, entry) => total + entry[field], 0);
  assert.equal(by(folder, 'work'), 10 * minute);
  assert.equal(by(other, 'work'), 5 * minute);
  assert.equal(by(other, 'approval'), 2 * minute);
  assert.equal(by(folder, 'approval'), 3 * minute);
  assert.deepEqual(log.entries().flatMap((entry) => entry.approvalTimes), [300]);
});
