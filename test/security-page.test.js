const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');

const VOID = new Set(['input', 'br', 'img', 'path', 'circle', 'meta', 'link']);

// Builds the Security view's markup from index.html into the fake DOM, so the page's ids and
// the script's lookups are checked against each other.
function buildView(document) {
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
  for (const id of ['security', 'security-pending']) {
    const element = document.createElement(id === 'security' ? 'button' : 'b');
    element.setAttribute('id', id);
    document.body.append(element);
  }
}

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();
const REPO = 'C:\\repos\\api';
const TREE = 'C:\\repos\\api-fix';

function record(id, overrides = {}) {
  const { source, ...rest } = overrides;
  return {
    id, time: NOW - id * 1000, path: 'electron-tabs', outcome: 'ok', action: 'allow', reason: 'default-allow', rule: null, mode: 'strict',
    scope: null, via: null, handoff: null, unresolved: false, level: 'enforce', protocol: 'https', host: 'registry.npmjs.org', port: 443,
    source: { kind: 'workload', repository: REPO, worktree: TREE, environment: 'windows', agent: 'claude', process: null, ...source },
    violation: null, bytesUp: null, bytesDown: null, duration: 120, ...rest,
  };
}

function setup() {
  const document = new Document();
  buildView(document);
  const calls = [];
  // Objects from the page's realm, as plain ones of this realm.
  const log = (...entry) => calls.push(JSON.parse(JSON.stringify(entry)));
  const listeners = [];
  const prompt = { id: 'p1', path: 'electron-tabs', protocol: 'https', host: 'api.example.com', port: 443, source: { kind: 'workload', repository: REPO, worktree: TREE },
    reason: 'not-allowed', attempts: 2, since: NOW - 10000, expiresAt: NOW + 110000 };
  const data = {
    records: [record(1), record(2, { outcome: 'rejected', host: 'pastebin.com', reason: 'not-allowed' }),
      record(3, { source: { repository: 'C:\\repos\\web', worktree: 'C:\\repos\\web', environment: 'wsl:Ubuntu', agent: 'codex' } })],
    open: [1], prompts: [prompt],
    coverage: { mode: 'strict', paths: [
      { path: 'electron-tabs', group: 'pages', environment: 'app', level: 'enforce', state: 'active', requested: 'strict', effective: 'strict', handoff: null },
      { path: 'workloads', group: 'windows', environment: 'windows', level: 'none', state: 'active', requested: 'strict', effective: 'unavailable', handoff: null },
    ] },
    policy: { mode: 'strict', status: 'trusted', rules: 2, scopes: 0, pending: false },
  };
  data.active = [data.records[0]];
  const host = {
    securityGet: async () => data,
    securityHistory: async (range) => { log('history', range); return data.records; },
    securityRespond: async (id, answer) => { log('respond', id, answer); return true; },
    securityDraft: async (ref) => { log('draft', ref); return { from: { protocol: 'https', host: 'pastebin.com', port: 443, source: data.records[1].source }, options: { scopes: ['worktree', 'repository', 'app'], domain: null, internal: false } }; },
    securityPreview: async (ref, choice) => { log('preview', ref, choice); return { rule: { id: 'allow-pastebin.com', action: choice.action, host: 'pastebin.com', protocols: ['https'], ports: [443], worktree: TREE }, notes: [{ code: 'future-only' }] }; },
    securitySave: async (ref, choice) => { log('save', ref, choice); return { ok: true }; },
    securityClearHistory: async () => { log('clear'); return true; },
    onSecurity: (fn) => listeners.push(fn),
  };
  const timers = [];
  const context = vm.createContext({
    document, Intl, Math, Date, Object, String, Number, Array, Map, Set, Boolean, JSON, Promise,
    pageLanguage: 'en', t: (text, args = {}) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]),
    module: undefined,
  });
  for (const file of ['security-model.js', 'security.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view', file), 'utf8'), context, { filename: file });
  }
  const view = context.createSecurityView({ host, schedule: (fn) => { timers.push(fn); return timers.length; }, now: () => NOW });
  const emit = (type, payload) => { for (const fn of listeners) fn(type, payload); };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    // Renders that waited, once: the countdown's tick schedules itself again.
    for (const fn of timers.splice(0)) fn();
  };
  const $ = (id) => document.getElementById(id);
  return { document, view, calls, emit, flush, $, data, timers };
}

const texts = (nodes) => nodes.map((node) => node.textContent);

