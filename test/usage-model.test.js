const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { inZone } = require('./support');
const { Document } = require('./support/sidebar-dom');
const { t } = require('../src/i18n');
const usageModel = require('../src/harness-view/usage-model');
const timeModel = require('../src/harness-view/time-model');
const pullModel = require('../src/harness-view/pull-model');
const { createIcons } = require('../src/sidebar/icons');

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
  // Time counts parts of an hour, so a small maximum keeps steps below 1.
  assert.deepEqual(axis(0.3), { top: 0.30000000000000004, ticks: [0, 0.1, 0.2, 0.30000000000000004] });
  assert.deepEqual(axis(1), { top: 1, ticks: [0, 0.25, 0.5, 0.75, 1] });
  assert.deepEqual(axis(2), { top: 2, ticks: [0, 0.5, 1, 1.5, 2] });
  assert.deepEqual(axis(9), { top: 10, ticks: [0, 2.5, 5, 7.5, 10] });
  assert.deepEqual(axis(10), { top: 10, ticks: [0, 2.5, 5, 7.5, 10] });
  assert.deepEqual(axis(10.1), { top: 15, ticks: [0, 5, 10, 15] });
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
});

test('Usage, Time and PRs share inclusive periods and scope flags', () => {
  const periods = [
    // Period, day before, first day, today, day after.
    ['daily', '2024-02-28', '2024-02-29', '2024-03-29', '2024-03-30'],
    ['daily', '2024-12-02', '2024-12-03', '2025-01-01', '2025-01-02'],
    ['monthly', '2023-02-28', '2023-03-01', '2024-02-29', '2024-03-01'],
    ['monthly', '2023-12-31', '2024-01-01', '2024-12-31', '2025-01-01'],
  ];
  const scopes = { all: [0, 1, 2, 3], repo: [1, 3], worktree: [2, 3] };
  for (const [period, before, first, today, after] of periods) {
    const days = [[before, 42], [first, 1], [today, 2], [after, 4]];
    const monthly = period === 'monthly';
    for (const [scope, included] of Object.entries(scopes)) {
      for (const flags of [0, 1, 2, 3]) {
        const options = { scope, period };
        const label = `${today} ${period} ${scope} flags=${flags}`;
        const usage = usageModel.summarize({
          ...data, today, rows: days.map(([day, n]) => [day, 0, 0, 0, flags, n, 0, 0, 0]),
        }, options);
        const time = timeModel.summarize({
          repos: data.repos, rows: days.map(([day, n]) => [day, 0, flags, n, 0, 0, 0, 0, [], []]),
        }, today, options);
        const prs = pullModel.summarize({
          repos: data.repos, status: [], list: [{ repo: 0, number: 1, merged: first }],
          rows: days.map(([day, n]) => [day, 0, flags, day <= first ? 0 : -1, n, 0]),
        }, today, options);
        assert.equal(usage.keys.length, monthly ? 12 : 30, label);
        assert.equal(usage.keys[0], monthly ? first.slice(0, 7) : first, label);
        assert.equal(usage.keys.at(-1), monthly ? today.slice(0, 7) : today, label);
        assert.deepEqual(time.keys, usage.keys, label);
        assert.deepEqual(prs.keys, monthly ? usage.keys : [first], label);
        assert.equal(prs.columns.length, monthly ? 12 : 0, label);
        const visible = included.includes(flags);
        assert.equal(usage.tiles.recent.total, visible ? 3 : 0, label);
        assert.equal(time.tiles.work, visible ? 3 : 0, label);
        // The PR merged on the first day includes earlier work. Only one token falls in the period.
        assert.deepEqual(prs.merged.map(pull => pull.tokens), visible ? [43] : [], label);
        assert.equal(prs.tiles.inside, visible ? 1 : 0, label);
        assert.equal(prs.tiles.outside, visible ? 2 : 0, label);
      }
    }
  }
});

