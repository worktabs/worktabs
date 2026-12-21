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
  const host = {
    securityGet: async () => { gets++; return JSON.parse(JSON.stringify(data)); },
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
  const view = context.createSecurityView({ host, schedule: (/** @type {() => void} */ fn) => { timers.push(fn); return timers.length; }, now: () => NOW });
  const emit = (/** @type {string} */ type, /** @type {any} */ payload) => { for (const fn of listeners) fn(type, payload); };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    for (const fn of timers.splice(0)) fn();
  };
  const $ = (/** @type {string} */ id) => document.getElementById(id);
  return { document, view, emit, flush, $, data, gets: () => gets };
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
