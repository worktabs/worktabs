'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');

const VOID = new Set(['input', 'br', 'img', 'path', 'circle', 'meta', 'link']);

// Builds the Security view's markup from index.html into the fake DOM, so the page's ids and the
// script's lookups are checked against each other.
function buildView(/** @type {any} */ document) {
  const html = fs.readFileSync(path.join(__dirname, '../src/harness-view/index.html'), 'utf8');
  const start = html.indexOf('<section id="security-view"');
  assert.ok(start >= 0);
  const stack = [document.body];
  const pattern = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  pattern.lastIndex = start;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    const [, closing, tag, attributes, selfClosing, text] = match;
    const parent = stack.at(-1);
    if (text !== undefined) {
      if (text.trim()) parent.append(text.trim());
      continue;
    }
    if (closing) {
      stack.pop();
      if (stack.length === 1) break;
      continue;
    }
    const element = document.createElement(tag);
    for (const [, name, value = ''] of attributes.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
      element.setAttribute(name, value);
      if (name === 'hidden') element.hidden = true;
      if (name === 'value') element.value = value;
      if (name === 'type') element.type = value;
    }
    parent.append(element);
    if (!selfClosing && !VOID.has(tag.toLowerCase())) stack.push(element);
  }
}

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();
const REPO = 'C:\\repos\\api';
const FIX = 'C:\\repos\\api-fix';

/** @param {number} id @param {any} [fields] */
function record(id, fields = {}) {
  const { source, ...rest } = fields;
  return {
    id, time: NOW - 60000 + id * 1000, path: 'core-local', outcome: 'ok', action: 'allow', reason: 'monitor', rule: null, mode: 'standard',
    matched: { action: 'allow', reason: 'rule-allow', rule: 'npm' }, via: null, handoff: null, unresolved: false, prompt: null,
    protocol: 'https', host: 'registry.npmjs.org', port: 443, kind: 'connect',
    source: { kind: 'workload', repository: REPO, worktree: FIX, environment: 'windows', agent: null, process: null, ...source },
    result: null, bytesUp: 4200, bytesDown: 2400000, duration: 1200, ...rest,
  };
}

/** @param {string} key @param {any} [fields] */
function connection(key, fields = {}) {
  const { source, ...rest } = fields;
  return {
    key, since: NOW - 72000, protocol: 'https', host: 'api.anthropic.com', port: 443, kind: 'connect', upstream: false,
    up: 38000, down: 1200000, upRate: 2048, downRate: 4096, pending: false,
    source: { kind: 'workload', repository: REPO, worktree: FIX, environment: 'windows', agent: null, process: null, ...source }, ...rest,
  };
}

