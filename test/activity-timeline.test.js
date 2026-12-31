const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Document, makeLocalStorage } = require('./support/sidebar-dom');
const { t } = require('../src/i18n');
const { activityText } = require('../src/sidebar/time');
const activityAxis = require('../src/harness-view/timeline');
const { WINDOW_MS } = require('../src/conversations/activity-history');

const minute = 60000;
const span = (state, start, end) => ({ state, start: start * minute, end: end === null ? null : end * minute });

const HALF_HOUR = 30 * minute;

test('Activity offers four periods, defaults to two hours and keeps history for the longest', () => {
  const { periods, defaultPeriod } = activityAxis;
  assert.deepEqual(Object.keys(periods), ['30m', '2h', '8h', '24h']);
  assert.equal(periods[defaultPeriod].duration, 2 * 60 * minute);
  assert.equal(Math.max(...Object.values(periods).map((period) => period.duration)), WINDOW_MS);
});

test('Activity shares an axis, preserves real starts and leaves gaps blank', () => {
  const layout = activityAxis.layout({ spans: [
    span('working', 5, 12), span('waiting', 12, 16), span('working', 16, 22), span('working', 27, null),
  ] }, HALF_HOUR, HALF_HOUR);
  assert.deepEqual(layout.bars.map((b) => [b.state, Math.round(b.left * 0.3), Math.round(b.width * 0.3), b.open]), [
    ['working', 5, 7, false], ['waiting', 12, 4, false], ['working', 16, 6, false], ['working', 27, 3, true],
  ]);
  assert.equal(layout.check, null);
  assert.deepEqual(activityAxis.layout(null, 0, HALF_HOUR), { bars: [], check: null, unknown: null });
  const clipped = activityAxis.layout({ spans: [
    span('working', -12, -5), span('working', -5, 15), { state: 'waiting', start: HALF_HOUR - 1, end: null },
  ], completedAt: 15 * minute }, HALF_HOUR, HALF_HOUR);
  assert.equal(clipped.check, 50);
  assert.equal(clipped.bars.length, 2);
  assert.equal(clipped.bars[0].left, 0);
  assert.equal(clipped.bars[0].start, -5 * minute);
  assert.ok(clipped.bars[1].width > 0);
  assert.equal(activityAxis.layout({ completedAt: -1 }, HALF_HOUR, HALF_HOUR).check, null);
  // Two hours: the same intervals take a quarter of the room.
  const wide = activityAxis.layout({ spans: [span('working', 60, 90)] }, 120 * minute, 120 * minute);
  assert.deepEqual(wide.bars.map((b) => [b.left, b.width]), [[50, 25]]);
});

test('short intervals keep a minimum width in place without moving their neighbours or real times', () => {
  const day = 24 * 60 * minute;
  const second = 1000;
  const now = day;
  const spans = [
    { state: 'working', start: 0, end: 12 * 60 * minute },
    { state: 'waiting', start: 12 * 60 * minute, end: 12 * 60 * minute + second },
    { state: 'working', start: 12 * 60 * minute + second, end: 18 * 60 * minute },
    { state: 'working', start: now - second, end: null },
  ];
  const { bars } = activityAxis.layout({ spans }, now, day, 0.5);
  const [first, wait, work, last] = bars;
  assert.deepEqual([first.left, first.width, first.short], [0, 50, false]);
  assert.deepEqual([wait.left, wait.width, wait.short], [50, 0.5, true]);
  assert.equal(wait.until - wait.start, second);
  // The next bar keeps its own place; the short one is drawn over its start.
  assert.ok(Math.abs(work.left - 50) < 0.01);
  assert.equal(work.short, false);
  // A short bar at the right end stays inside the axis.
  assert.deepEqual([last.left, last.width, last.short], [99.5, 0.5, true]);
  // Without a minimum, the widths are exact.
  assert.ok(activityAxis.layout({ spans }, now, day).bars[1].width < 0.01);
  // More short intervals than fit at the minimum overlap at their own times, never piled at an end.
  const dense = Array.from({ length: 1000 }, (_, i) => ({ state: i % 2 ? 'waiting' : 'working', start: i * 60 * second, end: i * 60 * second + second }));
  const packed = activityAxis.layout({ spans: dense }, now, day, 1).bars;
  assert.equal(packed.length, 1000);
  assert.ok(packed.every((b, i) => b.width === 1 && Math.abs(b.left - Math.min(i * 60 * second / day * 100, 99)) < 1e-9));
});