test('every column of a period is there in order, with zeros where nothing was recorded', () => {
  const today = '2025-01-01';
  // Out of order, with a gap on December 31 and work just before each period.
  const days = [['2025-01-01', 1], ['2024-12-30', 2], ['2025-01-01', 4], ['2024-12-03', 8], ['2024-12-02', 16], ['2024-02-01', 32], ['2024-01-31', 64]];
  const usage = { ...data, today, rows: days.map(([day, n], i) => [day, i % 2, 0, 0, 0, n, 0, 0, 0]) };
  const time = { repos: data.repos, rows: days.map(([day, n]) => [day, 0, 0, n, 0, n, 0, 0, [], []]) };
  const filled = (columns, value) => columns.filter((column) => column.total > 0).map((column) => [column.key, value(column)]);
  for (const breakdown of /** @type {const} */ (['type', 'model', 'repo'])) {
    const daily = summarize(usage, { breakdown });
    assert.deepEqual(daily.columns.map((column) => column.key), daily.keys);
    assert.deepEqual(filled(daily.columns, (column) => column.input), [['2024-12-03', 8], ['2024-12-30', 2], ['2025-01-01', 5]]);
    const gap = daily.columns.at(-2);
    assert.deepEqual([gap.key, gap.total, gap.hitRate, gap.values], ['2024-12-31', 0, null, daily.series.map(() => 0)]);
    assert.deepEqual(filled(summarize(usage, { breakdown, period: 'monthly' }).columns, (column) => column.input), [['2024-02', 32], ['2024-12', 26], ['2025-01', 5]]);
  }
  // lib has 10 tokens in the period and app 5, so lib comes first.
  assert.deepEqual(summarize(usage, { breakdown: 'repo' }).columns.at(-3).values, [2, 0]);
  const daily = timeModel.summarize(time, today);
  assert.deepEqual(filled(daily.columns, (column) => column.work), [['2024-12-03', 8], ['2024-12-30', 2], ['2025-01-01', 5]]);
  assert.deepEqual(daily.columns.at(-2), { key: '2024-12-31', work: 0, approval: 0, prompt: 0, total: 0, values: [0, 0, 0] });
  const monthly = timeModel.summarize(time, today, { period: 'monthly' });
  assert.deepEqual(filled(monthly.columns, (column) => column.prompt), [['2024-02', 32], ['2024-12', 26], ['2025-01', 5]]);
});

test('a month of PRs shows the median of all their tokens, by the month they merged in', () => {
  const today = '2025-01-01';
  const list = ['2024-12-31', '2024-12-01', '2025-01-01', '2024-12-15', '2024-01-31'].map((merged, i) => ({ key: `app#${i}`, repo: 0, number: i, title: '', merged }));
  // PR 0 has work before the period, and PR 1 after its merge month.
  const rows = [['2023-11-01', 0, 0, 0, 10, 0], ['2024-12-30', 0, 0, 0, 1, 0], ['2025-01-01', 0, 0, 1, 5, 0], ['2025-01-01', 0, 0, 2, 7, 0], ['2024-12-10', 0, 0, 3, 100, 0], ['2024-01-30', 0, 0, 4, 9, 0]];
  const { columns } = pullModel.summarize({ repos: ['app'], list, rows, status: [] }, today, { period: 'monthly' });
  assert.equal(columns.length, 12);
  assert.deepEqual(columns.at(-3), { key: '2024-11', total: 0, count: 0, values: [0] });
  assert.deepEqual(columns.slice(-2), [{ key: '2024-12', total: 11, count: 3, values: [11] }, { key: '2025-01', total: 7, count: 1, values: [7] }]);
});

// Local midnight is on the day before in UTC in Tokyo, and the clock changes in New York.
for (const zone of ['Asia/Tokyo', 'America/New_York']) {
  test(`the columns are calendar days and months in ${zone}`, (t) => {
    inZone(t, zone);
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, zone);
    assert.deepEqual([shiftDay('2027-01-01', -1), shiftDay('2028-02-28', 1), shiftDay('2026-03-07', 2), shiftDay('2026-11-02', -2)], ['2026-12-31', '2028-02-29', '2026-03-09', '2026-10-31']);
    assert.deepEqual([shiftMonth('2027-01', -1), shiftMonth('2026-12', 1), shiftMonth('2026-11', -8)], ['2026-12', '2027-01', '2026-03']);
    const { keys } = summarize({ ...data, today: '2027-01-01' });
    assert.deepEqual([keys.length, keys[0], keys.at(-2), keys.at(-1)], [30, '2026-12-03', '2026-12-31', '2027-01-01']);
    const months = summarize({ ...data, today: '2027-01-01' }, { period: 'monthly' }).keys;
    assert.deepEqual([months.length, months[0], months.at(-1)], [12, '2026-02', '2027-01']);
  });
}