function setup({ core = 'active' } = {}) {
  const document = new Document();
  buildView(document);
  /** @type {((type: string, data: any) => void)[]} */
  const listeners = [];
  const data = {
    records: [
      record(1),
      record(2, { outcome: 'rejected', action: 'deny', reason: 'monitor', matched: { action: 'deny', reason: 'rule-deny', rule: 'no-paste' },
        host: 'pastebin.com', result: 'token_missing', bytesUp: 0, bytesDown: 0, duration: 3 }),
      record(3, { path: 'electron-app', reason: 'default-allow', matched: null, kind: 'xhr', bytesUp: null, bytesDown: null, duration: null,
        source: { kind: 'app', repository: null, worktree: null } }),
      record(4, { path: 'electron-tabs', outcome: 'rejected', action: 'deny', reason: 'not-allowed', mode: 'strict', matched: null, prompt: 'unavailable',
        bytesUp: null, bytesDown: null, duration: null, source: { kind: 'unknown', repository: null, worktree: null } }),
      record(5, { outcome: 'handoff', via: 'upstream-proxy', reason: 'monitor', host: 'github.com', source: { worktree: REPO, environment: 'wsl:Ubuntu' } }),
    ],
    open: [connection('1:1'), connection('1:2', { host: 'pypi.org', pending: true, up: 0, down: 0, upRate: 0, downRate: 0 })],
    core: { state: core },
  };
  let gets = 0;
  // The history behind the Report: a few days of connections, with the periods it was asked for.
  const history = {
    records: reportRecords(), /** @type {any[]} */ asked: [], clear: true, clears: 0, /** @type {Promise<void> | null} */ gate: null,
  };
  const host = {
    securityGet: async () => { gets++; return JSON.parse(JSON.stringify(data)); },
    securityHistory: async (/** @type {{ since: number, until: number }} */ range) => {
      history.asked.push(range);
      // A test can hold the answer to send batches while the read is on its way.
      if (history.gate) await history.gate;
      return history.records.filter((/** @type {any} */ item) => item.time >= range.since && item.time <= range.until);
    },
    securityClearHistory: async () => { history.clears++; return history.clear; },
    onSecurity: (/** @type {any} */ fn) => listeners.push(fn),
  };
  /** @type {(() => void)[]} */
  const timers = [];
  const context = vm.createContext({
    document, Intl, Math, Date, Object, String, Number, Array, Map, Set, Boolean, JSON, Promise,
    pageLanguage: 'en', t: (/** @type {string} */ text, /** @type {any} */ args = {}) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]),
    module: undefined,
  });
  for (const file of ['security-model.js', 'security.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view', file), 'utf8'), context, { filename: file });
  }
  const clock = { now: NOW };
  const view = context.createSecurityView({ host, schedule: (/** @type {() => void} */ fn) => { timers.push(fn); return timers.length; }, now: () => clock.now });
  const emit = (/** @type {string} */ type, /** @type {any} */ payload) => { for (const fn of listeners) fn(type, payload); };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    for (const fn of timers.splice(0)) fn();
  };
  const $ = (/** @type {string} */ id) => document.getElementById(id);
  return { document, view, emit, flush, $, data, history, clock, gets: () => gets };
}

const HOUR = 3600 * 1000;
// Connections over the last days, newest last: OK, a refusal, a handoff from Worktabs itself and
// an error, with bytes only where the core measured them.
function reportRecords() {
  /** @type {any[]} */
  const list = [];
  let id = 0;
  for (let day = 6; day >= 0; day--) {
    const time = NOW - day * 24 * HOUR - 2 * HOUR;
    list.push(record(++id, { time }));
    list.push(record(++id, { time: time + 60000, outcome: 'rejected', action: 'deny', host: 'pastebin.com', bytesUp: 0, bytesDown: 0, result: 'policy_denied',
      matched: { action: 'deny', reason: 'rule-deny', rule: 'no-paste' } }));
  }
  list.push(record(++id, { time: NOW - 3 * HOUR, path: 'external-links', outcome: 'handoff', handoff: 'browser', reason: 'default-allow', matched: null,
    host: 'github.com', bytesUp: null, bytesDown: null, duration: null, source: { kind: 'app', repository: null, worktree: null } }));
  list.push(record(++id, { time: NOW - HOUR, outcome: 'error', host: 'example.invalid', result: 'dns_error', bytesUp: 0, bytesDown: 0,
    source: { worktree: REPO, environment: 'wsl:Ubuntu' } }));
  // Older than the shortest period, inside the longest.
  list.push(record(id + 1, { time: NOW - 20 * 24 * HOUR, host: 'old.example' }));
  return list;
}

/** @param {any} $ @param {string} tab */
function selectTab($, tab) {
  $(`sec-tab-${tab}`).click();
}

const texts = (/** @type {any[]} */ nodes) => nodes.map((node) => node.textContent);
const rows = (/** @type {any} */ $) => $('sec-feed-body').querySelectorAll('tr.sec-row');
const tiles = (/** @type {any} */ $, /** @type {string} */ id) => $(id).querySelectorAll('.sec-tile').map((/** @type {any} */ tile) => tile.textContent);

