const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');
const { t } = require('../src/i18n');
const usageModel = require('../src/harness-view/usage-model');
const timeModel = require('../src/harness-view/time-model');

const { summarize, hitRate, formatTokens, axis, shiftDay, shiftMonth } = usageModel;

// [day, repository, model, agent, flags, input, output, cache read, cache write]
const data = {
  today: '2026-12-20',
  repos: ['app', 'lib', 'docs', 'site', 'tools'],
  models: ['claude-opus', 'gpt-codex'],
  providers: ['claude', 'codex'],
  rows: [
    ['2026-12-20', 0, 0, 0, 3, 10, 20, 900, 70],
    ['2026-12-20', 1, 1, 1, 0, 40, 10, 50, 0],
    ['2026-12-01', 0, 0, 0, 1, 100, 0, 0, 0],
    ['2026-11-21', -1, 0, 0, 0, 0, 0, 1000, 0],
    ['2026-11-20', 2, 0, 0, 0, 7, 0, 0, 0],
    ['2026-01-15', 3, 1, 1, 0, 0, 5, 0, 0],
    ['2026-02-15', 4, 1, 1, 0, 0, 3, 0, 0],
  ],
};

test('cache hit rate is cache reads over all input, and token counts read short', () => {
  assert.equal(hitRate({ input: 10, cacheWrite: 30, cacheRead: 60 }), 0.6);
  assert.equal(hitRate({ input: 0, cacheWrite: 0, cacheRead: 0 }), null);
  assert.deepEqual([12, 1500, 16_734_000, 554_200_000, 2_254_000_000, 3e12].map(formatTokens), ['12', '1.5k', '16.7M', '554M', '2.25B', '3T']);
  assert.deepEqual(axis(0), { top: 0, ticks: [0] });
  assert.deepEqual(axis(47e6), { top: 60e6, ticks: [0, 20e6, 40e6, 60e6] });
  assert.deepEqual(axis(39e6), { top: 40e6, ticks: [0, 10e6, 20e6, 30e6, 40e6] });
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
});

test('tiles, columns and lists follow the period and the scope', () => {
  const daily = summarize(data);
  assert.deepEqual(daily.keys.slice(0, 1).concat(daily.keys.slice(-1)), ['2026-11-21', '2026-12-20']);
  assert.equal(daily.tiles.today.total, 1100);
  assert.equal(daily.tiles.today.cacheRead, 950);
  assert.equal(daily.tiles.month.total, 1200);
  assert.equal(daily.tiles.month.average, 60);
  assert.equal(daily.tiles.recent.total, 2200);
  assert.deepEqual(daily.tiles.recent.agents, { claude: 2100, codex: 100 });
  assert.equal(daily.tiles.hitRate, 1950 / (1950 + 70 + 150));
  // Real proportions, bottom to top: cache read, cache write, output, input.
  assert.deepEqual(daily.series.map((item) => item.id), ['cacheRead', 'cacheWrite', 'output', 'input']);
  assert.deepEqual(daily.columns.at(-1).values, [950, 70, 30, 50]);
  assert.equal(daily.columns.at(-1).hitRate, 950 / 1070);
  assert.equal(daily.columns[0].total, 1000);
  assert.equal(daily.top, 1500);
  assert.deepEqual(daily.models.map((item) => [item.name, item.total, item.share]), [['claude-opus', 2100, 2100 / 2200], ['gpt-codex', 100, 100 / 2200]]);
  assert.deepEqual(daily.repos.map((item) => item.name), ['app', null, 'lib']);
  assert.equal(daily.empty, false);

  const repo = summarize(data, { scope: 'repo' });
  assert.equal(repo.tiles.recent.total, 1100);
  assert.equal(summarize(data, { scope: 'worktree' }).tiles.recent.total, 1000);

  const monthly = summarize(data, { period: 'monthly' });
  assert.deepEqual([monthly.keys[0], monthly.keys.at(-1)], ['2026-01', '2026-12']);
  assert.equal(monthly.tiles.recent.total, 2215);
  assert.deepEqual(monthly.columns.map((column) => column.total), [5, 3, 0, 0, 0, 0, 0, 0, 0, 0, 1007, 1200]);

  const none = summarize({ ...data, rows: [] });
  assert.equal(none.empty, true);
  assert.equal(none.tiles.hitRate, null);
});

test('a breakdown by model or repository colors the largest four and folds the rest into Other', () => {
  const byModel = summarize(data, { breakdown: 'model' });
  assert.deepEqual(byModel.series.map((item) => [item.name, item.slot]), [['claude-opus', 0], ['gpt-codex', 1]]);
  assert.deepEqual(byModel.columns.at(-1).values, [1000, 100]);
  const byRepo = summarize(data, { breakdown: 'repo', period: 'monthly' });
  assert.deepEqual(byRepo.series.map((item) => [item.name, item.slot]), [['app', 0], [null, 1], ['lib', 2], ['docs', 3], ['other', 4]]);
  assert.deepEqual(byRepo.columns[0].values, [0, 0, 0, 0, 5]);
  assert.deepEqual(byRepo.columns[1].values, [0, 0, 0, 0, 3]);
});