test('more columns do not read the rows more often', () => {
  const day = '2026-12-20';
  const dayReads = (row, summary) => {
    let count = 0;
    summary([new Proxy(row, { get: (target, key) => { if (key === '0') count++; return target[key]; } })]);
    return count;
  };
  const usage = (period) => dayReads([day, 0, 0, 0, 0, 1, 1, 1, 1], (rows) => summarize({ ...data, rows }, { period }));
  const time = (period) => dayReads([day, 0, 0, 1, 1, 1, 0, 0, [], []], (rows) => timeModel.summarize({ repos: ['app'], rows }, day, { period }));
  // 30 columns and 12.
  assert.equal(usage('daily'), usage('monthly'));
  assert.equal(time('daily'), time('monthly'));
});

test('grouping PRs by repository does not copy the earlier ones for each new one', (t) => {
  const day = '2026-12-20';
  const { [Symbol.iterator]: iterate, concat } = Array.prototype;
  t.after(() => Object.assign(Array.prototype, { [Symbol.iterator]: iterate, concat }));
  let read = 0;
  Object.assign(Array.prototype, {
    [Symbol.iterator]() {
      read += this.length;
      return iterate.call(this);
    },
    concat(...items) {
      read += this.length;
      return concat.apply(this, items);
    },
  });
  const reads = (count) => {
    const list = Array.from({ length: count }, (_, i) => ({ key: `app#${i}`, repo: 0, number: i, title: '', merged: day }));
    const rows = list.map((_, i) => [day, 0, 0, i, i + 1, 0]);
    read = 0;
    const { repos } = pullModel.summarize({ repos: ['app'], list, rows, status: [] }, day);
    const total = read;
    assert.deepEqual(repos.map((repo) => [repo.name, repo.count, repo.median]), [['app', count, (count + 1) / 2]]);
    return total;
  };
  // Grouping once reads about twice as much for twice the PRs. Copying the list for each PR reads
  // nearly four times as much.
  const ratio = reads(400) / reads(200);
  assert.ok(ratio < 2.5, `twice the PRs took ${ratio} times the reads`);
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
  assert.deepEqual(byModel.series.map((item) => [item.name, item.color, item.provider]), [['claude-opus', 'claude-0', 'claude'], ['gpt-codex', 'codex-0', 'codex']]);
  assert.deepEqual(byModel.models.map((item) => item.provider), ['claude', 'codex']);
  assert.deepEqual(byModel.columns.at(-1).values, [1000, 100]);
  // Repositories take the chart's repository colors by rank, and Other its neutral slot.
  const byRepo = summarize(data, { breakdown: 'repo', period: 'monthly' });
  assert.deepEqual(byRepo.series.map((item) => [item.name, item.color, item.slot]),
    [['app', 'repo-0', 0], [null, 'repo-1', 1], ['lib', 'repo-2', 2], ['docs', 'repo-3', 3], ['other', undefined, 4]]);
  assert.deepEqual(byRepo.columns[0].values, [0, 0, 0, 0, 5]);
  assert.deepEqual(byRepo.columns[1].values, [0, 0, 0, 0, 3]);
});