test('ticks fall on round local times for each period, before Now', () => {
  const now = new Date(2026, 0, 15, 14, 37, 20).getTime();
  const times = (period) => activityAxis.ticks(now, period).map((mark) => activityAxis.time(mark.at));
  assert.deepEqual(times('30m'), ['14:10', '14:15', '14:20', '14:25', '14:30', '14:35']);
  assert.deepEqual(times('2h'), ['13:00', '13:30', '14:00', '14:30']);
  assert.deepEqual(times('8h'), ['08:00', '10:00', '12:00', '14:00']);
  assert.deepEqual(times('24h'), ['16:00', '20:00', '00:00', '04:00', '08:00', '12:00']);
  const day = activityAxis.ticks(now, '24h');
  assert.deepEqual(day.map((mark) => mark.index), [4, 5, 0, 1, 2, 3]);
  assert.ok(Math.abs(day[0].left - (82 + 40 / 60) / 1440 * 100) < 1e-9);
  // A tick at the left edge is drawn; one at Now is left to the Now label.
  const round = new Date(2026, 0, 15, 14, 30).getTime();
  const edge = activityAxis.ticks(round, '30m');
  assert.deepEqual(edge.map((mark) => activityAxis.time(mark.at)), ['14:00', '14:05', '14:10', '14:15', '14:20', '14:25']);
  assert.equal(edge[0].left, 0);
  assert.deepEqual(activityAxis.ticks(NaN, '2h'), []);
});

test('tick labels thin out to the same round times and never cross the ends or Now', () => {
  const now = new Date(2026, 0, 15, 14, 37, 20).getTime();
  const marks = activityAxis.ticks(now, '30m');
  const widths = marks.map(() => 32);
  // 100px apart: every label but the one beside Now.
  assert.deepEqual(activityAxis.fit(marks, '30m', 600, widths, 26), [true, true, true, true, true, false]);
  // 33px apart: every second one counted from midnight, here 14:10 and 14:20; 14:30 would touch Now.
  assert.deepEqual(activityAxis.fit(marks, '30m', 200, widths, 26), [true, false, true, false, false, false]);
  // At 170px, 14:10 would cross the left end.
  assert.deepEqual(activityAxis.fit(marks, '30m', 170, widths, 26), [false, false, true, false, false, false]);
  const later = activityAxis.ticks(now + 5 * minute, '30m');
  const shown = activityAxis.fit(later, '30m', 200, widths, 26);
  assert.deepEqual(later.filter((_, i) => shown[i]).map((mark) => activityAxis.time(mark.at)), ['14:20', '14:30']);
  // A label that would cross the left end is hidden.
  const edge = activityAxis.ticks(new Date(2026, 0, 15, 14, 30).getTime(), '30m');
  assert.equal(activityAxis.fit(edge, '30m', 600, edge.map(() => 32), 26)[0], false);
  assert.ok(activityAxis.fit(marks, '30m', 0, widths, 26).every((show) => !show));
  const day = activityAxis.ticks(now, '24h');
  const dayShown = activityAxis.fit(day, '24h', 200, day.map(() => 32), 26);
  assert.deepEqual(day.filter((_, i) => dayShown[i]).map((mark) => activityAxis.time(mark.at)), ['00:00', '08:00']);
});