test('the Live tab shows the tiles, the open connections apart from the feed, and each outcome in words', async () => {
  const { view, flush, $ } = setup();
  view.show(true);
  await flush();
  assert.equal($('security-view').hidden, false);
  // Newest first, each with its badge spelled out.
  assert.deepEqual(texts($('sec-feed-body').querySelectorAll('.sec-badge')), ['HANDOFF', 'REJECTED', 'OK', 'REJECTED', 'OK']);
  assert.ok(rows($)[1].classList.contains('t-rejected'));
  const meta = $('sec-feed-body').querySelectorAll('tr.sec-meta-row').map((/** @type {any} */ node) => node.textContent);
  // Monitored: recorded with what the rules would do; blocked: refused with the core's code.
  assert.match(meta[4], /Recorded only: this path cannot block · Allowed by the rule npm/);
  assert.match(meta[3], /The rules would deny it: Denied by the rule no-paste · Came without its tab’s proxy token token_missing/);
  // Unavailable: no place to ask yet, and no bytes from Electron.
  assert.match(meta[1], /no place to answer yet/);
  assert.match(meta[0], /WSL · Ubuntu .*Through your upstream proxy\. What it connects to is outside Worktabs\./);
  // Shared and unknown sources say so.
  assert.match(rows($)[2].textContent, /Worktabs Shared/);
  assert.match(rows($)[1].textContent, /Unknown source/);
  assert.match(rows($)[2].textContent, /Not measured/);
  assert.match(rows($)[3].textContent, /↑0 B ↓0 B/);
  // Tiles: active with the pending one, rates, outcome counts, and bytes with the unmeasured count.
  assert.deepEqual(tiles($, 'sec-live-active'), ['Active21 pending', 'Upload rate2 KB/sNow', 'Download rate4 KB/sNow']);
  assert.deepEqual(tiles($, 'sec-live-outcomes'), ['OK2Completed', 'CLOSED0Closed by either side', 'REJECTED2Refused', 'ERROR0Failed', 'HANDOFF1Handed to another app']);
  assert.deepEqual(tiles($, 'sec-live-transfer'), ['UP45.3 KB1 not measured', 'DOWN5.72 MB1 not measured']);
  // PENDING is shown with the open connections, first, and not as an outcome of the feed.
  const open = $('sec-active-list').querySelectorAll('li');
  assert.equal(open.length, 2);
  assert.match(open[0].textContent, /^PENDING pypi\.org:443/);
  assert.match(open[0].textContent, /Held until it is answered/);
  assert.match(open[1].textContent, /api\.anthropic\.com:443 *1m12s/);
  assert.equal($('sec-recording-state').textContent, 'On');
});

test('reading the snapshot again or a batch that overlaps it adds nothing twice', async () => {
  const { view, flush, $, emit, data, gets } = setup();
  view.show(true);
  await flush();
  // A batch with a row the page has and a new one, and the open list as it is now.
  emit('update', { records: [data.records[4], record(6, { host: 'files.pythonhosted.org' })], open: [connection('1:1')], core: { state: 'active' } });
  await flush();
  assert.equal(rows($).length, 6);
  assert.equal($('sec-active-list').querySelectorAll('li').length, 1);
  // Closing and opening the view reads a snapshot again: it replaces what the page had.
  view.show(false);
  view.show(true);
  await flush();
  assert.equal(gets(), 2);
  assert.equal(rows($).length, 5);
  assert.equal($('sec-active-list').querySelectorAll('li').length, 2);
  // After a restart of the core the open list comes whole: the old connections are gone, not added to.
  emit('update', { records: [], open: [connection('2:1', { host: 'example.com' })], core: { state: 'active' } });
  await flush();
  assert.deepEqual($('sec-active-list').querySelectorAll('li .sec-dest').map((/** @type {any} */ node) => node.textContent), ['example.com:443']);
  assert.match(tiles($, 'sec-live-active')[0], /^Active1/);
});

