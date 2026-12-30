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
  // What the main process answers for the approval and rule buttons (security-actions.js).
  const actions = {
    /** @type {any[]} */ calls: [], answered: 1, /** @type {any} */ save: { saved: true, rule: 'allow-pypi.org', answered: 1 },
    preview: (/** @type {any} */ _ref, /** @type {any} */ choice) => previewFor(choice),
  };
  // The history behind the Report: a few days of connections, with the periods it was asked for.
  const history = {
    // `split`: the numbers of the records the parts of a read start at, newest first.
    records: reportRecords(), /** @type {number[]} */ split: [], /** @type {any[]} */ asked: [], clear: true, clears: 0, /** @type {Promise<void> | null} */ gate: null,
  };
  const host = {
    securityGet: async () => { gets++; return JSON.parse(JSON.stringify(data)); },
    securityHistory: async (/** @type {{ since: number, until: number, before?: number }} */ range) => {
      history.asked.push(range);
      // A test can hold the answer to send batches while the read is on its way.
      if (history.gate) await history.gate;
      const { since, until, before = Infinity } = range;
      const start = history.split.find((id) => id < before) ?? 0;
      return {
        records: history.records.filter((/** @type {any} */ item) => item.time >= since && item.time <= until && item.id >= start && item.id < before),
        before: start || null,
      };
    },
    securityCheckHosts: async (/** @type {any} */ choice) => { actions.calls.push(['check', choice]); },
    securityClearHistory: async () => { history.clears++; return history.clear; },
    securityAnswer: async (/** @type {string} */ id, /** @type {string} */ answer) => { actions.calls.push(['answer', id, answer]); return { answered: actions.answered }; },
    securityRulePreview: async (/** @type {any} */ ref, /** @type {any} */ choice) => { actions.calls.push(['preview', ref, choice]); return actions.preview(ref, choice); },
    securityRuleSave: async (/** @type {any} */ ref, /** @type {any} */ choice, /** @type {any} */ shown) => { actions.calls.push(['save', ref, choice, shown]); return actions.save; },
    onSecurity: (/** @type {any} */ fn) => listeners.push(fn),
  };
  /** @type {(() => void)[]} */
  const timers = [];
  const context = vm.createContext({
    document, Intl, Math, Date, Object, String, Number, Array, Map, Set, Boolean, JSON, Promise, performance,
    pageLanguage: 'en', t: (/** @type {string} */ text, /** @type {any} */ args = {}) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]),
    module: undefined,
  });
  for (const file of ['../agents/agent-names.js', '../local-date.js', 'usage-model.js', 'security-model.js', 'security-charts.js', 'security.js']) {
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
  return { document, view, emit, flush, $, data, history, clock, actions, context, gets: () => gets };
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
  assert.match(meta[1], /this path cannot hold a connection for an answer/);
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

test('a connection with nothing to explain takes one line, with its rule button; the others keep their explanation', async () => {
  const { view, flush, $, data } = setup();
  const plain = { mode: 'monitor', matched: { action: 'allow', reason: 'default-allow', rule: null } };
  data.records = [
    record(1, plain),
    record(2, { ...plain, host: 'api.github.com', outcome: 'closed', result: 'client_reset' }),
    record(3, { ...plain, outcome: 'closed', result: 'client_reset', bytesDown: 0 }),
    record(4, { ...plain, matched: { action: 'deny', reason: 'rule-deny', rule: 'no-paste' } }),
    record(5, { ...plain, bytesDown: 0 }),
  ];
  view.show(true);
  await flush();
  const lines = $('sec-feed-body').querySelectorAll('tr');
  assert.deepEqual(lines.map((/** @type {any} */ line) => line.classList.contains('sec-plain') ? 'one' : line.classList.contains('sec-meta-row') ? 'explained' : 'first'),
    ['first', 'explained', 'first', 'explained', 'first', 'explained', 'one', 'one']);
  assert.match(lines[1].textContent, /Ended with nothing received/, 'though it completed');
  assert.match(lines[5].textContent, /client_reset · Ended with nothing received/);
  assert.doesNotMatch(lines[3].textContent, /nothing received/);
  const [closed, ok] = lines.slice(6);
  assert.match(closed.textContent, /CLOSED/, 'the outcome still shows');
  assert.equal(closed.querySelectorAll('td')[3].title, 'Closed by the program');
  assert.match(ok.textContent, /Tools in tabs · Windows/);
  assert.equal(ok.querySelectorAll('td')[1].title, 'api / api-fix · Tools in tabs · Windows', 'whole where the column is cut short');
  for (const line of [closed, ok]) assert.equal(line.querySelectorAll('.sec-make').length, 1);
});

test('a program that went around the core is marked DIRECT everywhere, with its name, no bytes and no rule to make', async () => {
  const { view, flush, $, data, history } = setup();
  const direct = { path: 'core-bypass', reason: 'bypass', mode: null, matched: null, unresolved: true, host: '203.0.113.24', kind: null, bytesUp: null, bytesDown: null,
    source: { process: 'sync.exe' } };
  const udp = { ...direct, protocol: 'udp', host: null, port: null };
  data.records = [record(1, { ...udp, duration: 900 }), record(2, { ...direct, duration: 4000, first: true })];
  data.open = [connection('1:1', { ...direct, up: 0, down: 0, upRate: 0, downRate: 0 })];
  data.newHosts = { total: 1, last: 1, items: [{ ...record(1, direct), number: 1, count: 1, up: null }] };
  history.records = data.records;
  view.show(true);
  await flush();
  const lines = $('sec-feed-body').querySelectorAll('tr');
  assert.match(lines[0].textContent, /NEW 203\.0\.113\.24:443.*DIRECTNot measuredabout 4\.0s/);
  assert.equal(lines[1].textContent, 'sync.exe connected by itself, around the core. No rule applied and nothing was stopped. · Tools in tabs · Windows');
  assert.match(lines[2].textContent, /UDP.*DIRECT/);
  assert.match(lines[3].textContent, /The system does not say where this UDP socket sends/);
  assert.match($('sec-new-list').textContent, /DIRECT 203\.0\.113\.24:443sync\.exe1 connections · Not measured *Checked/);
  assert.match($('sec-active-list').textContent, /DIRECT 203\.0\.113\.24:443.*sync\.exe.*Not measured/);
  assert.deepEqual(tiles($, 'sec-live-transfer'), ['UP—Not measured for these connections', 'DOWN—Not measured for these connections']);
  selectTab($, 'report');
  await flush();
  await flush();
  assert.deepEqual(texts($('sec-table-body').querySelectorAll('.sec-badge')), ['DIRECT', 'DIRECT']);
  // The process has its column; the agent, still not known, has none.
  assert.deepEqual(['sec-no-processes', 'sec-no-agents'].map((name) => $('security-view').classList.contains(name)), [false, true]);
  // Rules do not reach what goes around the core.
  for (const id of ['sec-feed-body', 'sec-new-list', 'sec-table-body']) assert.equal($(id).querySelectorAll('.sec-make').length, 0, id);
});

test('a program that went around the core says what ran and what started it, and its repeated sockets share a row', async () => {
  const { view, flush, $, data } = setup();
  const known = { parents: ['claude.exe', 'bash.exe'], command: 'sync.exe --key ••• now', sameAs: 'example.com' };
  const direct = { path: 'core-bypass', reason: 'bypass', mode: null, matched: null, unresolved: true, host: '203.0.113.24', kind: null, bytesUp: null, bytesDown: null,
    source: { process: 'sync.exe', direct: known } };
  const udp = { ...direct, protocol: 'udp', host: null, port: null, source: { process: 'sync.exe', direct: { ...known, sameAs: null } } };
  data.records = [record(1, direct), record(2, udp), record(3, udp), record(4, { ...udp, source: { process: 'sync.exe', direct: { ...known, command: 'sync.exe other', sameAs: null } } })];
  data.newHosts = { total: 1, last: 1, items: [{ ...record(1, direct), number: 1, count: 1, up: null }] };
  view.show(true);
  await flush();
  const lines = $('sec-feed-body').querySelectorAll('tr');
  assert.equal(lines.length, 6, 'another command has a row of its own');
  assert.match(lines[1].textContent, /^claude\.exe › bash\.exe › sync\.exesync\.exe othersync\.exe connected by itself/);
  assert.match(lines[2].textContent, /UDP×2/);
  assert.deepEqual(texts(lines[3].querySelectorAll('i')), ['•••']);
  assert.match(lines[4].textContent, /203\.0\.113\.24:443same address as example\.com/);
  const item = $('sec-new-list').querySelectorAll('.sec-process')[0];
  assert.equal(item.textContent, 'bash.exe › sync.exe');
  assert.equal(item.title, 'claude.exe › bash.exe › sync.exe\nsync.exe --key ••• now');
});

test('new destinations are listed above the tiles whatever the filters, until each is checked', async () => {
  const { view, flush, $, data, emit, actions } = setup();
  const item = (/** @type {number} */ number, /** @type {any} */ fields = {}) => ({
    number, time: NOW - number * 1000, path: 'core-local', protocol: 'https', host: `h${number}.example`, port: 443,
    source: { kind: 'workload', repository: REPO, worktree: FIX, environment: 'windows', agent: null, process: null }, count: 2, up: 7900, reason: 'monitor', matched: null, unresolved: false, ...fields,
  });
  view.show(true);
  await flush();
  assert.equal($('sec-new').hidden, true, 'nothing is new');
  /** @type {any} */ (data).newHosts = { total: 7, last: 9, items: [item(1, { count: 0, up: null, reason: null }), ...[2, 3, 4, 5, 6, 7].map((n) => item(n))] };
  emit('update', { records: [], core: { state: 'active' }, newHosts: /** @type {any} */ (data).newHosts });
  const search = $('sec-filter-destination');
  search.value = 'nothing-matches';
  search.dispatchEvent({ type: 'input' });
  await flush();
  assert.equal($('sec-new').hidden, false);
  assert.match($('sec-new-title').textContent, /NEW 7 destinations/);
  const lines = () => $('sec-new-list').querySelectorAll('li');
  assert.equal(lines().length, 6, 'five and the button for the rest');
  assert.match(lines()[0].textContent, /api \/ api-fix.*h1\.example:443.*Still open/);
  assert.equal(lines()[0].querySelectorAll('.sec-make').length, 0, 'no rule before a connection ended');
  assert.match(lines()[1].textContent, /h2\.example:443.*2 connections · ↑7\.71\s?KB/);
  lines()[1].querySelector('.sec-make').click();
  await flush();
  assert.equal(JSON.stringify(actions.calls[0].slice(0, 2)), '["preview",{"newHost":"h2.example"}]');
  $('sec-dialog-cancel').click();
  actions.calls.length = 0;
  lines()[5].querySelector('button').click();
  await flush();
  assert.equal(lines().length, 8);
  assert.match(lines()[7].textContent, /Show fewer/);
  lines()[6].querySelector('.sec-ghost').click();
  $('sec-new-all').click();
  assert.equal(JSON.stringify(actions.calls), '[["check",{"host":"h7.example"}],["check",{"through":9}]]');
  emit('update', { records: [], core: { state: 'active' }, newHosts: { total: 0, last: 9, items: [] } });
  await flush();
  assert.equal($('sec-new').hidden, true);
});

test('a first connection is marked NEW in both tabs, and repeated routine ones share a row that opens', async () => {
  const { view, flush, $, data, history, emit } = setup();
  const plain = { mode: 'monitor', matched: { action: 'allow', reason: 'default-allow', rule: null } };
  data.records = [record(1, { ...plain, first: true }), record(2, plain), record(3, plain), record(4, plain)];
  history.records = [record(1, { first: true }), record(2)];
  view.show(true);
  await flush();
  const lines = () => $('sec-feed-body').querySelectorAll('tr');
  assert.deepEqual(lines().map((/** @type {any} */ line) => line.querySelectorAll('.sec-new-badge').length), [0, 1]);
  assert.match(lines()[0].textContent, /×3/);
  assert.match(lines()[0].textContent, /12\.3 KB/, 'the bytes of all three');
  const toggle = () => lines()[0].querySelector('.sec-toggle');
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  toggle().click();
  assert.equal(lines().length, 5);
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  assert.deepEqual(lines().map((/** @type {any} */ line) => line.querySelectorAll('.sec-make').length), [0, 1, 1, 1, 1], 'a rule is made from one row');
  // It stays open while newer ones join it.
  emit('update', { records: [record(5, plain)], core: { state: 'active' } });
  await flush();
  assert.match(lines()[0].textContent, /×4/);
  assert.equal(lines().length, 6);
  toggle().click();
  assert.equal(lines().length, 2);
  selectTab($, 'report');
  await flush();
  assert.equal($('sec-table-body').querySelectorAll('.sec-new-badge').length, 1);
});

test('the view can be narrowed to what sent the connections, and says nothing of agents while none is known', async () => {
  const { view, flush, $, data, emit } = setup();
  view.show(true);
  await flush();
  const button = (/** @type {string} */ value) => $('sec-origin').querySelectorAll('button').find((/** @type {any} */ item) => item.value === value);
  assert.deepEqual(['', 'tools', 'editor', 'app'].map((value) => button(value).querySelector('b').textContent), ['7', '5', '1', '1'], 'with the two open ones');
  assert.equal(button('links').hidden, true, 'no link was opened');
  button('editor').click();
  await flush();
  assert.equal(button('editor').getAttribute('aria-pressed'), 'true');
  assert.equal(rows($).length, 1);
  button('').click();
  await flush();
  assert.equal(rows($).length, 5);
  assert.equal($('security-view').classList.contains('sec-no-agents'), true);
  emit('update', { records: [record(9, { source: { agent: 'codex' } })], open: [], core: { state: 'active' } });
  await flush();
  assert.equal($('security-view').classList.contains('sec-no-agents'), false);
  assert.ok($('sec-feed-body').textContent.includes('Codex · Tools in tabs'), 'the name of the shared list (agent-names.js)');
  assert.ok(data);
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
  assert.match(rows[1].textContent, /pastebin\.com:443REJECTEDrule-deny · no-paste · policy_denied0 B0 BAllow with a scope…$/);
  assert.equal(rows[1].querySelector('.sec-violation').textContent, 'rule-deny · no-paste');
  assert.ok(rows[1].classList.contains('t-rejected'));
  assert.match(rows[3].textContent, /Worktabs.*github\.com:443HANDOFFdefault-allowNot measuredNot measuredRule…$/);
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
  history.records = Array.from({ length: 999_999 }, (_, i) => record(1000 + i, { time: NOW - HOUR + i }));
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '7d').click();
  await flush();
  emit('update', { records: [], core: { state: 'active' }, history: [record(2_000_000, { time: NOW }), record(2_000_001, { time: NOW })] });
  await flush();
  assert.equal($('sec-report-records').textContent, '1,000,000');
});