function fixture(DateClass = Date, stored = {}) {
  const document = new Document();
  const add = (id) => {
    const node = document.createElement('div');
    node.setAttribute('id', 'overview' + (id ? '-' + id : ''));
    document.body.append(node);
    return node;
  };
  for (const id of ['', 'summary', 'error', 'empty', 'ticks', 'axis', 'legend']) add(id);
  const periods = document.createElement('div');
  periods.setAttribute('id', 'activity-period');
  document.body.append(periods);
  for (const value of ['30m', '2h', '8h', '24h']) {
    const button = document.createElement('button');
    button.value = value;
    periods.append(button);
  }
  const list = add('list');
  const scope = add('scope');
  const target = add('target');
  target.selectedOptions = [];
  for (const value of ['all', 'repo', 'worktree']) {
    const button = document.createElement('button');
    button.value = value;
    scope.append(button);
  }
  const opened = [];
  const dismissed = [];
  let clock, observer, resized;
  const localStorage = makeLocalStorage(stored);
  const running = new Set();
  const context = vm.createContext({
    document, Date: DateClass, createSessionDates: require('../src/sidebar/session-dates').createSessionDates, pageLanguage: 'en',
    activityAxis, activityText, t, createIcons: () => ({ agentIcon: () => document.createElement('i') }),
    AGENT_NAMES: require('../src/agents/agent-names').AGENT_NAMES,
    setInterval: (tick) => { clock = tick; return 42; }, clearInterval: () => { clock = undefined; },
    requestAnimationFrame: (fn) => fn(),
    localStorage, ResizeObserver: class {
      constructor(cb) { resized = cb; }
      observe() {}
    },
    IntersectionObserver: class {
      constructor(cb) { observer = cb; }
      observe(node) { running.add(node); }
      unobserve(node) { running.delete(node); }
    },
  });
  for (const file of ['stored-choice.js', 'harness-view/overview.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
  }
  const view = context.createSessionList((key) => opened.push(key), (key) => dismissed.push(key));
  const show = (count = running.size) => observer([...running].slice(0, count).map((target) => ({ target, isIntersecting: true })));
  return { document, list, scope, periods, createScopeControls: context.createScopeControls, opened, dismissed, view, show, localStorage, clock: () => clock, resize: () => resized() };
}

const prompt = Date.now();
function row(key, extra = {}) {
  const since = Date.now() - minute;
  return {
    key, lastPromptAt: prompt, title: 'Resume chats', repo: 'demo', branch: 'main', provider: 'codex', state: 'working', since,
    display: { state: 'working', since }, timeline: { spans: [{ state: 'working', start: since, end: null }] },
    available: true, saved: true, ...extra,
  };
}

test('inspection, nested parent actions, scopes, disabled reasons and focus use stable keys', () => {
  const { view, document, list, show, opened, scope, createScopeControls } = fixture();
  const child = { ...row('child'), depth: 1, name: 'Review tests' };
  const parent = row('p', { sameRepo: true, current: true, children: [child] });
  const other = row('other', { sameRepo: true, host: 'Ubuntu' });
  const inactiveRow = row('closed', { state: 'idle', branch: '', saved: false });
  const rows = [parent, other, row('third', { available: false }), inactiveRow];
  view.watch(true);
  view.update(rows);
  show();
  assert.equal(list.querySelectorAll('.family').length, 4);
  // A Codex child gets no dismissal (#504): its button stays hidden.
  const shown = () => list.querySelectorAll('.action').filter((action) => !action.hidden);
  assert.equal(shown().length, 5);
  assert.equal(list.querySelector('.child .dismiss').hidden, true);
  assert.equal(document.getElementById('overview-summary').textContent, '3 working · 0 waiting for input');
  const track = list.querySelector('.track');
  assert.match(track.getAttribute('aria-label'), /Working.*min/);
  track.click();
  track.firstElementChild.click();
  assert.deepEqual(opened, []);
  const button = list.querySelector('.child button');
  assert.equal(button.textContent, 'Open parent');
  button.focus();
  button.click();
  shown()[2].click();
  assert.deepEqual(opened, ['p', 'other']);
  assert.equal(shown()[3].textContent, 'Tab failed to start');
  list.dispatchEvent({ type: 'pointerenter' });
  view.update([{ ...parent, children: [child, { ...child, key: 'new' }] }, other]);
  assert.equal(document.activeElement, button);
  assert.equal(list.querySelectorAll('.child').length, 1);
  list.dispatchEvent({ type: 'pointerleave' });
  assert.equal(list.querySelectorAll('.child').length, 2);
  view.update(rows);
  const disabled = list.querySelectorAll('button').at(-1);
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.textContent, 'No saved session');
  const setScope = createScopeControls(({ type, mode }) => {
    assert.equal(type, 'dashboard-scope');
    setScope({ mode, options: [], selectedId: '' });
    view.update(rows, true);
  });
  scope.children[1].click();
  assert.equal(list.querySelectorAll('.family').length, 2);
  scope.children[2].click();
  assert.equal(list.querySelectorAll('.family').length, 1);
});