test('the filters narrow the tiles and the rows alike, and the outcome toggles are buttons that say whether they are on', async () => {
  const { view, flush, $ } = setup();
  view.show(true);
  await flush();
  const worktree = $('sec-filter-worktree');
  assert.deepEqual(worktree.querySelectorAll('option').map((/** @type {any} */ option) => option.value), ['', REPO, FIX, '-']);
  worktree.value = REPO;
  worktree.dispatchEvent({ type: 'change', target: worktree });
  await flush();
  assert.equal(rows($).length, 1);
  assert.deepEqual(tiles($, 'sec-live-outcomes').map((text) => text.replace(/\D/g, '')), ['0', '0', '0', '0', '1']);
  assert.match(tiles($, 'sec-live-active')[0], /^Active0/);
  assert.match($('sec-active-list').textContent, /No open connections/);
  $('sec-filter-reset').click();
  await flush();
  // An outcome toggle is a button with its state; turning REJECTED off hides those rows and counts.
  const chip = outcomeChip($, 'rejected');
  chip.click();
  await flush();
  assert.equal(chip.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(texts($('sec-feed-body').querySelectorAll('.sec-badge')), ['HANDOFF', 'OK', 'OK']);
  assert.match(tiles($, 'sec-live-outcomes')[2], /^REJECTED0/);
  chip.click();
  const search = $('sec-search');
  search.value = 'paste';
  search.dispatchEvent({ type: 'input', target: search });
  await flush();
  assert.deepEqual(texts(rows($).map((/** @type {any} */ node) => node.querySelector('.sec-dest'))), ['pastebin.com:443https']);
  // The text search narrows the rows, not the choices; the environment filter names WSL distributions.
  assert.deepEqual($('sec-filter-environment').querySelectorAll('option').map((/** @type {any} */ option) => option.textContent), ['All', 'Windows', 'WSL · Ubuntu']);
});

/** @param {any} $ @param {string} value */
function outcomeChip($, value) {
  return $('sec-live').querySelectorAll('.sec-chips button').find((/** @type {any} */ node) => node.value === value);
}

test('clearing empties the feed but keeps the open connections; pausing holds new rows until resumed', async () => {
  const { view, flush, $, emit } = setup();
  view.show(true);
  await flush();
  $('sec-clear-feed').click();
  await flush();
  assert.match($('sec-feed-body').textContent, /No outbound connections recorded yet/);
  assert.equal($('sec-active-list').querySelectorAll('li').length, 2);
  $('sec-beacon').click();
  await flush();
  assert.equal($('sec-beacon').textContent, 'PAUSED');
  emit('update', { records: [record(6)], core: { state: 'active' } });
  await flush();
  assert.equal(rows($).length, 0);
  $('sec-beacon').click();
  await flush();
  assert.equal(rows($).length, 1);
  // A cleared row does not come back with the next snapshot.
  view.show(false);
  view.show(true);
  await flush();
  assert.equal(rows($).length, 0);
});

test('with recording off, the view says so and shows no rates', async () => {
  const { view, flush, $, data } = setup({ core: 'off' });
  data.open = [];
  view.show(true);
  await flush();
  assert.equal($('sec-recording-state').textContent, 'Off');
  assert.match($('sec-recording-detail').textContent, /turn on Outbound recording/);
  assert.deepEqual(tiles($, 'sec-live-active').slice(1), ['Upload rate—Not measured', 'Download rate—Not measured']);
  assert.match($('sec-active-list').textContent, /Recording is off/);
});

test('new rows leave a filter select alone unless its choices change', async () => {
  const { view, flush, $, emit } = setup();
  view.show(true);
  await flush();
  const before = $('sec-filter-worktree').querySelectorAll('option');
  emit('update', { records: [record(6)], core: { state: 'active' } });
  await flush();
  const after = $('sec-filter-worktree').querySelectorAll('option');
  assert.equal(after.length, before.length);
  assert.ok(after.every((/** @type {any} */ option, /** @type {number} */ index) => option === before[index]));
  emit('update', { records: [record(7, { source: { worktree: 'C:\\repos\\api-new' } })], core: { state: 'active' } });
  await flush();
  assert.equal($('sec-filter-worktree').querySelectorAll('option').length, before.length + 1);
});

test('the Report reads the history of the period and shows its tiles, charts and rows', async () => {
  const { view, flush, $, history } = setup();
  view.show(true);
  await flush();
  assert.equal(history.asked.length, 0);
  selectTab($, 'report');
  await flush();
  assert.equal($('sec-tab-report').getAttribute('aria-selected'), 'true');
  assert.deepEqual([$('sec-live').hidden, $('sec-report').hidden, $('sec-live-actions').hidden, $('sec-report-actions').hidden], [true, false, true, false]);
  // Seven calendar days up to now, today included.
  const first = new Date(NOW);
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() - 6);
  assert.deepEqual([history.asked[0].since, history.asked[0].until], [first.getTime(), NOW]);
  assert.equal($('sec-daily').querySelectorAll('g').length, 7);
  assert.equal($('sec-report-records').textContent, '16');
  assert.deepEqual(tiles($, 'sec-report-total'), [`Connections16${$('sec-report-range').textContent}`]);
  assert.deepEqual(tiles($, 'sec-report-outcomes'), ['OK743.8%', 'CLOSED00%', 'REJECTED743.8%', 'ERROR16.3%', 'HANDOFF16.3%']);
  assert.deepEqual(tiles($, 'sec-report-hosts'), ['Destinations4hosts']);
  // The handoff from Worktabs was not measured: it is counted apart, never as 0 B.
  assert.deepEqual(tiles($, 'sec-report-transfer'), ['UP28.7 KB1 not measured', 'DOWN16 MB1 not measured']);
  // A bar per day, stacked by final outcome; the donut's shares leave HANDOFF out.
  const days = $('sec-daily').querySelectorAll('g');
  assert.ok(days.length >= 7);
  assert.match(days.at(-1).getAttribute('aria-label'), /OK 1, CLOSED 0, REJECTED 1, ERROR 1$/);
  assert.equal($('sec-hourly').querySelectorAll('g').length, 24);
  assert.equal($('sec-weekly').querySelectorAll('g').length, 7);
  assert.equal($('sec-heatmap').querySelectorAll('rect').length, 7 * 24);
  assert.deepEqual(texts($('sec-donut').querySelectorAll('li')), ['OK46.7%', 'CLOSED0%', 'REJECTED46.7%', 'ERROR6.7%', 'HANDOFF (apart)1']);
  assert.equal($('sec-donut').querySelector('text').textContent, '15');
  // Top destinations: stacked by outcome, and Worktabs' own handoff says it was not measured.
  const top = $('sec-top').querySelectorAll('li');
  assert.deepEqual(top.map((/** @type {any} */ item) => item.querySelector('.sec-dest').children[0].textContent),
    ['pastebin.com', 'registry.npmjs.org', 'example.invalid', 'github.com']);
  assert.match(top[3].textContent, /github\.comWorktabs1 · Not measured/);
  assert.deepEqual(top[0].querySelectorAll('.sec-stack s').map((/** @type {any} */ part) => part.className), ['rejected']);
  // The detail table, newest first, with Not known for the agent and the process.
  const rows = $('sec-table-body').querySelectorAll('tr');
  assert.equal(rows.length, 16);
  assert.match(rows[0].textContent, /api.*Not known.*WSL · Ubuntu.*Not known.*example\.invalid:443ERRORrule-allow · npm · dns_error/);
  assert.match(rows[1].textContent, /pastebin\.com:443REJECTEDrule-deny · no-paste · policy_denied0 B0 B$/);
  assert.equal(rows[1].querySelector('.sec-violation').textContent, 'rule-deny · no-paste');
  assert.ok(rows[1].classList.contains('t-rejected'));
  assert.match(rows[3].textContent, /Worktabs.*github\.com:443HANDOFFdefault-allowNot measuredNot measured$/);
  assert.equal($('sec-page-info').textContent, '1–16 of 16 · page 1 of 1');
});