test('a long period arrives in parts: the Report shows the newest first and says that it is still reading', async () => {
  const { view, flush, $, history, emit } = setup();
  history.split = [15, 8];
  view.show(true);
  selectTab($, 'report');
  /** @type {(() => void)[]} */
  const gates = [];
  const hold = () => { history.gate = new Promise((resolve) => { gates.push(() => resolve(undefined)); }); };
  await flush();
  assert.equal($('sec-report-records').textContent, '16');
  assert.deepEqual(history.asked.slice(-3).map((range) => range.before), [undefined, 15, 8]);
  // The first part answers and the second is held.
  hold();
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '90d').click();
  await flush();
  hold();
  gates[0]();
  await flush();
  assert.equal($('sec-report-records').textContent, '3…');
  // What the history adds meanwhile joins at the end, once.
  emit('update', { records: [], core: { state: 'active' }, history: [record(700, { time: NOW, host: 'late.example' })] });
  history.gate = null;
  gates[1]();
  await flush();
  assert.equal($('sec-report-records').textContent, '18');
  assert.ok(NOW - history.asked.at(-1).since > 89 * 24 * HOUR - HOUR);
  // Cleared between two parts: nothing read before or after it stays.
  hold();
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '7d').click();
  await flush();
  hold();
  gates[2]();
  await flush();
  emit('update', { records: [], core: { state: 'active' }, historyCleared: true });
  history.gate = null;
  gates[3]();
  await flush();
  assert.equal($('sec-report-records').textContent, '0');
});