test('a Claude subagent shows its type beside its name, and an end not confirmed as a dashed "?"', () => {
  const { view, list, show } = fixture();
  const now = Date.now();
  const heard = now - 20 * minute;
  const quiet = {
    key: 'quiet', depth: 1, name: 'Review the relay', type: 'general-purpose',
    display: { state: 'quiet', since: now - 30 * minute, progress: heard, subagent: true },
    timeline: { spans: [{ state: 'working', start: now - 30 * minute, end: heard }], completedAt: null, unknownFrom: heard },
  };
  const typed = { ...row('typed'), depth: 1, name: 'Explore' };
  view.watch(true);
  view.update([row('p', { provider: 'claude', children: [quiet, typed] })]);
  show();
  const [line, other] = list.querySelectorAll('.child');
  assert.equal(line.dataset.state, 'quiet');
  assert.equal(line.querySelector('.subject').textContent, 'Review the relay');
  const tag = line.querySelector('.subagent-type');
  assert.equal(tag.textContent, 'general-purpose');
  assert.equal(tag.hidden, false);
  assert.equal(other.querySelector('.subagent-type').hidden, true);
  assert.equal(line.querySelector('.activity').textContent, 'Not confirmed to end');
  assert.equal(line.querySelector('.elapsed').textContent, 'Last heard 20 min ago');
  assert.equal(line.querySelector('.progress').textContent, 'Whether they succeeded is unknown.');
  const rest = line.querySelector('.interval.unknown');
  const mark = line.querySelector('.unknown-mark');
  assert.equal(mark.textContent, '?');
  assert.equal(mark.style.left, rest.style.left);
  assert.ok(Math.abs(parseFloat(rest.style.left) + parseFloat(rest.style.width) - 100) < 1e-9);
  assert.match(line.querySelector('.track').title, /Last heard at .* · end not confirmed/);
  assert.match(line.querySelector('.action').getAttribute('aria-label'), /^Open parent · Review the relay · general-purpose · /);
});