test('models take two shades of their provider at most, grouped by provider', () => {
  const day = '2026-12-20';
  const spent = (model, agent, tokens) => [day, 0, model, agent, 0, tokens, 0, 0, 0];
  const byModel = summarize({
    today: day,
    repos: ['app'],
    models: ['gpt-a', 'gpt-b', 'gpt-c', 'opus', 'sonnet', 'haiku', 'local'],
    providers: ['claude', 'codex'],
    // gpt-c is mostly Codex's, so one Claude row does not make it Claude's. "local" has an agent
    // without colors.
    rows: [spent(0, 1, 900), spent(1, 1, 800), spent(2, 1, 700), spent(2, 0, 5), spent(6, 2, 650),
      spent(3, 0, 600), spent(4, 0, 500), spent(5, 0, 400)],
  }, { breakdown: 'model' });
  assert.deepEqual(byModel.series.map((item) => [item.name, item.color]),
    [['opus', 'claude-0'], ['sonnet', 'claude-1'], ['gpt-a', 'codex-0'], ['gpt-b', 'codex-1'], ['other', undefined]]);
  // gpt-c, haiku and local share Other.
  assert.deepEqual(byModel.columns.at(-1).values, [600, 500, 900, 800, 705 + 650 + 400]);
  assert.deepEqual(byModel.models.map((item) => item.provider), ['codex', 'codex', 'codex', null, 'claude', 'claude', 'claude']);
});

function panel({ storage = new Map(), names = {} } = {}) {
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
  for (const value of ['usage', 'time', 'pulls']) add(views, 'button', null, { value, 'aria-pressed': String(value === 'usage') });
  add(column, 'div', 'usage-status');
  add(add(column, 'section', 'usage-consent'), 'button', 'usage-settings');
  const parts = { usage: add(column, 'div', null, { 'data-view': 'usage' }), time: add(column, 'div', null, { 'data-view': 'time' }),
    pulls: add(column, 'div', null, { 'data-view': 'pulls' }) };
  for (const id of ['usage-body', 'usage-tiles', 'usage-legend', 'usage-chart', 'usage-chart-title', 'usage-models-title',
    'usage-repos-title', 'usage-models', 'usage-repos']) add(parts.usage, 'div', id);
  for (const id of ['time-body', 'time-tiles', 'time-legend', 'time-chart', 'time-chart-title', 'time-repos-title', 'time-repos']) add(parts.time, 'div', id);
  for (const id of ['pull-status', 'pull-status-text', 'pull-refresh', 'pull-body', 'pull-tiles', 'pull-chart-card', 'pull-chart-title', 'pull-legend',
    'pull-chart', 'pull-list-title', 'pull-list', 'pull-more', 'pull-repos-title', 'pull-repos']) add(parts.pulls, id.endsWith('refresh') || id.endsWith('more') ? 'button' : 'div', id);
  const period = add(overview, 'div', 'usage-period');
  for (const value of ['daily', 'monthly']) add(period, 'button', null, { value, 'aria-pressed': String(value === 'daily') });
  const breakdown = add(overview, 'div', 'usage-breakdown');
  for (const value of ['type', 'model', 'repo']) add(breakdown, 'button', null, { value, 'aria-pressed': String(value === 'type') });
  let requests = 0;
  let clock;
  const sent = [];
  const context = vm.createContext({
    document, t, pageLanguage: 'en', AGENT_NAMES: names, createIcons, Intl, JSON, Object, Math,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    setInterval: (fn) => { clock = fn; return 1; }, clearInterval: () => { clock = null; },
  });
  for (const file of ['../local-date.js', 'usage-model.js', 'time-model.js', 'pull-model.js', 'usage.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view', file), 'utf8'), context, { filename: file });
  }
  const view = context.createUsagePanel(() => requests++, (message) => sent.push({ ...message }));
  const $ = (id) => document.getElementById(id);
  return { view, document, $, scope, period, breakdown, views, parts, storage, sent, requests: () => requests, clock: () => clock };
}