function panel({ storage = new Map() } = {}) {
  const document = new Document();
  const add = (parent, tag, id, attrs = {}) => {
    const node = document.createElement(tag);
    if (id) node.setAttribute('id', id);
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'value') node.value = value;
      else node.setAttribute(name, value);
    }
    parent.append(node);
    return node;
  };
  const overview = add(document.body, 'div', 'overview');
  const scope = add(overview, 'div', 'overview-scope');
  for (const value of ['all', 'repo', 'worktree']) {
    const button = add(scope, 'button', null, { value, 'aria-pressed': String(value === 'all') });
    // overview.js marks the chosen scope.
    button.addEventListener('click', () => {
      for (const other of scope.children) other.setAttribute('aria-pressed', String(other === button));
    });
  }
  const column = add(overview, 'div', 'usage');
  const views = add(column, 'div', 'usage-views');
  for (const value of ['usage', 'time']) add(views, 'button', null, { value, 'aria-pressed': String(value === 'usage') });
  add(column, 'div', 'usage-status');
  const parts = { usage: add(column, 'div', null, { 'data-view': 'usage' }), time: add(column, 'div', null, { 'data-view': 'time' }) };
  for (const id of ['usage-body', 'usage-tiles', 'usage-legend', 'usage-chart', 'usage-chart-title', 'usage-models-title',
    'usage-repos-title', 'usage-models', 'usage-repos']) add(parts.usage, 'div', id);
  for (const id of ['time-body', 'time-tiles', 'time-legend', 'time-chart', 'time-chart-title', 'time-repos-title', 'time-repos']) add(parts.time, 'div', id);
  const period = add(overview, 'div', 'usage-period');
  for (const value of ['daily', 'monthly']) add(period, 'button', null, { value, 'aria-pressed': String(value === 'daily') });
  const breakdown = add(overview, 'div', 'usage-breakdown');
  for (const value of ['type', 'model', 'repo']) add(breakdown, 'button', null, { value, 'aria-pressed': String(value === 'type') });
  let requests = 0;
  let clock;
  const context = vm.createContext({
    document, t, pageLanguage: 'en', usageModel, timeModel, Intl, JSON, Object,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    setInterval: (fn) => { clock = fn; return 1; }, clearInterval: () => { clock = null; },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view/usage.js'), 'utf8'), context);
  const view = context.createUsagePanel(() => requests++);
  const $ = (id) => document.getElementById(id);
  return { view, document, $, scope, period, breakdown, views, parts, storage, requests: () => requests, clock: () => clock };
}

test('the Usage column draws tiles, a chart with keyboard access and lists, and asks again while in view', () => {
  const { view, document, $, scope, period, breakdown, requests, clock } = panel();
  view.watch(true);
  assert.equal(requests(), 1);
  clock()();
  assert.equal(requests(), 2);
  view.update({ ...data, reading: true });
  assert.equal($('usage-status').textContent, 'Reading agent logs…');
  view.update(data);
  assert.equal($('usage-status').textContent, '');
  assert.equal($('usage-body').hidden, false);
  const tiles = $('usage-tiles').children.map((tile) => tile.textContent);
  assert.deepEqual(tiles, [
    'Today1.1kExcluding cache reads 150', 'This month (12/1–12/20)1.2kDaily average 60',
    'Last 30 days2.2kClaude Code 95% · Codex 5%', 'Cache hit rate89.9%Share of input read from the cache',
  ]);
  assert.equal($('usage-chart-title').textContent, 'Tokens · Last 30 days');
  assert.deepEqual($('usage-legend').children.map((item) => item.textContent), ['Cache read', 'Cache write', 'Output', 'Input']);
  const columns = $('usage-chart').querySelectorAll('.col');
  assert.equal(columns.length, 30);
  const last = columns.at(-1);
  assert.equal(last.tabIndex, 0);
  assert.match(last.getAttribute('aria-label'), /Cache read 950, Cache write 70, Output 30, Input 50, Total 1\.1k, Cache hit rate 88\.8%/);
  last.focus();
  last.dispatchEvent({ type: 'focus' });
  assert.match($('usage-chart').querySelector('.tip').textContent, /Total1\.1k/);
  last.dispatchEvent({ type: 'keydown', key: 'Home', preventDefault() {} });
  assert.equal(columns[0].tabIndex, 0);
  assert.equal(document.activeElement, columns[0]);
  columns[0].dispatchEvent({ type: 'focus' });
  last.dispatchEvent({ type: 'keydown', key: 'x', preventDefault() {} });
  columns[3].dispatchEvent({ type: 'pointerenter' });
  assert.ok(columns[3].classList.contains('hover'));
  columns[3].dispatchEvent({ type: 'pointerleave' });
  assert.equal($('usage-chart').querySelector('.tip'), null);
  // A redraw keeps the keyboard on the column it was on.
  view.update(data);
  assert.equal(document.activeElement, $('usage-chart').querySelectorAll('.col')[0]);
  const repos = $('usage-repos').querySelectorAll('.name').map((item) => item.textContent);
  assert.deepEqual(repos, ['app', 'Unknown folder', 'lib']);
  assert.match($('usage-models').textContent, /claude-opus2\.1k 95%/);

  scope.children[2].click();
  assert.equal($('usage-tiles').children[2].textContent, 'Last 30 days1kClaude Code 100% · Codex 0%');
  scope.children[0].click();
  breakdown.children[2].click();
  assert.deepEqual($('usage-legend').children.map((item) => item.textContent), ['app', 'Unknown folder', 'lib']);
  period.children[1].click();
  assert.equal($('usage-chart-title').textContent, 'Tokens · Last 12 months');
  assert.equal($('usage-chart').querySelectorAll('.col').length, 12);
  assert.equal($('usage-repos-title').textContent, 'By repository · Last 12 months');
  assert.deepEqual($('usage-legend').children.map((item) => item.textContent), ['app', 'Unknown folder', 'lib', 'docs', 'Other']);

  view.update({ ...data, models: [''], rows: [] });
  assert.equal($('usage-status').textContent, 'No token usage in this scope yet.');
  assert.match($('usage-models').textContent, /No token usage/);
  view.update({ ...data, models: [''], rows: [['2026-12-20', 0, 0, 0, 0, 1, 1, 1, 1]] });
  assert.equal($('usage-models').querySelector('.name').textContent, 'Unknown model');
  view.update({ error: 'broken' });
  assert.equal($('usage-status').textContent, 'Could not read token usage. broken');
  assert.equal($('usage-body').hidden, true);
  view.watch(false);
  assert.equal(clock(), null);
  view.watch(false);
});

test('the Time view shares the period and the scope, and the chosen view is remembered', () => {
  const hour = 60 * 60 * 1000;
  const time = {
    repos: ['app'],
    rows: [['2026-12-20', 0, 3, 2 * hour, 6 * 60 * 1000, 0.5 * hour, 2, 1, [120, 600], [1800]], ['2026-12-19', -1, 0, hour, 0, 0, 0, 0, [], []]],
  };
  const storage = new Map();
  const { view, $, views, parts, scope, period } = panel({ storage });
  view.watch(true);
  view.update({ ...data, time });
  assert.equal(parts.time.hidden, true);
  views.children[1].click();
  assert.equal(storage.get('usageView'), '"time"');
  assert.equal(parts.usage.hidden, true);
  assert.equal(parts.time.hidden, false);
  assert.deepEqual($('time-tiles').children.map((tile) => tile.textContent), [
    'Work · Last 30 days3.0h0.1 h a day on average', 'Time waiting for you0.6h20% of work time',
    'Reply to approvals and questions6.0minMedian · 0.1 a day', 'Until the next prompt30minMedian · after a finished turn',
  ]);
  assert.deepEqual($('time-legend').children.map((item) => item.textContent), ['Work', 'Waiting for approval or answer', 'Waiting for the next prompt']);
  const last = $('time-chart').querySelectorAll('.col').at(-1);
  assert.match(last.getAttribute('aria-label'),
    /December 20, Work 2\.0 h, Waiting for approval or answer 6 min, Waiting for the next prompt 30 min, Total 2\.6 h, Waiting share 30%$/);
  last.dispatchEvent({ type: 'focus' });
  assert.match($('time-chart').querySelector('.tip').textContent, /Total2\.6 h/);
  assert.deepEqual($('time-repos').querySelectorAll('.name').map((item) => item.textContent), ['app']);
  assert.match($('time-repos').textContent, /36 min30%/);

  period.children[1].click();
  assert.equal($('time-chart-title').textContent, 'Time · Last 12 months');
  assert.equal($('time-chart').querySelectorAll('.col').length, 12);
  scope.children[1].click();
  assert.equal($('time-tiles').children[0].textContent, 'Work · Last 12 months2.0h0.0 h a day on average');

  view.update({ ...data, time: { repos: [], rows: [] } });
  assert.equal($('usage-status').textContent, 'No observed time in this scope yet.');
  assert.match($('time-repos').textContent, /No waiting time/);
  assert.equal($('time-tiles').children[2].textContent, 'Reply to approvals and questions—Median · 0.0 a day');
  view.update({ error: 'broken' });
  assert.equal($('time-body').hidden, true);

  // The next page opens on the view chosen last.
  const again = panel({ storage });
  again.view.watch(true);
  again.view.update({ ...data, time });
  assert.equal(again.parts.time.hidden, false);
  assert.equal(again.views.children[1].getAttribute('aria-pressed'), 'true');
});