test('only a Claude subagent not confirmed to end offers to dismiss its own row (#504)', () => {
  const { view, list, show, opened, dismissed } = fixture();
  const now = Date.now();
  const child = (seq, display) => ({ key: JSON.stringify(['tab', 'p', 'agent', seq]), depth: 1, name: 'Task ' + seq, type: 'Explore',
    display: { since: now - 5 * minute, subagent: true, ...display }, timeline: { spans: [], completedAt: null } });
  const quiet = child(1, { state: 'quiet', progress: now - 12 * minute });
  const done = child(2, { state: 'done', settled: true });
  const interrupted = child(3, { state: 'idle', outcome: 'interrupted', outcomeAt: now });
  const failed = child(4, { state: 'error', settled: true });
  const working = child(5, { state: 'working', progress: now });
  const parent = row('p', { provider: 'claude', state: 'idle', display: { state: 'idle', since: now },
    children: [quiet, done, interrupted, failed, working] });
  // A Codex child shown as quiet is a conversation of its own: no dismissal.
  const codex = row('c', { children: [{ ...row('cc'), depth: 1, name: 'Codex child', display: { state: 'quiet', since: now } }] });
  view.watch(true);
  view.update([parent, codex]);
  show();
  const offered = list.querySelectorAll('.child .dismiss').filter((button) => !button.hidden);
  assert.equal(offered.length, 1);
  const [button] = offered;
  assert.equal(button.closest('.child').dataset.state, 'quiet');
  assert.equal(button.textContent, 'Dismiss');
  assert.equal(button.title, 'Dismiss subagents not confirmed to end (stops nothing)');
  assert.equal(button.getAttribute('aria-label'), 'Dismiss · Task 1 · Explore');
  // Beside the parent's open action, in the same row of actions.
  assert.equal(button.parentNode, button.closest('.child').querySelector('.action').parentNode);
  button.click();
  assert.deepEqual(dismissed, [quiet.key]);
  assert.deepEqual(opened, []);
  // Heard from again, the row works and the action goes.
  view.update([{ ...parent, children: [{ ...quiet, display: { ...working.display } }, done] }, codex]);
  assert.equal(list.querySelectorAll('.child .dismiss').filter((b) => !b.hidden).length, 0);
});

function foldFixture() {
  const start = new Date(2026, 2, 8, 12).getTime();
  const time = { now: start };
  const view = fixture(class extends Date {
    constructor(...args) { super(...(args.length ? args : [time.now])); }
    static now() { return time.now; }
  }, { activityPeriod: '30m' });
  // Worked from `from` to `to` minutes before the start, then ended.
  const ended = (key, from, to, extra = {}) => ({
    key, depth: 1, name: key, display: { state: 'done', settled: true, since: start - to * minute, subagent: true },
    timeline: { spans: [{ state: 'working', start: start - from * minute, end: start - to * minute }], completedAt: start - to * minute }, ...extra,
  });
  const names = () => view.list.querySelectorAll('.child').map((line) => line.querySelector('.subject').textContent);
  const update = (children) => view.view.update([row('p', { provider: 'claude', lastPromptAt: start, children })]);
  view.view.watch(true);
  return { ...view, time, ended, names, update, fold: () => view.list.querySelector('.child-fold') };
}

test('subagents that ended before the period fold into a count, and a longer period brings them back in place', () => {
  const { list, periods, ended, names, update, fold } = foldFixture();
  update([ended('old', 64, 58), ended('recent', 25, 17), ended('older', 300, 290), ended('last', 10, 5)]);
  assert.deepEqual(names(), ['recent', 'last']);
  assert.equal(list.querySelectorAll('.family').length, 1);
  assert.equal(fold().textContent, '▸ Subagents with no activity in this period: 2');
  assert.equal(fold().getAttribute('aria-expanded'), 'false');
  assert.equal(fold().getAttribute('aria-label'), 'Subagents with no activity in this period: 2 · Resume chats');
  periods.children[1].click();
  assert.deepEqual(names(), ['old', 'recent', 'last']);
  assert.equal(fold().textContent, '▸ Subagents with no activity in this period: 1');
  periods.children[2].click();
  assert.deepEqual(names(), ['old', 'recent', 'older', 'last']);
  assert.equal(fold(), null);
  periods.children[0].click();
  assert.deepEqual(names(), ['recent', 'last']);
});

test('the count opens and closes the folded subagents below it and keeps the focus', () => {
  const { document, list, ended, names, update, fold } = foldFixture();
  const children = [ended('old', 64, 58), ended('recent', 25, 17)];
  update(children);
  fold().focus();
  fold().click();
  assert.deepEqual(names(), ['recent', 'old']);
  assert.equal(fold().getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, fold());
  const family = list.querySelector('.family');
  assert.ok(family.children.indexOf(fold()) < family.children.indexOf(list.querySelectorAll('.child')[1]));
  update(children);
  assert.deepEqual(names(), ['recent', 'old']);
  fold().click();
  assert.deepEqual(names(), ['recent']);
});