test('the parts of a long period are joined once when no drawing falls between them', async () => {
  const total = 2000;
  for (const parts of [1, 10, 100]) {
    const { view, flush, $, history, context } = setup();
    // The records joined by the page's own arrays, whichever way they are split.
    vm.runInContext(`var joined = [];
      // Not Array.prototype: the context's Array is the test's own.
      const arrays = Object.getPrototypeOf([]);
      const { flat } = arrays;
      arrays.flat = function (...args) {
        const all = flat.apply(this, args);
        joined.push(all.length);
        return all;
      };`, context);
    history.records = Array.from({ length: total }, (_, i) => record(i + 1, { time: NOW - HOUR + i }));
    history.split = Array.from({ length: parts - 1 }, (_, i) => total - (i + 1) * (total / parts) + 1);
    view.show(true);
    await flush();
    selectTab($, 'report');
    await flush();
    assert.equal(history.asked.length, parts);
    assert.equal($('sec-report-records').textContent, '2,000');
    assert.deepEqual([...context.joined], parts === 1 ? [] : [total]);
    assert.deepEqual([...view.state.report.records].map((/** @type {any} */ row) => row.id), history.records.map((row) => row.id));
    // Drawing an unchanged Report again joins nothing.
    view.render();
    assert.equal(context.joined.length, parts === 1 ? 0 : 1);
  }
});

// The classes that hide the agent and the process controls of both tabs, as [agents, processes] shown.
const shown = (/** @type {any} */ $) => ['sec-no-agents', 'sec-no-processes'].map((name) => !$('security-view').classList.contains(name));
const agent = { source: { agent: 'claude' } };
const program = { source: { process: 'sync.exe' } };

test('an agent or a process known only from the Report’s history shows its controls in the Live tab, until its last row leaves', async () => {
  const { view, flush, $, data, history, emit, clock } = setup();
  const update = (/** @type {any} */ fields) => emit('update', { records: [], core: { state: 'active' }, ...fields });
  const period = async (/** @type {string} */ value) => {
    selectTab($, 'report');
    $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === value).click();
    await flush();
    selectTab($, 'live');
    await flush();
  };
  data.records = [];
  data.open = [];
  history.records = [record(1, { time: NOW - 20 * 24 * HOUR, ...agent }), record(2, { time: NOW - 23 * HOUR, ...program }), record(3)];
  view.show(true);
  await flush();
  assert.deepEqual(shown($), [false, false], 'nothing is read before the Report opens');
  await period('30d');
  assert.deepEqual(shown($), [true, true]);
  // Another period replaces the history.
  await period('1d');
  assert.deepEqual(shown($), [false, true]);
  // A late record brings the agent, and two hours on the process is older than the period.
  update({ history: [record(4, { time: NOW, ...agent })] });
  await flush();
  assert.deepEqual(shown($), [true, true]);
  clock.now = NOW + 2 * HOUR;
  update({ history: [record(5, { time: clock.now })] });
  await flush();
  assert.deepEqual(shown($), [true, false]);
  update({ historyCleared: true });
  await flush();
  assert.deepEqual(shown($), [false, false]);
  // The Live tab's own rows and its open connections count too, each for itself.
  update({ records: [record(6, program)] });
  await flush();
  assert.deepEqual(shown($), [false, true]);
  update({ open: [connection('1:1', agent)] });
  await flush();
  assert.deepEqual(shown($), [true, true]);
  update({ open: [] });
  await flush();
  assert.deepEqual(shown($), [false, true]);
});