test('Usage and PRs link to Settings while log collection is off and Time remains available', () => {
  const { view, $, views, parts, sent, period } = panel();
  view.update(data);
  view.update({ usageFromLogs: false, today: data.today, time: { repos: [], rows: [] } });
  assert.equal($('usage-consent').hidden, false);
  assert.equal(parts.usage.hidden, true);
  assert.equal(period.hidden, true);
  $('usage-settings').click();
  assert.deepEqual(sent, [{ type: 'usage-settings' }]);
  views.children[1].click();
  assert.equal($('usage-consent').hidden, true);
  assert.equal($('time-body').hidden, false);
  views.children[2].click();
  assert.equal($('usage-consent').hidden, false);
  assert.equal(parts.pulls.hidden, true);
  view.update(data);
  assert.equal($('usage-consent').hidden, true);
  assert.equal(period.hidden, false);
});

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
  view.update(data);
  assert.equal($('usage-tiles').children[2].textContent, 'Last 30 days1kClaude Code 100% · Codex 0%');
  scope.children[0].click();
  view.update(data);
  // Models: grouped by provider behind its mark, in the provider's shade; the list has the marks too.
  breakdown.children[1].click();
  const groups = $('usage-legend').children;
  assert.equal($('usage-legend').classList.contains('grouped'), true);
  assert.deepEqual(groups.map((group) => [group.querySelector('.agent-icon').classList.contains('codex'), group.textContent]),
    [[false, 'claude-opus'], [true, 'gpt-codex']]);
  assert.deepEqual(groups.map((group) => group.querySelector('i').className), ['tone-claude-0', 'tone-codex-0']);
  assert.equal($('usage-models').querySelectorAll('.agent-icon').length, 2);
  // The columns' parts take the same colors as the legend.
  assert.deepEqual($('usage-chart').querySelectorAll('.col').at(-1).children.map((part) => part.className), ['tone-claude-0', 'tone-codex-0']);
  breakdown.children[2].click();
  assert.equal($('usage-legend').classList.contains('grouped'), false);
  assert.deepEqual($('usage-legend').children.map((item) => item.textContent), ['app', 'Unknown folder', 'lib']);
  assert.deepEqual($('usage-legend').children.map((item) => item.querySelector('i').className), ['tone-repo-0', 'tone-repo-1', 'tone-repo-2']);
  assert.equal($('usage-repos').querySelectorAll('.agent-icon').length, 0);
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

test('each view says that its saved record could not be read, and Time keeps what was observed', () => {
  const { view, $, views } = panel();
  const pulls = { repos: [], rows: [] };
  view.update({ ...data, rows: [], pulls, usageError: 'EBUSY', time: { repos: [], rows: [] }, timeError: 'EACCES' });
  const shown = ['usage', 'time', 'pull'].map((name, i) => {
    views.children[i].click();
    return [$('usage-status').textContent, $(`${name}-body`).hidden];
  });
  assert.deepEqual(shown, [['Could not read token usage. EBUSY', true], ['Could not read the saved times. EACCES', false], ['Could not read token usage. EBUSY', true]]);
});