test('opening the view shows the feed, the approval waiting and the coverage', async () => {
  const { view, flush, $ } = setup();
  view.show(true);
  await flush();
  assert.equal($('security-view').hidden, false);
  const rows = $('sec-feed-body').querySelectorAll('tr.sec-row');
  assert.equal(rows.length, 3);
  assert.deepEqual(texts($('sec-feed-body').querySelectorAll('.sec-badge')), ['OK', 'REJECTED', 'OK']);
  assert.ok(rows[1].classList.contains('t-rejected'));
  // The approval: its destination, the time left and three answers.
  const card = $('sec-prompts').querySelector('.sec-prompt');
  assert.equal($('sec-prompts').hidden, false);
  assert.match(card.textContent, /api\.example\.com:443/);
  assert.match(card.querySelector('.sec-timer').textContent, /1:50 left/);
  assert.deepEqual(texts(card.querySelectorAll('button')), ['Deny', 'Allow once', 'Allow with a scope…']);
  assert.equal($('security-pending').textContent, '1');
  assert.equal($('security-pending').hidden, false);
  // Coverage: Worktabs' pages block; the tabs on Windows are not covered and Strict is unavailable.
  assert.deepEqual(texts($('sec-coverage-list').querySelectorAll('.sec-cov b')), ['Worktabs pages', 'Windows']);
  assert.match($('sec-coverage-list').querySelectorAll('.sec-cov')[1].textContent, /not covered.*Strict unavailable/);
  assert.equal($('sec-mode-name').textContent, 'Strict');
  assert.equal($('sec-active-list').querySelectorAll('li').length, 1);
});