test('the filters are shared by both tabs and apply to the Report’s totals, charts and rows', async () => {
  const { view, flush, $ } = setup();
  view.show(true);
  await flush();
  // Chosen on Live, kept on the Report.
  const environment = $('sec-filter-environment');
  environment.value = 'wsl:Ubuntu';
  environment.dispatchEvent({ type: 'change', target: environment });
  await flush();
  selectTab($, 'report');
  await flush();
  assert.equal(environment.value, 'wsl:Ubuntu');
  assert.deepEqual(tiles($, 'sec-report-outcomes').map((text) => text.replace(/%.*/, '')), ['OK00', 'CLOSED00', 'REJECTED00', 'ERROR1100', 'HANDOFF00']);
  assert.equal($('sec-table-body').querySelectorAll('tr').length, 1);
  assert.deepEqual(texts($('sec-donut').querySelectorAll('li')).at(-1), 'HANDOFF (apart)0');
  $('sec-filter-reset').click();
  await flush();
  // An outcome toggle on the Report is the Live tab's too.
  const chip = $('sec-report').querySelectorAll('.sec-chips button').find((/** @type {any} */ node) => node.value === 'rejected');
  chip.click();
  await flush();
  assert.equal($('sec-table-body').querySelectorAll('tr').length, 9);
  assert.equal(outcomeChip($, 'rejected').getAttribute('aria-pressed'), 'false');
  assert.equal($('sec-hourly').querySelectorAll('rect.rejected').length, 0);
  // The text search too: typed on the Report, shown on Live.
  const search = $('sec-report-search');
  search.value = 'github';
  search.dispatchEvent({ type: 'input', target: search });
  await flush();
  assert.equal($('sec-search').value, 'github');
  assert.deepEqual(tiles($, 'sec-report-total').map((text) => text.slice(0, 12)), ['Connections1']);
  selectTab($, 'live');
  await flush();
  assert.deepEqual(texts(rows($).map((/** @type {any} */ node) => node.querySelector('.sec-dest'))), ['github.com:443https']);
});