test('another agent the data names has its share under its own name, apart from Claude Code\'s and Codex\'s', () => {
  const { view, $ } = panel({ names: { sample: { label: 'Sample Agent' } } });
  view.watch(true);
  view.update({ ...data, providers: [...data.providers, 'sample'], models: [...data.models, 'sample-model'],
    rows: [...data.rows, ['2026-12-20', 0, 2, 2, 0, 2200, 0, 0, 0]] });
  assert.equal($('usage-tiles').children[2].textContent, 'Last 30 days4.4kClaude Code 48% · Codex 2% · Sample Agent 50%');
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
  view.update({ ...data, time });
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

// [day, repository, flags, pull request, tokens, fix rounds], as pullRows sends them. #3 was worked
// on before fix rounds were counted, and GitHub has not said how often #5 failed CI.
const checkedAt = new Date(2026, 11, 20, 9, 5).getTime();
const pulls = {
  repos: ['app', 'lib'],
  list: [
    { key: 'app#12', repo: 0, number: 12, title: 'Add the PR view', merged: '2026-12-18', counted: true, ci: 2, pushes: 5 },
    { key: 'lib#3', repo: 1, number: 3, title: 'Fix the parser', merged: '2026-12-10', counted: false, ci: 0, pushes: null },
    { key: 'app#5', repo: 0, number: 5, title: 'Older work', merged: '2026-06-01', counted: true, ci: null, pushes: 1 },
  ],
  rows: [
    ['2026-11-01', 0, 3, 0, 1_000_000, 1],
    ['2026-12-17', 0, 3, 0, 3_000_000, 3],
    ['2026-12-09', 1, 0, 1, 2_000_000, 2],
    ['2026-12-19', 0, 3, -1, 1_000_000, 0],
    ['2026-05-30', 0, 1, 2, 500_000, 0],
  ],
  status: [{ repo: 0, status: 'ok', checkedAt }, { repo: 1, status: 'signed-out', checkedAt }],
  asking: false,
  roundsFrom: '2026-10-01',
};

test('the PR view counts merged PRs of the period with all their tokens, and the tokens in none', () => {
  const daily = pullModel.summarize(pulls, '2026-12-20');
  assert.deepEqual(daily.merged.map((pull) => [pull.number, pull.tokens, pull.name]), [[12, 4_000_000, 'app'], [3, 2_000_000, 'lib']]);
  assert.deepEqual(daily.tiles, {
    count: 2, median: 3_000_000, max: 4_000_000, outside: 1_000_000, outsideShare: 1 / 6, inside: 5_000_000, insideShare: 5 / 6,
    rounds: 4, roundsKnown: 1, ci: 2, pushes: 5,
  });
  // Rework not known stays null, never 0.
  assert.deepEqual(daily.merged.map((pull) => [pull.number, pull.rounds, pull.ci, pull.pushes]), [[12, 4, 2, 5], [3, null, 0, null]]);
  assert.deepEqual(daily.repos.map((item) => item.rounds), [4, null]);
  assert.deepEqual(daily.repos.map((item) => [item.name, item.median, item.count]), [['app', 4_000_000, 1], ['lib', 2_000_000, 1]]);
  assert.deepEqual(daily.columns, []);
  assert.deepEqual(daily.status.map((item) => [item.name, item.status]), [['app', 'ok'], ['lib', 'signed-out']]);

  const monthly = pullModel.summarize(pulls, '2026-12-20', { period: 'monthly' });
  assert.equal(monthly.tiles.count, 3);
  assert.equal(monthly.tiles.outside, 1_000_000);
  assert.deepEqual(monthly.columns.map((column) => column.total), [0, 0, 0, 0, 0, 500_000, 0, 0, 0, 0, 0, 3_000_000]);
  assert.deepEqual(monthly.columns.at(-1).count, 2);

  // The repository scope: its rows only, and its pull requests' tokens from those rows.
  const repo = pullModel.summarize(pulls, '2026-12-20', { scope: 'repo', period: 'monthly' });
  assert.deepEqual(repo.merged.map((pull) => [pull.number, pull.tokens]), [[12, 4_000_000], [5, 500_000]]);
  assert.deepEqual(repo.status.map((item) => item.name), ['app']);
  const worktree = pullModel.summarize(pulls, '2026-12-20', { scope: 'worktree' });
  assert.deepEqual(worktree.merged.map((pull) => pull.number), [12]);

  // A repository with tokens but no merged PR comes last, without a median.
  const none = pullModel.summarize({ ...pulls, rows: [...pulls.rows, ['2026-12-20', 1, 0, -1, 10]], list: pulls.list.slice(0, 1) }, '2026-12-20');
  assert.deepEqual(none.repos.map((item) => [item.name, item.median, item.count]), [['app', 4_000_000, 1], ['lib', null, 0]]);
  const empty = pullModel.summarize({ ...pulls, rows: [], list: [] }, '2026-12-20');
  assert.equal(empty.empty, true);
  assert.deepEqual([empty.tiles.median, empty.tiles.max, empty.tiles.outsideShare], [null, null, null]);
  assert.deepEqual([empty.tiles.rounds, empty.tiles.ci, empty.tiles.pushes], [null, null, null]);
  // The worktree scope sums its own rows' fix rounds; the monthly period has PR 5's 0.
  assert.equal(pullModel.summarize(pulls, '2026-12-20', { scope: 'worktree' }).merged[0].rounds, 4);
  assert.equal(monthly.merged.find((pull) => pull.number === 5).rounds, 0);
});

// A ranked list as its grid shows it: each line's texts, and the widths of the bars.
/** @param {any} list */
function ranking(list) {
  const cells = [...list.children];
  const width = cells.filter((cell) => cell.classList.contains('head')).length;
  const lines = [];
  for (let at = 0; at < cells.length; at += width) lines.push(cells.slice(at, at + width));
  return {
    lines: lines.map((line) => line.map((cell) => cell.textContent)),
    bars: lines.slice(1).map((line) => line[1].querySelector('.meter-fill').style.width),
    muted: lines.slice(1).map((line) => line.map((cell) => cell.classList.contains('muted'))),
    wide: list.classList.contains('wide'),
  };
}

test('each ranking keeps its cells under their headings, with bars to the scale of the first', () => {
  const { view, $, views } = panel();
  view.watch(true);
  const hour = 60 * 60 * 1000;
  const time = { repos: ['app', 'lib'], rows: [
    ['2026-12-20', 0, 0, 2 * hour, hour, 0, 1, 0, [3600], []], ['2026-12-20', -1, 0, 0, 0, hour / 4, 0, 1, [], [900]],
  ] };
  const rows = [['2026-12-20', 0, 0, 0, 0, 25, 0, 75, 0], ['2026-12-20', 1, 1, 1, 0, 0, 25, 0, 0]];
  const none = [...pulls.rows, ['2026-12-20', -1, 0, -1, 10, 0]];
  view.update({ ...data, rows, time, pulls: { ...pulls, rows: none } });
  const two = [[false, false, false, true], [false, false, false, true]];
  assert.deepEqual(ranking($('usage-models')), {
    lines: [['', '', 'Tokens', 'Hit rate'], ['claude-opus', '', '100 80%', '75%'], ['gpt-codex', '', '25 20%', '—']],
    bars: ['100%', '25%'], muted: two, wide: false,
  });
  // The amount is a node with its share in small, and a model has its provider's mark before its name.
  assert.deepEqual($('usage-models').querySelectorAll('small').map((/** @type {any} */ node) => node.textContent), ['80%', '20%']);
  assert.deepEqual($('usage-models').querySelectorAll('.name').map((/** @type {any} */ node) => [node.title, node.querySelectorAll('.agent-icon').length]), [['claude-opus', 1], ['gpt-codex', 1]]);
  assert.deepEqual(ranking($('usage-repos')).lines, [['', '', 'Tokens', 'Hit rate'], ['app', '', '100 80%', '75%'], ['lib', '', '25 20%', '—']]);
  views.children[1].click();
  assert.deepEqual(ranking($('time-repos')), {
    lines: [['', '', 'Wait time', 'Share of work'], ['app', '', '1.0 h', '50%'], ['Unknown folder', '', '15 min', '—']],
    bars: ['100%', '25%'], muted: two, wide: false,
  });
  views.children[2].click();
  assert.deepEqual(ranking($('pull-repos')), {
    lines: [['', '', 'Median', 'PRs', 'Fix rounds'], ['app', '', '4M', '1 PR', '4.0'], ['lib', '', '2M', '1 PR', '—'], ['Unknown folder', '', '—', '0 PRs', '—']],
    bars: ['100%', '50%', '0%'], muted: Array.from({ length: 3 }, () => [false, false, false, true, true]), wide: true,
  });
  // Without items there is the message alone, without headings.
  view.update({ ...data, rows: [], time: { repos: [], rows: [] }, pulls: { ...pulls, rows: [], list: [] } });
  for (const [at, id, message] of /** @type {const} */ ([[0, 'usage-models', 'No token usage in this scope yet.'], [1, 'time-repos', 'No waiting time in this scope yet.'], [2, 'pull-repos', 'No token usage in this scope yet.']])) {
    views.children[at].click();
    assert.deepEqual([...$(id).children].map((/** @type {any} */ node) => [node.className, node.textContent]), [['none', message]]);
  }
});

test('rework chips stand out at 3 fix rounds, 1 CI failure and 5 pushes, and are unknown without a count', () => {
  const kinds = (pull) => pullModel.chips(pull).map(({ kind, count, alert }) => `${kind}:${count}:${alert}`);
  assert.deepEqual(kinds({ rounds: 2, ci: 0, pushes: 4 }), ['rounds:2:false', 'ci:0:false', 'pushes:4:false']);
  assert.deepEqual(kinds({ rounds: 3, ci: 1, pushes: 5 }), ['rounds:3:true', 'ci:1:true', 'pushes:5:true']);
  assert.deepEqual(kinds({ rounds: null, ci: null, pushes: 0 }), ['rounds:null:false', 'ci:null:false', 'pushes:0:false']);
});

test('the PR view lists the PRs, opens one, asks GitHub again, and shows what gh said', () => {
  const { view, $, views, parts, period, sent } = panel();
  view.watch(true);
  view.update({ ...data, pulls });
  views.children[2].click();
  assert.equal(parts.pulls.hidden, false);
  assert.equal(parts.usage.hidden, true);
  assert.deepEqual($('pull-tiles').children.map((tile) => tile.textContent), [
    'Merged PRs2Last 30 days', 'Per PR3MMedian · max 4M', 'Not in a merged PR1M17% of all tokens', 'Fix rounds4.0Average of 1 of 2 PRs',
  ]);
  assert.equal($('pull-list-title').textContent, 'PRs with the most tokens · Last 30 days');
  const rows = $('pull-list').children;
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /^#12Add the PR view4Mapp/);
  // Rework on the second line: what stands out in its color, the rest quiet, and none for what is
  // not known.
  const chips = (row) => [...row.querySelectorAll('.hold')].map((chip) => `${chip.className}|${chip.textContent}`);
  assert.deepEqual(chips(rows[0]), ['hold rework many|4 fix rounds', 'hold rework failed|2 CI failures', 'hold rework many|5 pushes after opening']);
  assert.deepEqual(chips(rows[1]), ['hold rework quiet|0 CI failures']);
  assert.deepEqual([...rows[0].querySelectorAll('.hold')].map((chip) => chip.children[0]?.tagName.toLowerCase()), ['svg', 'svg', 'svg'], 'each chip has an icon');
  rows[0].querySelector('.pull-link').click();
  assert.deepEqual(sent.at(-1), { type: 'usage-pull', key: 'app#12' });
  assert.equal($('pull-more').hidden, true);
  assert.equal($('pull-chart-card').hidden, true);
  assert.match($('pull-status-text').textContent, /^gh is not signed in for lib\. Their tokens count as not in a merged PR\. Merged PRs as of /);
  $('pull-refresh').click();
  assert.deepEqual(sent.at(-1), { type: 'usage-pulls' });
  assert.equal($('pull-status-text').textContent, 'Asking GitHub for merged PRs…');
  // Each repository's fix rounds per PR, — where none are known.
  assert.match($('pull-repos').textContent, /app4M1 PR4\.0lib2M1 PR—/);

  period.children[1].click();
  assert.equal($('pull-chart-card').hidden, false);
  assert.equal($('pull-chart').querySelectorAll('.col').length, 12);
  assert.equal($('pull-chart-title').textContent, 'Tokens per PR · Last 12 months');

  // More than ten: the rest behind "Show all".
  const many = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, repo: 0, number: i + 100, title: `PR ${i}`, merged: '2026-12-15' }));
  view.update({ ...data, pulls: { ...pulls, list: many, rows: many.map((_, i) => ['2026-12-15', 0, 3, i, 1000 + i]) } });
  assert.equal($('pull-list').children.length, 10);
  assert.equal($('pull-more').textContent, 'Show all 12');
  $('pull-more').click();
  assert.equal($('pull-list').children.length, 12);
  assert.equal($('pull-more').textContent, 'Show fewer');

  view.update({ ...data, pulls: { ...pulls, rows: [], list: [], status: [] } });
  assert.equal($('usage-status').textContent, 'No token usage in this scope yet.');
  assert.equal($('pull-status').hidden, true);
  assert.match($('pull-list').textContent, /No merged PRs/);
  view.update({ ...data, pulls: { ...pulls, asking: true } });
  assert.match($('pull-status-text').textContent, /^Asking GitHub for merged PRs…/);
  view.update({ error: 'broken' });
  assert.equal($('pull-body').hidden, true);
});