test('the oldest row of a full history takes its agent’s controls along when a new record pushes it out', async () => {
  const { view, flush, $, data, history, emit } = setup();
  data.records = [];
  data.open = [];
  const plain = record(0);
  history.records = Array.from({ length: 1_000_000 }, (_, i) => ({ ...plain, id: i + 1, time: NOW - HOUR }));
  history.records[0] = record(1, { time: NOW - HOUR, ...agent });
  view.show(true);
  await flush();
  selectTab($, 'report');
  await flush();
  selectTab($, 'live');
  await flush();
  assert.deepEqual(shown($), [true, false]);
  emit('update', { records: [], core: { state: 'active' }, history: [record(1_000_001, { time: NOW })] });
  await flush();
  assert.equal(view.state.report.records.length, 1_000_000);
  assert.deepEqual(shown($), [false, false]);
});

test('parts of the history still arriving show their agent in the Live tab before the last one is read', async () => {
  const { view, flush, $, data, history } = setup();
  data.records = [];
  data.open = [];
  history.records = [record(1, program), record(2, agent), record(3)];
  history.split = [3, 2];
  /** @type {(() => void)[]} */
  const gates = [];
  const hold = () => { history.gate = new Promise((resolve) => { gates.push(() => resolve(undefined)); }); };
  view.show(true);
  await flush();
  hold();
  selectTab($, 'report');
  selectTab($, 'live');
  await flush();
  for (const [part, expected] of [[false, false], [true, false], [true, true]].entries()) {
    hold();
    gates[part]();
    await flush();
    assert.deepEqual(shown($), expected, `part ${part + 1}`);
  }
});

test('drawing the Live tab again does not read an unchanged history', async () => {
  // [rows that name an agent, rows that name a process], by index.
  for (const [agents, processes] of [[[], []], [[0], [0]], [[999], []], [[], [999]]]) {
    const { view, flush, $, data, history } = setup();
    data.records = [];
    data.open = [];
    history.records = Array.from({ length: 1000 }, (_, i) => record(i + 1, {
      time: NOW - HOUR + i, source: { agent: agents.includes(i) ? 'claude' : null, process: processes.includes(i) ? 'sync.exe' : null },
    }));
    view.show(true);
    await flush();
    selectTab($, 'report');
    await flush();
    // Replaced whole, as a read does, with rows that count each look at their source.
    let reads = 0;
    view.state.report.records = view.state.report.records.map((/** @type {any} */ row) => {
      const { source, ...rest } = row;
      return Object.defineProperty(rest, 'source', { get: () => { reads++; return source; } });
    });
    selectTab($, 'live');
    await flush();
    const expected = [agents.length > 0, processes.length > 0];
    assert.deepEqual(shown($), expected);
    assert.ok(reads > 0 && reads <= 2000, `the first drawing reads the history, ${reads} looks`);
    reads = 0;
    for (let i = 0; i < 5; i++) view.render();
    assert.equal(reads, 0);
    assert.deepEqual(shown($), expected);
  }
});

test('a batch joins the loaded history without reading it again, up to the limit and the period', async () => {
  const { view, flush, $, data, history, emit, clock } = setup();
  data.records = [];
  data.open = [];
  // The first names an agent and the second a process. The newest number is not on the last
  // record: the clock went back.
  history.records = [
    record(1, { time: NOW - 23 * HOUR, source: { agent: 'claude' } }), record(2, { time: NOW - 22 * HOUR, source: { process: 'sync.exe' } }),
    record(5, { time: NOW - 2 * HOUR }), record(4, { time: NOW - HOUR }),
  ];
  view.show(true);
  selectTab($, 'report');
  await flush();
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '1d').click();
  await flush();
  selectTab($, 'live');
  await flush();
  let reads = 0;
  // Counts each look at the time, number or source of the records loaded so far.
  const watched = () => {
    for (const row of view.state.report.records) {
      for (const [key, value] of Object.entries({ id: row.id, time: row.time, source: row.source })) {
        Object.defineProperty(row, key, { configurable: true, enumerable: true, get: () => { reads++; return value; } });
      }
    }
  };
  const ids = () => Array.from(view.state.report.records, (/** @type {any} */ row) => row.id);
  const batch = async (/** @type {any[]} */ ...rows) => {
    emit('update', { records: [], core: { state: 'active' }, history: rows });
    await flush();
  };
  await batch(record(5, { time: NOW - 2 * HOUR }), record(6, { time: NOW }));
  assert.deepEqual(ids(), [1, 2, 5, 4, 6]);
  watched();
  reads = 0;
  clock.now = NOW + 1000;
  await batch(record(6, { time: NOW }), record(7, { time: NOW + 1000 }));
  view.render();
  assert.equal(reads, 0, 'neither the batch nor the drawing after it reads the history');
  assert.deepEqual(ids(), [1, 2, 5, 4, 6, 7]);
  assert.deepEqual(shown($), [true, true]);
  // Later the records that name an agent, then a process, are older than the period.
  clock.now = NOW + 1.5 * HOUR;
  await batch(record(8, { time: clock.now }));
  assert.deepEqual(ids(), [2, 5, 4, 6, 7, 8]);
  assert.deepEqual(shown($), [false, true]);
  clock.now = NOW + 2.5 * HOUR;
  await batch(record(9, { time: clock.now, source: { agent: 'codex' } }));
  assert.deepEqual(ids(), [5, 4, 6, 7, 8, 9]);
  assert.deepEqual(shown($), [true, false]);
});