test('the period, sorting and paging read and order the history; new records join the period', async () => {
  const { view, flush, $, history, emit } = setup();
  for (let i = 0; i < 150; i++) history.records.push(record(100 + i, { time: NOW - 30 * 60000 + i * 1000, host: `h${String(i).padStart(3, '0')}.example` }));
  view.show(true);
  selectTab($, 'report');
  await flush();
  assert.equal($('sec-page-info').textContent, '1–100 of 166 · page 1 of 2');
  assert.equal($('sec-page-prev').disabled, true);
  $('sec-page-next').click();
  await flush();
  assert.equal($('sec-page-info').textContent, '101–166 of 166 · page 2 of 2');
  assert.equal($('sec-page-next').disabled, true);
  // Sorting by destination starts from A and goes back to the first page.
  const head = $('sec-table').querySelectorAll('th[data-sort]').find((/** @type {any} */ node) => node.dataset.sort === 'destination');
  head.querySelector('button').click();
  await flush();
  assert.equal(head.getAttribute('aria-sort'), 'ascending');
  assert.match($('sec-table-body').querySelector('tr').textContent, /example\.invalid:443/);
  assert.match($('sec-page-info').textContent, /^1–100/);
  head.querySelector('button').click();
  await flush();
  assert.equal(head.getAttribute('aria-sort'), 'descending');
  // 30 days: the old record comes in; 24 hours: only today's.
  const thirty = $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '30d');
  thirty.click();
  await flush();
  assert.equal(thirty.getAttribute('aria-pressed'), 'true');
  assert.ok(NOW - history.asked.at(-1).since > 29 * 24 * HOUR);
  assert.equal($('sec-report-records').textContent, '167');
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '1d').click();
  await flush();
  assert.equal($('sec-report-records').textContent, '154');
  // What the history adds while the Report is open joins the period.
  emit('update', { records: [], core: { state: 'active' }, history: [record(900, { time: NOW, host: 'new.example' })] });
  await flush();
  assert.equal($('sec-report-records').textContent, '155');
});