test('conversations and unfinished subagents stay on show with nothing in the period', () => {
  const { view, list, ended, names, update, fold } = foldFixture();
  const silent = (key, state) => ended(key, 64, 58, { display: { state, since: 0, subagent: true } });
  update([silent('works', 'working'), silent('waits', 'waiting'), silent('unknown', 'quiet'), silent('failed', 'error'), silent('stopped', 'idle')]);
  assert.deepEqual(names(), ['works', 'waits', 'unknown']);
  assert.equal(fold().textContent, '▸ Subagents with no activity in this period: 2');
  view.update([row('p', { state: 'idle', display: { state: 'idle' }, timeline: { spans: [] } })]);
  assert.equal(list.querySelectorAll('.timeline-line').length, 1);
  assert.equal(fold(), null);
});

test('a subagent stays while one of its own is on show', () => {
  const { ended, names, update } = foldFixture();
  update([
    ended('parent of shown', 64, 58), ended('old nested', 64, 58, { depth: 2 }), ended('middle', 64, 58, { depth: 2 }), ended('shown', 20, 10, { depth: 3 }),
    ended('parent of old', 64, 58), ended('old nested too', 64, 58, { depth: 2 }),
  ]);
  assert.deepEqual(names(), ['parent of shown', 'middle', 'shown']);
});

test('a folded nested subagent opens under its own parent, and a whole folded branch below the count', () => {
  const { list, ended, names, update, fold } = foldFixture();
  update([
    ended('A', 20, 10), ended('old of A', 64, 58, { depth: 2 }),
    ended('old', 64, 58), ended('old of old', 64, 58, { depth: 2 }), ended('B', 20, 10),
  ]);
  assert.deepEqual(names(), ['A', 'B']);
  fold().click();
  assert.deepEqual(names(), ['A', 'old of A', 'B', 'old', 'old of old']);
  const family = list.querySelector('.family');
  assert.equal(family.children.indexOf(fold()), 4);
});

test('a subagent folds as it leaves the period, but not under the pointer', () => {
  const { list, clock, time, ended, names, update, fold } = foldFixture();
  update([ended('first', 25, 20), ended('second', 25, 15)]);
  assert.deepEqual(names(), ['first', 'second']);
  list.dispatchEvent({ type: 'pointerenter' });
  time.now += 12 * minute;
  clock()();
  assert.deepEqual(names(), ['first', 'second']);
  assert.equal(list.querySelectorAll('.departed').length, 0);
  list.dispatchEvent({ type: 'pointerleave' });
  assert.deepEqual(names(), ['second']);
  time.now += 5 * minute;
  clock()();
  assert.deepEqual(names(), []);
  assert.equal(fold().textContent, '▸ Subagents with no activity in this period: 2');
});

test('a large list paints only observed lines and stops its clock and draws while hidden', () => {
  const { view, list, show, clock } = fixture();
  const rows = Array.from({ length: 300 }, (_, i) => row(String(i)));
  view.update(rows);
  assert.equal(list.children.length, 0);
  view.watch(true);
  show(8);
  clock()();
  assert.equal(list.querySelectorAll('.interval').length, 8);
  const first = list.querySelector('.interval');
  view.watch(false);
  assert.equal(clock(), undefined);
  view.update([]);
  show(40);
  assert.equal(list.querySelector('.interval'), first);
  assert.equal(list.querySelectorAll('.interval').length, 8);
  view.watch(true);
  assert.equal(list.children.length, 0);
});