test('the senders of records that leave at the history\'s limit leave the controls too', async () => {
  const { view, flush, $, data, history, emit } = setup();
  data.records = [];
  data.open = [];
  const rest = record(0);
  history.records = Array.from({ length: 1_000_000 }, (_, i) => ({ ...rest, id: i + 1, time: NOW - HOUR + i }));
  history.records[0] = record(1, { time: NOW - HOUR, source: { agent: 'claude' } });
  history.records[1] = record(2, { time: NOW - HOUR + 1, source: { process: 'sync.exe' } });
  view.show(true);
  selectTab($, 'report');
  await flush();
  selectTab($, 'live');
  await flush();
  assert.deepEqual(shown($), [true, true]);
  let reads = 0;
  const { source, ...last } = view.state.report.records.at(-1);
  view.state.report.records[999_999] = Object.defineProperty(last, 'source', { get: () => { reads++; return source; } });
  for (const [id, expected] of [[1_000_001, [false, true]], [1_000_002, [false, false]]]) {
    emit('update', { records: [], core: { state: 'active' }, history: [record(/** @type {number} */ (id), { time: NOW })] });
    await flush();
    assert.equal(view.state.report.records.length, 1_000_000);
    assert.equal(view.state.report.records.at(-1).id, id);
    assert.deepEqual(shown($), expected);
    assert.equal(reads, 0, 'the records that stay are not read again');
  }
});

test('a period chosen while older parts are on their way drops what the first read brought', async () => {
  const { view, flush, $, history } = setup();
  history.split = [15, 8];
  view.show(true);
  await flush();
  /** @type {() => void} */
  let open = () => {};
  history.gate = new Promise((resolve) => { open = () => resolve(undefined); });
  selectTab($, 'report');
  await flush();
  $('sec-period').querySelectorAll('button').find((/** @type {any} */ node) => node.value === '1d').click();
  history.gate = null;
  open();
  await flush();
  assert.equal($('sec-report-records').textContent, '4');
});

// The dialog's first preview names the connection and its choices; later ones the rule.
/** @param {any} choice */
function previewFor(choice) {
  const from = { protocol: 'https', host: 'pypi.org', port: 443, source: { kind: 'workload', repository: REPO, worktree: FIX } };
  const options = { scopes: ['worktree', 'repository', 'app'], domain: null, internal: false };
  if (!choice) return { from, options, error: 'Choose what the rule does.' };
  return {
    from, options, notes: [{ code: 'held-allow' }, { code: 'future-only' }],
    rule: {
      id: 'allow-pypi.org', action: choice.action, host: 'pypi.org', ...(choice.protocol === 'this' ? { protocols: ['https'] } : {}),
      ...(choice.port === 'this' ? { ports: [443] } : {}), ...(choice.scope === 'worktree' ? { worktree: FIX } : choice.scope === 'repository' ? { repository: REPO } : {}),
    },
  };
}

/** @param {any} [fields] */
function approval(fields = {}) {
  return {
    id: 'card-1', protocol: 'https', host: 'pypi.org', port: 443, source: { kind: 'workload', repository: REPO, worktree: FIX, environment: 'windows' },
    mode: 'strict', scope: 'worktree', attempts: 2, since: NOW - 22000, expiresAt: NOW + 38000, ...fields,
  };
}

/** @param {any} node @param {string} text */
const buttonNamed = (node, text) => node.querySelectorAll('button').find((/** @type {any} */ item) => item.textContent === text);

test('the status chips show the mode, the rules and what each environment can apply, never Monitor for what it cannot', async () => {
  const { view, flush, $, data, emit } = setup();
  data.status = {
    mode: { app: 'standard', scopes: { strict: 2 } },
    rules: { status: 'trusted', count: 9, problems: 0 },
    environments: [
      { environment: 'app', level: 'enforce', state: 'active', modes: ['strict'], unavailable: [], asks: false, handoff: true },
      { environment: 'windows', level: 'enforce', state: 'active', modes: ['standard', 'strict'], unavailable: [], asks: true, handoff: false },
      { environment: 'wsl:Ubuntu', level: 'observe', state: 'active', modes: ['standard'], unavailable: ['standard'], handoff: false },
      { environment: 'ssh:dev', level: 'none', state: 'active', modes: ['strict'], unavailable: ['strict'], handoff: false },
      { environment: 'macos', level: 'observe', state: 'interrupted', modes: ['standard'], unavailable: ['standard'], handoff: false },
    ],
  };
  view.show(true);
  await flush();
  assert.equal($('sec-status').hidden, false);
  assert.deepEqual(texts($('sec-status').querySelectorAll('.sec-chip')), [
    'Standard · Strict: 2 scopes', '9 rules applied', 'Worktabs itself blocks', 'Windows blocks · Strict asks',
    'WSL · Ubuntu records only · Standard unavailable', 'SSH · dev not covered · Strict unavailable', 'macOS interrupted',
  ]);
  assert.ok($('sec-status').querySelectorAll('.sec-chip')[4].classList.contains('quiet'));
  // Rules waiting for review with nothing trusted: no mode applies, only local services.
  emit('update', { status: { mode: null, rules: { status: 'invalid', count: 0, problems: 2 }, environments: [] } });
  await flush();
  assert.deepEqual(texts($('sec-status').querySelectorAll('.sec-chip')), [
    'Not applied the rules wait for your review', 'Rules 2 problems · only local services are allowed',
  ]);
  emit('update', { status: { mode: { app: 'monitor', scopes: {} }, rules: { status: 'default', count: 0, problems: 0 }, environments: [] } });
  await flush();
  assert.deepEqual(texts($('sec-status').querySelectorAll('.sec-chip')), ['Monitor · no scope set apart', 'No rules default (Monitor)']);
});

test('in Monitor a chip says what is recorded, and an environment that is not covered says only that', async () => {
  const { view, flush, $, data, emit } = setup({ core: 'idle' });
  const environment = (/** @type {string} */ name, /** @type {string} */ level, /** @type {string[]} */ unavailable = []) => ({
    environment: name, level, state: 'active', modes: ['monitor'], unavailable, asks: false, handoff: false });
  data.status = {
    mode: { app: 'monitor', scopes: {} }, rules: { status: 'default', count: 0, problems: 0 },
    environments: [environment('app', 'enforce'), environment('windows', 'none', ['monitor']), environment('wsl:Ubuntu', 'none', ['monitor'])],
  };
  view.show(true);
  await flush();
  assert.deepEqual(texts($('sec-status').querySelectorAll('.sec-chip')).slice(2),
    ['Worktabs itself records (can also block)', 'Windows records from the next tab started', 'WSL · Ubuntu not covered']);
  emit('update', { status: { ...data.status, environments: [{ ...environment('windows', 'observe'), unwatched: true }] } });
  await flush();
  assert.deepEqual(texts($('sec-status').querySelectorAll('.sec-chip')).slice(2), ['Windows records (Monitor) · direct connections not seen']);
  // macOS: what was not tested there says so in Monitor too.
  emit('update', { status: { ...data.status, environments: [{ ...environment('app', 'enforce'), state: 'unverified' }] } });
  await flush();
  const chip = $('sec-status').querySelectorAll('.sec-chip')[2];
  assert.deepEqual(texts([chip]), ['Worktabs itself records (can also block) · unverified']);
  assert.ok(chip.classList.contains('unverified'));
});