test('answers and rules name only the prompt or the record', async () => {
  const { view, flush, $, calls, document } = setup();
  view.show(true);
  await flush();
  const card = $('sec-prompts').querySelector('.sec-prompt');
  card.querySelectorAll('button')[1].click();
  assert.deepEqual(calls.at(-1), ['respond', 'p1', 'allow-once']);
  // The rule button of the rejected row opens the dialog with a preview.
  const rejected = $('sec-feed-body').querySelectorAll('.sec-act')[1];
  rejected.click();
  await flush();
  assert.deepEqual(calls.find(([what]) => what === 'draft'), ['draft', { record: 2 }]);
  assert.equal($('sec-dialog').hidden, false);
  assert.match($('sec-dialog-body').querySelector('.sec-preview code').textContent, /allow · https:\/\/pastebin\.com:443 · worktree api-fix/);
  assert.match($('sec-dialog-body').textContent, /Nothing is sent again/);
  // Choosing the repository scope previews again.
  const scope = $('sec-dialog-body').querySelectorAll('.sec-seg')[4];
  scope.querySelectorAll('button')[1].click();
  await flush();
  assert.deepEqual(calls.at(-1)[2].scope, 'repository');
  $('sec-dialog-save').click();
  await flush();
  assert.deepEqual(calls.at(-1), ['save', { record: 2 }, { action: 'allow', host: 'exact', protocol: 'this', port: 'this', scope: 'repository', internal: false }]);
  assert.equal($('sec-dialog').hidden, true);
  // Escape closes the dialog without reaching the view's own Escape (which closes the view).
  rejected.click();
  await flush();
  let reached = false;
  document.addEventListener('keydown', () => { reached = true; });
  const event = { type: 'keydown', key: 'Escape' };
  $('sec-dialog').dispatchEvent(event);
  assert.equal($('sec-dialog').hidden, true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(reached, false);
});

test('a link handed to another app shows its scheme alone, with no rule button', async () => {
  const { view, flush, $, emit, data } = setup();
  view.show(true);
  await flush();
  const link = record(8, { time: NOW, outcome: 'handoff', handoff: 'app', protocol: 'mailto', host: null, port: null });
  data.records.push(link);
  emit('add', { record: link, open: false });
  await flush();
  const row = $('sec-feed-body').querySelectorAll('tr.sec-row')[0];
  assert.equal(row.querySelector('.sec-dest').textContent, 'mailto:');
  const meta = $('sec-feed-body').querySelectorAll('tr.sec-meta-row')[0];
  assert.match(meta.textContent, /Handed to another app by its scheme/);
  assert.equal(meta.querySelectorAll('.sec-act').length, 0);
  $('sec-tabs').querySelectorAll('button')[1].click();
  await flush();
  const cell = $('sec-table-body').querySelectorAll('tr')[0];
  assert.equal(cell.querySelector('.sec-dest').textContent, 'mailto:');
  assert.equal(cell.querySelectorAll('.sec-act').length, 0);
});

test('the countdown keeps the approval buttons, and open connections outlive the feed', async () => {
  const { view, flush, $, document, emit } = setup();
  view.show(true);
  await flush();
  const allowOnce = $('sec-prompts').querySelectorAll('button')[1];
  allowOnce.focus();
  // A countdown tick and a new feed record leave the focused button in place.
  await flush();
  emit('add', { record: record(7, { time: NOW }), open: false });
  await flush();
  assert.equal($('sec-prompts').querySelectorAll('button')[1], allowOnce);
  assert.equal(document.activeElement, allowOnce);
  // Clearing the feed keeps the open connection listed and counted.
  $('sec-clear-feed').click();
  await flush();
  assert.equal($('sec-feed-body').querySelectorAll('tr.sec-row').length, 0);
  assert.equal($('sec-active-list').querySelectorAll('li').length, 1);
  assert.match($('sec-live-active').textContent, /1/);
  emit('update', { record: { ...record(1), outcome: 'ok' }, open: false });
  await flush();
  assert.match($('sec-active-list').textContent, /No open connections/);
});

test('filters apply to the feed and to the report, and the report reads its period', async () => {
  const { view, flush, $, calls, emit } = setup();
  view.show(true);
  await flush();
  const repository = $('sec-filter-repository');
  assert.deepEqual(repository.querySelectorAll('option').map((option) => option.value), ['', 'C:\\repos\\api', 'C:\\repos\\web']);
  repository.value = 'C:\\repos\\web';
  repository.dispatchEvent({ type: 'change', target: repository });
  await flush();
  assert.equal($('sec-feed-body').querySelectorAll('tr.sec-row').length, 1);
  $('sec-tabs').querySelectorAll('button')[1].click();
  await flush();
  const history = calls.find(([what]) => what === 'history');
  assert.equal(history[1].until, NOW);
  assert.equal(history[1].since, NOW - 7 * 24 * 60 * 60 * 1000);
  assert.equal($('sec-report').hidden, false);
  assert.equal($('sec-live').hidden, true);
  assert.equal($('sec-table-body').querySelectorAll('tr').length, 1);
  assert.match($('sec-report-total').textContent, /1/);
  // A live record arrives while the report is open and passes the filters.
  emit('add', { record: { ...view.state.live.get(3), id: 9, time: NOW }, open: false });
  await flush();
  assert.equal($('sec-table-body').querySelectorAll('tr').length, 2);
  // One after the report's period waits for the next read.
  emit('add', { record: { ...view.state.live.get(3), id: 10, time: NOW + 1 }, open: false });
  await flush();
  assert.equal($('sec-table-body').querySelectorAll('tr').length, 2);
  $('sec-filter-reset').click();
  await flush();
  assert.equal($('sec-table-body').querySelectorAll('tr').length, 4);
  // The page's CSP (style-src 'self') drops style attributes: sizes go through the CSSOM.
  const styled = (node) => [node, ...node.children.filter((child) => child.children).flatMap(styled)].filter((item) => item.attributes && 'style' in item.attributes);
  assert.deepEqual(styled($('security-view')).map((node) => node.localName), []);
  // Sorting by destination puts pastebin.com before registry.npmjs.org ascending.
  const destination = $('sec-table').querySelector('th[data-sort="destination"]').querySelector('button');
  destination.click();
  await flush();
  assert.match($('sec-table-body').querySelectorAll('tr')[0].textContent, /pastebin\.com/);
});

test('the Security button counts approvals while the view is closed, and history clears through main', async () => {
  const { view, flush, $, emit, calls } = setup();
  emit('prompts', [{ id: 'a' }, { id: 'b' }]);
  assert.equal($('security-pending').textContent, '2');
  assert.equal($('security-pending').hidden, false);
  emit('prompts', []);
  assert.equal($('security-pending').hidden, true);
  view.show(true);
  await flush();
  $('sec-tabs').querySelectorAll('button')[1].click();
  await flush();
  $('sec-clear-history').click();
  assert.deepEqual(calls.at(-1), ['clear']);
  emit('clear', null);
  await flush();
  assert.equal(view.state.live.size, 0);
  assert.match($('sec-table-body').textContent, /No connections in this period/);
});