test('Activity keeps finished conversations, reorders follow-ups and regroups at local midnight', () => {
  let now = new Date(2026, 2, 8, 23, 59).getTime();
  const { view, list, clock, show } = fixture(class extends Date {
    constructor() { super(now); }
    static now() { return now; }
  });
  const older = row('a', { title: 'Earlier', lastPromptAt: now - minute, timeline: null });
  const later = row('b', { title: 'Later', lastPromptAt: now });
  const legacy = row('old', { lastPromptAt: 0, children: [row('sub')] });
  const update = () => view.update([older, later, legacy]);
  const titles = () => list.querySelectorAll('.subject').map((node) => node.textContent);
  view.watch(true);
  update();
  show();
  assert.deepEqual(titles(), ['Later', 'Earlier']);
  assert.equal(list.querySelectorAll('.track')[1].title, 'No observed intervals');
  const unknown = list.querySelectorAll('.session-group').at(-1);
  assert.match(unknown.getAttribute('aria-label'), /Date unknown \(1\).*Working 1/);
  const button = list.querySelector('.action');
  button.focus();
  later.state = later.display.state = 'idle';
  update();
  assert.deepEqual(titles(), ['Later', 'Earlier']);
  older.lastPromptAt = now + 1;
  update();
  assert.deepEqual(titles(), ['Earlier', 'Later']);
  assert.equal(list.querySelectorAll('.action')[1], button);
  now += minute;
  clock()();
  assert.equal(list.querySelector('.session-group').textContent, '▾ Past 7 days (2)');
  assert.equal(list.querySelector('.prompt-date').textContent, 'Yesterday');
  unknown.click();
  assert.equal(list.querySelectorAll('.family').length, 3);
  assert.equal(list.querySelectorAll('.child').length, 1);
  unknown.click();
  assert.equal(list.querySelectorAll('.family').length, 2);
});

test('the period switch redraws the axis, follows the legend and is remembered', () => {
  const { view, document, list, periods, show, localStorage, resize } = fixture();
  const buttons = periods.children;
  const legend = document.getElementById('overview-legend');
  const ticks = document.getElementById('overview-ticks');
  ticks.clientWidth = 800;
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-pressed')), ['false', 'true', 'false', 'false']);
  assert.match(legend.textContent, /^Last 2 hours · /);
  const since = Date.now() - 6 * 60 * minute;
  view.watch(true);
  view.update([row('long', { since, display: { state: 'working', since }, timeline: { spans: [{ state: 'working', start: since, end: null }] } })]);
  show();
  const bar = (name) => parseFloat(list.querySelector('.interval').style[name]);
  // Six hours of work fill the two-hour axis.
  assert.equal(bar('width'), 100);
  const labels = () => ticks.children.filter((label) => !label.hidden).map((label) => label.textContent);
  assert.equal(labels().at(-1), 'Now');
  assert.equal(ticks.children.length, 5);
  assert.match(list.style.values['--grid'], /^linear-gradient\(var\(--border\), var\(--border\)\) [\d.]+% 0 \/ 1px 100% no-repeat, /);
  buttons[3].click();
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-pressed')), ['false', 'false', 'false', 'true']);
  assert.match(legend.textContent, /^Last 24 hours · /);
  assert.equal(localStorage.getItem('activityPeriod'), '"24h"');
  assert.ok(Math.abs(bar('left') - 75) < 0.1);
  assert.ok(Math.abs(bar('width') - 25) < 0.1);
  assert.equal(ticks.children.length, 7);
  // Resizing places the labels again; a hidden axis shows none of them.
  ticks.clientWidth = 0;
  resize();
  assert.deepEqual(labels(), ['Now']);
  // A stored choice is used on the next start; an unknown one falls back to two hours.
  const again = fixture(Date, { activityPeriod: '24h' }).periods.children;
  assert.equal(again[3].getAttribute('aria-pressed'), 'true');
  const unknown = fixture(Date, { activityPeriod: 'week' }).periods.children;
  assert.equal(unknown[1].getAttribute('aria-pressed'), 'true');
});