test('an approval card per destination: its countdown, the count on the Live tab, and answers that end it', async () => {
  const { view, flush, $, data, emit, clock, actions } = setup();
  data.prompts = [approval()];
  view.show(true);
  await flush();
  const card = $('sec-prompt-list').querySelectorAll('.sec-prompt');
  assert.equal(card.length, 1);
  assert.equal($('sec-prompts').hidden, false);
  assert.match(card[0].textContent, /^PENDINGWaiting for approvalThis worktree is Strict\. The connection is held until you answer\.0:38 left/);
  assert.match(card[0].textContent, /pypi\.org:443https.*api \/ api-fix.*Windows/);
  assert.match(card[0].textContent, /2 connections to this destination are waiting/);
  // The countdown moves without building the card again, so a focused button keeps the focus.
  const allow = buttonNamed(card[0], 'Allow once');
  allow.focus();
  clock.now += 8000;
  await flush();
  assert.match($('sec-prompt-list').textContent, /0:30 left/);
  assert.equal(buttonNamed($('sec-prompt-list'), 'Allow once'), allow);
  // The Report hides the cards; the Live tab counts them.
  selectTab($, 'report');
  await flush();
  assert.equal($('sec-prompts').hidden, true);
  assert.equal($('sec-live-pending').hidden, false);
  assert.equal($('sec-live-pending').textContent, '1');
  selectTab($, 'live');
  await flush();
  // An answer that came too late says so: nothing was allowed.
  actions.answered = 0;
  buttonNamed($('sec-prompt-list'), 'Allow once').click();
  await flush();
  assert.deepEqual(actions.calls, [['answer', 'card-1', 'allowOnce']]);
  assert.equal($('sec-prompts').hidden, true);
  assert.match($('sec-notice').textContent, /already ended, so nothing was allowed/);
  // A new card from the main process; denying it says nothing more.
  emit('update', { prompts: [approval({ id: 'card-2', attempts: 1 })] });
  await flush();
  assert.doesNotMatch($('sec-prompt-list').textContent, /connections to this destination are waiting/);
  buttonNamed($('sec-prompt-list'), 'Deny').click();
  await flush();
  assert.deepEqual(actions.calls.at(-1), ['answer', 'card-2', 'deny']);
  emit('update', { prompts: [] });
  await flush();
  assert.equal($('sec-live-pending').hidden, true);
});

test('every row with a destination offers a rule; refused rows show it, and the Report has it in its last column', async () => {
  const { view, flush, $ } = setup();
  view.show(true);
  await flush();
  const metas = $('sec-feed-body').querySelectorAll('tr.sec-meta-row');
  const links = metas.map((/** @type {any} */ meta) => meta.querySelector('.sec-make')?.textContent || null);
  // Newest first: the handoff, the refused Electron request, Worktabs' own, the refused one, the allowed one.
  assert.deepEqual(links, ['Make a rule…', 'Allow with a scope…', 'Make a rule…', 'Allow with a scope…', 'Make a rule…']);
  assert.ok(metas[1].classList.contains('t-rejected'));
  // Buttons, so the keyboard reaches them while they are faint.
  assert.equal(metas[0].querySelector('.sec-make').tagName.toLowerCase(), 'button');
  selectTab($, 'report');
  await flush();
  const cells = $('sec-table-body').querySelectorAll('td.sec-act');
  assert.ok(cells.length > 0);
  assert.equal(cells.filter((/** @type {any} */ cell) => cell.textContent === 'Allow with a scope…').length, 7);
});