test('clearing the history asks the app, and empties the Report only when it was cleared', async () => {
  const { view, flush, $, history, emit } = setup();
  view.show(true);
  selectTab($, 'report');
  await flush();
  history.clear = false;
  $('sec-clear-history').click();
  await flush();
  assert.equal(history.clears, 1);
  assert.equal($('sec-report-records').textContent, '16');
  history.clear = true;
  $('sec-clear-history').click();
  await flush();
  assert.equal($('sec-report-records').textContent, '0');
  assert.match($('sec-table-body').textContent, /No connections recorded in this period/);
  assert.deepEqual(tiles($, 'sec-report-transfer'), ['UP0 BSent', 'DOWN0 BReceived']);
  // A clearing from elsewhere reaches the page in a batch; the Live feed stays.
  history.clear = false;
  emit('update', { records: [], core: { state: 'active' }, history: [record(901, { time: NOW })] });
  await flush();
  assert.equal($('sec-report-records').textContent, '1');
  emit('update', { records: [], core: { state: 'active' }, historyCleared: true });
  await flush();
  assert.equal($('sec-report-records').textContent, '0');
  selectTab($, 'live');
  await flush();
  assert.equal(rows($).length, 5);
});

test('a record read with the period and sent again in a batch is counted once, and an open Report keeps its period up to now', async () => {
  const { view, flush, $, history, emit, clock } = setup();
  view.show(true);
  selectTab($, 'report');
  await flush();
  // The batch overlaps what the page read: only the new record joins.
  const fresh = record(500, { time: NOW, host: 'new.example' });
  emit('update', { records: [], core: { state: 'active' }, history: [history.records[history.records.length - 2], fresh] });
  await flush();
  assert.equal($('sec-report-records').textContent, '17');
  emit('update', { records: [], core: { state: 'active' }, history: [fresh] });
  await flush();
  assert.equal($('sec-report-records').textContent, '17');
  // 24 hours, then most of a day passes with the view open and nothing new: the old records leave.
  history.records.push(fresh);
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '1d').click();
  await flush();
  assert.equal($('sec-report-records').textContent, '5');
  clock.now = NOW + 23.5 * HOUR;
  await flush();
  assert.equal($('sec-report-records').textContent, '1');
  assert.deepEqual(texts($('sec-table-body').querySelectorAll('.sec-dest')), ['new.example:443']);
});

test('what the history adds while the period is read joins it once; the Report keeps as many records as the history', async () => {
  const { view, flush, $, history, emit } = setup();
  /** @type {() => void} */
  let open = () => {};
  history.gate = new Promise((resolve) => { open = resolve; });
  view.show(true);
  selectTab($, 'report');
  await flush();
  // Two batches while the read is on its way: one the read has, one it does not.
  emit('update', { records: [], core: { state: 'active' }, history: [history.records.at(-2)] });
  emit('update', { records: [], core: { state: 'active' }, history: [record(600, { time: NOW, host: 'late.example' })] });
  open();
  await flush();
  assert.equal($('sec-report-records').textContent, '17');
  assert.match($('sec-table-body').querySelector('tr').textContent, /late\.example:443/);
  // A clearing while a read is on its way empties what the read brings.
  history.gate = new Promise((resolve) => { open = resolve; });
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '30d').click();
  await flush();
  emit('update', { records: [], core: { state: 'active' }, historyCleared: true, history: [record(601, { time: NOW, host: 'after.example' })] });
  open();
  await flush();
  assert.equal($('sec-report-records').textContent, '1');
  // Past the history's limit, the oldest leave the Report as they leave the history.
  history.gate = null;
  history.records = Array.from({ length: 19999 }, (_, i) => record(1000 + i, { time: NOW - HOUR + i }));
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '7d').click();
  await flush();
  emit('update', { records: [], core: { state: 'active' }, history: [record(30000, { time: NOW }), record(30001, { time: NOW })] });
  await flush();
  assert.equal($('sec-report-records').textContent, '20,000');
});
