const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');
const { t } = require('../src/i18n');
const { activityText } = require('../src/sidebar/time');
const activityAxis = require('../src/harness-view/timeline');
const { WINDOW_MS } = require('../src/conversations/activity-history');

const minute = 60000;
const span = (state, start, end) => ({ state, start: start * minute, end: end === null ? null : end * minute });

test('Activity shares a 30 minute axis, preserves real starts and leaves gaps blank', () => {
  assert.equal(activityAxis.duration, WINDOW_MS);
  assert.deepEqual(activityAxis.ticks(WINDOW_MS), [0, 5, 10, 15, 20, 25, 30].map((n) => n * minute));
  const layout = activityAxis.layout({ spans: [
    span('working', 5, 12), span('waiting', 12, 16), span('working', 16, 22), span('working', 27, null),
  ] }, WINDOW_MS);
  assert.deepEqual(layout.bars.map((b) => [b.state, Math.round(b.left * 0.3), Math.round(b.width * 0.3), b.open]), [
    ['working', 5, 7, false], ['waiting', 12, 4, false], ['working', 16, 6, false], ['working', 27, 3, true],
  ]);
  assert.equal(layout.check, null);
  assert.deepEqual(activityAxis.layout(null, 0), { bars: [], check: null });
  const clipped = activityAxis.layout({ spans: [
    span('working', -12, -5), span('working', -5, 15), { state: 'waiting', start: WINDOW_MS - 1, end: null },
  ], completedAt: 15 * minute }, WINDOW_MS);
  assert.equal(clipped.check, 50);
  assert.equal(clipped.bars.length, 2);
  assert.equal(clipped.bars[0].left, 0);
  assert.equal(clipped.bars[0].start, -5 * minute);
  assert.ok(clipped.bars[1].width > 0);
  assert.equal(activityAxis.layout({ completedAt: -1 }, WINDOW_MS).check, null);
});

function fixture(DateClass = Date) {
  const document = new Document();
  const add = (id) => {
    const node = document.createElement('div');
    node.setAttribute('id', 'overview' + (id ? '-' + id : ''));
    document.body.append(node);
    return node;
  };
  for (const id of ['', 'summary', 'error', 'empty', 'ticks', 'axis']) add(id);
  const list = add('list');
  const scope = add('scope');
  for (const value of ['all', 'repo', 'worktree']) {
    const button = document.createElement('button');
    button.value = value;
    scope.append(button);
  }
  const opened = [];
  let clock, observer;
  const running = new Set();
  const context = vm.createContext({
    document, Date: DateClass, createSessionDates: require('../src/sidebar/session-dates').createSessionDates, pageLanguage: 'en',
    activityAxis, activityText, t, createIcons: () => ({ agentIcon: () => document.createElement('i') }),
    setInterval: (tick) => { clock = tick; return 42; }, clearInterval: () => { clock = undefined; },
    requestAnimationFrame: (fn) => fn(),
    IntersectionObserver: class {
      constructor(cb) { observer = cb; }
      observe(node) { running.add(node); }
      unobserve(node) { running.delete(node); }
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view/overview.js'), 'utf8'), context);
  const view = context.createSessionList((key) => opened.push(key));
  const show = (count = running.size) => observer([...running].slice(0, count).map((target) => ({ target, isIntersecting: true })));
  return { document, list, scope, opened, view, show, clock: () => clock };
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
  const { view, document, list, show, opened, scope } = fixture();
  const child = { ...row('child'), depth: 1, name: 'Review tests' };
  const parent = row('p', { sameRepo: true, current: true, children: [child] });
  const other = row('other', { sameRepo: true, host: 'Ubuntu' });
  const inactiveRow = row('closed', { state: 'idle', branch: '', saved: false });
  const rows = [parent, other, row('third', { available: false }), inactiveRow];
  view.watch(true);
  view.update(rows);
  show();
  assert.equal(list.querySelectorAll('.family').length, 4);
  assert.equal(list.querySelectorAll('.action').length, 5);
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
  list.querySelectorAll('.action')[2].click();
  assert.deepEqual(opened, ['p', 'other']);
  assert.equal(list.querySelectorAll('.action')[3].textContent, 'Tab failed to start');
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
  scope.children[1].click();
  assert.equal(list.querySelectorAll('.family').length, 2);
  scope.children[2].click();
  assert.equal(list.querySelectorAll('.family').length, 1);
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