test('the rule dialog previews each choice, saves through the main process and says what happens next', async () => {
  const { view, flush, $, data, actions, document } = setup();
  data.prompts = [approval()];
  view.show(true);
  await flush();
  // From a refused Live row: the main process reads the row; the page only names it.
  const link = $('sec-feed-body').querySelectorAll('.sec-make')[3];
  link.focus();
  link.click();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(actions.calls.slice(0, 2))), [
    ['preview', { live: 2 }, null],
    ['preview', { live: 2 }, { action: 'allow', host: 'exact', protocol: 'this', port: 'this', scope: 'worktree', internal: false }],
  ]);
  assert.equal($('sec-dialog').hidden, false);
  assert.equal($('sec-dialog-title').textContent, 'Allow with a scope');
  assert.equal($('sec-dialog-from').textContent, 'From the Live row: pypi.org:443 · https · api / api-fix');
  assert.match($('sec-dialog-body').textContent, /The rule to saveallow · https:\/\/pypi\.org:443 · worktree api-fix/);
  assert.match($('sec-dialog-body').textContent, /This name or address only/);
  assert.equal($('sec-dialog-save').textContent, 'Save the rule');
  // Each choice asks for a preview again; the focus stays on the same choice in the new controls.
  const all = buttonNamed($('sec-dialog-body'), 'All');
  all.focus();
  all.click();
  await flush();
  assert.notEqual(document.activeElement, all);
  assert.equal(document.activeElement.dataset.choice, 'protocol:all');
  assert.deepEqual(actions.calls.at(-1)[2].protocol, 'all');
  assert.match($('sec-dialog-body').textContent, /allow · \*:\/\/pypi\.org:443/);
  buttonNamed($('sec-dialog-body'), 'Whole app').click();
  await flush();
  assert.match($('sec-dialog-body').textContent, /· whole app/);
  // Escape closes it and gives the focus back.
  $('sec-dialog').dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal($('sec-dialog').hidden, true);
  assert.equal(document.activeElement, link);
  // From the card: saving answers the waiting connections; if they ran out, the page says so.
  actions.save = { saved: true, rule: 'allow-pypi.org', answered: 0 };
  buttonNamed($('sec-prompt-list'), 'Allow with a scope…').click();
  await flush();
  assert.equal($('sec-dialog-from').textContent, 'From the waiting connection: pypi.org:443 · https · api / api-fix');
  assert.equal($('sec-dialog-save').textContent, 'Save the rule and allow');
  assert.match($('sec-dialog-body').textContent, /the connections still waiting go through/);
  buttonNamed($('sec-dialog-body'), 'Deny').click();
  await flush();
  assert.equal($('sec-dialog-save').textContent, 'Save the rule and deny');
  buttonNamed($('sec-dialog-body'), 'Allow').click();
  await flush();
  $('sec-dialog-save').click();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(actions.calls.at(-1).slice(0, 2))), ['save', { prompt: 'card-1' }]);
  assert.equal($('sec-dialog').hidden, true);
  assert.equal($('sec-prompts').hidden, true);
  assert.match($('sec-notice').textContent, /Saved the rule allow-pypi\.org, but the waiting connections had already ended/);
  // A refusal from the main process stays in the dialog, in its words.
  actions.save = { error: 'The rules file changed outside Worktabs. Review it before you add a rule.' };
  $('sec-feed-body').querySelectorAll('.sec-make')[0].click();
  await flush();
  assert.equal($('sec-dialog-title').textContent, 'Make a rule');
  assert.equal(actions.calls.at(-1)[2].action, 'deny');
  $('sec-dialog-save').click();
  await flush();
  assert.equal($('sec-dialog').hidden, false);
  assert.match($('sec-dialog-body').textContent, /changed outside Worktabs/);
  $('sec-dialog-cancel').click();
  assert.equal($('sec-dialog').hidden, true);
  // Only a deny rule offers the parent domain; switching to allow goes back to the exact host.
  actions.preview = (/** @type {any} */ _ref, /** @type {any} */ choice) => {
    const shown = previewFor(choice);
    shown.options.domain = 'npmjs.org';
    if (choice && choice.host === 'domain' && choice.action === 'allow') return { ...shown, rule: undefined, error: 'An allow rule names the exact host only.' };
    if (shown.rule && choice.host === 'domain') shown.rule.host = '*.npmjs.org';
    return shown;
  };
  $('sec-feed-body').querySelectorAll('.sec-make')[0].click();
  await flush();
  assert.equal(buttonNamed($('sec-dialog-body'), '*.npmjs.org').textContent, '*.npmjs.org');
  buttonNamed($('sec-dialog-body'), '*.npmjs.org').click();
  await flush();
  assert.match($('sec-dialog-body').textContent, /deny · https:\/\/\*\.npmjs\.org:443/);
  buttonNamed($('sec-dialog-body'), 'Allow').click();
  await flush();
  assert.equal(actions.calls.at(-1)[2].action, 'allow');
  assert.equal(actions.calls.at(-1)[2].host, 'exact');
  assert.equal(buttonNamed($('sec-dialog-body'), '*.npmjs.org'), undefined);
  assert.match($('sec-dialog-body').textContent, /An allow rule names this host only/);
  assert.match($('sec-dialog-body').textContent, /allow · https:\/\/pypi\.org:443/);
  $('sec-dialog-cancel').click();
  // A row the main process no longer has opens nothing and says why.
  actions.preview = () => ({ error: 'This connection has no destination a rule can name.' });
  $('sec-feed-body').querySelectorAll('.sec-make')[0].click();
  await flush();
  assert.equal($('sec-dialog').hidden, true);
  assert.equal($('sec-notice').textContent, 'This connection has no destination a rule can name.');
});

/** @param {any} document */
const connected = (document) => document.documentElement.contains(document.activeElement);
// A row's rule button by the destination it names, and a card's button by its host and label.
/** @param {any} body @param {string} destination */
const ruleFor = (body, destination) => body.querySelectorAll('.sec-make').find((/** @type {any} */ node) => node.title === `Make a rule for ${destination}`);
/** @param {any} $ @param {string} host @param {string} label */
const answerOn = ($, host, label) => {
  const card = $('sec-prompt-list').querySelectorAll('section').find((/** @type {any} */ node) => node.getAttribute('aria-label') === `Waiting for approval: ${host}:443`);
  return card && buttonNamed(card, label);
};
/** @param {any} document */
const cardOf = (document) => document.activeElement.closest('section')?.getAttribute('aria-label') || null;

test('a focused rule button in a Live row keeps the focus when new connections rebuild the feed', async () => {
  const { view, flush, $, emit, document } = setup();
  view.show(true);
  await flush();
  const link = ruleFor($('sec-feed-body'), 'pastebin.com:443');
  link.focus();
  emit('update', { records: [record(6, { host: 'pypi.org' })] });
  await flush();
  assert.notEqual(document.activeElement, link);
  assert.ok(connected(document));
  assert.equal(document.activeElement, ruleFor($('sec-feed-body'), 'pastebin.com:443'));
  // Focus elsewhere on the page is left where it is.
  $('sec-search').focus();
  emit('update', { records: [record(7)] });
  await flush();
  assert.equal(document.activeElement, $('sec-search'));
});

test('a focused rule button in a Report row keeps the focus when the history adds a record', async () => {
  const { view, flush, $, emit, document, clock } = setup();
  view.show(true);
  await flush();
  selectTab($, 'report');
  await flush();
  const button = ruleFor($('sec-table-body'), 'example.invalid:443');
  button.focus();
  emit('update', { history: [record(100, { time: clock.now - 1000, host: 'new.example' })] });
  await flush();
  assert.notEqual(document.activeElement, button);
  assert.ok(connected(document));
  assert.equal(document.activeElement, ruleFor($('sec-table-body'), 'example.invalid:443'));
});

test('a focused answer stays on its own card when a card is added before it or its count changes', async () => {
  const { view, flush, $, data, emit, document } = setup();
  data.prompts = [approval({ id: 'a' }), approval({ id: 'b', host: 'cdn.example' })];
  view.show(true);
  await flush();
  answerOn($, 'cdn.example', 'Allow once').focus();
  emit('update', { prompts: [approval({ id: 'c', host: 'new.example' }), approval({ id: 'a' }), approval({ id: 'b', host: 'cdn.example' })] });
  await flush();
  assert.ok(connected(document));
  assert.equal(document.activeElement, answerOn($, 'cdn.example', 'Allow once'));
  emit('update', { prompts: [approval({ id: 'c', host: 'new.example' }), approval({ id: 'a' }), approval({ id: 'b', host: 'cdn.example', attempts: 3 })] });
  await flush();
  assert.equal(cardOf(document), 'Waiting for approval: cdn.example:443');
  assert.equal(document.activeElement.textContent, 'Allow once');
});

test('when the focused card is gone, the focus goes to the cards’ region, not to another card’s answer', async () => {
  const { view, flush, $, data, emit, document } = setup();
  data.prompts = [approval({ id: 'a' }), approval({ id: 'b', host: 'cdn.example' })];
  view.show(true);
  await flush();
  answerOn($, 'cdn.example', 'Allow once').focus();
  emit('update', { prompts: [approval({ id: 'a' })] });
  await flush();
  assert.equal(document.activeElement, $('sec-prompts'));
  assert.notEqual(document.activeElement.tagName.toLowerCase(), 'button');
});

test('closing the dialog after its row was rebuilt gives the focus to that row’s new button', async () => {
  const { view, flush, $, emit, document } = setup();
  view.show(true);
  await flush();
  const link = ruleFor($('sec-feed-body'), 'pastebin.com:443');
  link.focus();
  link.click();
  await flush();
  assert.equal($('sec-dialog').hidden, false);
  emit('update', { records: [record(6)] });
  await flush();
  $('sec-dialog').dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.notEqual(document.activeElement, link);
  assert.ok(connected(document));
  assert.equal(document.activeElement, ruleFor($('sec-feed-body'), 'pastebin.com:443'));
});

/** Previews that answer only when a test says so, in any order. @param {any} actions */
function heldPreviews(actions) {
  /** @type {{ choice: any, answer: () => void }[]} */
  const waiting = [];
  actions.preview = (/** @type {any} */ _ref, /** @type {any} */ choice) => new Promise((resolve) => {
    waiting.push({ choice, answer: () => resolve(previewFor(choice)) });
  });
  return waiting;
}
/** @param {any} actions */
const saves = (actions) => actions.calls.filter((/** @type {any} */ call) => call[0] === 'save');

test('Save waits for the preview of the current choices and saves the rule that preview shows', async () => {
  const { view, flush, $, actions } = setup();
  view.show(true);
  await flush();
  ruleFor($('sec-feed-body'), 'pastebin.com:443').click();
  await flush();
  const save = $('sec-dialog-save');
  assert.equal(save.getAttribute('aria-disabled'), 'false');
  const waiting = heldPreviews(actions);
  buttonNamed($('sec-dialog-body'), 'Whole app').click();
  await flush();
  // The worktree rule is still on screen, greyed out; Save is off until the app-wide one comes.
  assert.equal(save.getAttribute('aria-disabled'), 'true');
  assert.equal($('sec-dialog-body').querySelectorAll('.sec-stale').length, 1);
  save.click();
  await flush();
  assert.deepEqual(saves(actions), []);
  waiting[0].answer();
  await flush();
  assert.equal(save.getAttribute('aria-disabled'), 'false');
  assert.equal($('sec-dialog-body').querySelectorAll('.sec-stale').length, 0);
  assert.match($('sec-dialog-body').textContent, /· whole app/);
  save.click();
  await flush();
  const [call] = saves(actions);
  assert.equal(call[2].scope, 'app');
  // The rule shown goes with the save, for the main process to check.
  assert.equal(call[3].worktree, undefined);
  assert.equal(call[3].action, 'allow');
});

test('previews that answer out of order: the one for the last choice is shown and saved', async () => {
  const { view, flush, $, actions } = setup();
  view.show(true);
  await flush();
  ruleFor($('sec-feed-body'), 'pastebin.com:443').click();
  await flush();
  const waiting = heldPreviews(actions);
  buttonNamed($('sec-dialog-body'), 'Repository: api').click();
  buttonNamed($('sec-dialog-body'), 'Whole app').click();
  await flush();
  waiting[1].answer();
  await flush();
  waiting[0].answer();
  await flush();
  assert.match($('sec-dialog-body').textContent, /· whole app/);
  assert.doesNotMatch($('sec-dialog-body').textContent, /repository api/);
  $('sec-dialog-save').click();
  await flush();
  const [call] = saves(actions);
  assert.equal(call[2].scope, 'app');
  assert.equal(call[3].repository, undefined);
});

test('while a rule is saved the choices stay put, and Save keeps the focus when it is turned off', async () => {
  const { view, flush, $, actions, document } = setup();
  view.show(true);
  await flush();
  ruleFor($('sec-feed-body'), 'pastebin.com:443').click();
  await flush();
  /** @type {(value: any) => void} */
  let finish = () => {};
  actions.save = new Promise((resolve) => { finish = resolve; });
  const save = $('sec-dialog-save');
  save.focus();
  save.click();
  await flush();
  assert.equal(save.getAttribute('aria-disabled'), 'true');
  assert.equal(document.activeElement, save);
  const previews = actions.calls.length;
  buttonNamed($('sec-dialog-body'), 'Whole app').click();
  await flush();
  assert.equal(actions.calls.length, previews);
  finish({ error: 'The rules file changed outside Worktabs. Review it before you add a rule.' });
  await flush();
  assert.match($('sec-dialog-body').textContent, /changed outside Worktabs/);
  assert.equal(document.activeElement, save);
  assert.equal(saves(actions)[0][2].scope, 'worktree');
});

test('of two rule buttons pressed in quick succession, the last one opens', async () => {
  const { view, flush, $, actions } = setup();
  view.show(true);
  await flush();
  /** @type {{ ref: any, answer: () => void }[]} */
  const waiting = [];
  actions.preview = (/** @type {any} */ ref, /** @type {any} */ choice) => (choice ? previewFor(choice)
    : new Promise((resolve) => { waiting.push({ ref, answer: () => resolve(previewFor(null)) }); }));
  const [first, second] = $('sec-feed-body').querySelectorAll('.sec-make');
  first.click();
  second.click();
  await flush();
  waiting[1].answer();
  await flush();
  waiting[0].answer();
  await flush();
  assert.equal($('sec-dialog').hidden, false);
  $('sec-dialog-save').click();
  await flush();
  // The rule is made from the second row, though the first row's preview answered last.
  const json = (/** @type {any} */ value) => JSON.stringify(value);
  assert.notEqual(json(waiting[0].ref), json(waiting[1].ref));
  assert.equal(json(saves(actions)[0][1]), json(waiting[1].ref));
});
