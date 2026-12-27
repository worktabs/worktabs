'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const model = require('../src/harness-view/security-model');
const { electronPaths } = require('../src/network/electron-outbound');

const REPO = 'C:\\repos\\api';
const A = 'C:\\repos\\api';
const B = 'C:\\repos\\api-fix';

let ids = 0;
/** @param {object} [fields] */
function row(fields = {}) {
  const { source, ...rest } = /** @type {any} */ (fields);
  return {
    id: ++ids, time: 1000 + ids, outcome: 'ok', reason: 'monitor', rule: null, result: null, protocol: 'https', host: 'registry.npmjs.org', port: 443,
    kind: 'connect', matched: null, bytesUp: 100, bytesDown: 1000,
    source: { kind: 'workload', repository: REPO, worktree: A, environment: 'windows', agent: null, process: null, ...source }, ...rest,
  };
}
/** @param {object} [fields] */
function open(fields = {}) {
  const { source, ...rest } = /** @type {any} */ (fields);
  return {
    key: `1:${++ids}`, since: 0, protocol: 'https', host: 'registry.npmjs.org', port: 443, kind: 'connect', upstream: false,
    up: 10, down: 20, upRate: 1, downRate: 2, pending: false,
    source: { kind: 'workload', repository: REPO, worktree: A, environment: 'windows', agent: null, process: null, ...source }, ...rest,
  };
}

test('two worktrees reach the same host: choosing one shows only its traffic, totals and rejection reasons', () => {
  const rows = [
    row(),
    row({ source: { worktree: B } }),
    row({ outcome: 'rejected', result: 'token_missing', bytesUp: 0, bytesDown: 0 }),
    row({ outcome: 'rejected', reason: 'rule-deny', rule: 'no-npm', result: 'policy_denied', bytesUp: 0, bytesDown: 0, source: { worktree: B } }),
    row({ outcome: 'error', result: 'connect_timeout', bytesUp: 0, bytesDown: 0, source: { worktree: B } }),
  ];
  const active = [open(), open({ source: { worktree: B }, pending: true, up: 5, down: 7, upRate: 3, downRate: 4 })];
  const filters = { ...model.defaultFilters(), worktree: B };
  const shown = model.filterRows(rows, filters);
  assert.deepEqual(shown.map((item) => item.source.worktree), [B, B, B]);
  assert.deepEqual(shown.filter((item) => item.outcome === 'rejected').map((item) => [item.rule, item.result]), [['no-npm', 'policy_denied']]);
  const sum = model.totals(shown, model.filterOpen(active, filters));
  assert.deepEqual(sum.counts, { ok: 1, closed: 0, rejected: 1, error: 1, handoff: 0 });
  assert.deepEqual([sum.up, sum.down, sum.upRate, sum.downRate, sum.active, sum.pending, sum.unmeasured], [105, 1007, 3, 4, 1, 1, 0]);
  // The other worktree has its own.
  const other = model.totals(model.filterRows(rows, { ...filters, worktree: A }), model.filterOpen(active, { ...filters, worktree: A }));
  assert.deepEqual([other.counts.ok, other.counts.rejected, other.up, other.down, other.active], [1, 1, 110, 1020, 1]);
  // Both are offered, whatever the choice.
  assert.deepEqual(model.filterOptions([...rows, ...active], filters).worktree, [A, B]);
});

test('outcome toggles, text search and destination narrow the rows; open connections ignore the toggles', () => {
  const rows = [row(), row({ outcome: 'handoff', host: 'github.com' }), row({ outcome: 'rejected', reason: 'rule-deny', rule: 'paste', host: 'pastebin.com' })];
  const active = [open({ host: 'github.com' })];
  const noHandoff = { ...model.defaultFilters(), outcomes: ['ok', 'closed', 'rejected', 'error'] };
  assert.deepEqual(model.filterRows(rows, noHandoff).map((item) => item.host), ['registry.npmjs.org', 'pastebin.com']);
  assert.equal(model.filterOpen(active, noHandoff).length, 1);
  assert.deepEqual(model.filterRows(rows, { ...model.defaultFilters(), search: 'PASTE' }).map((item) => item.host), ['pastebin.com']);
  assert.deepEqual(model.filterRows(rows, { ...model.defaultFilters(), destination: 'github' }).map((item) => item.host), ['github.com']);
  assert.equal(model.filterOpen(active, { ...model.defaultFilters(), destination: ':443' }).length, 1);
});

test('rows without bytes are counted as not measured, never as 0 B', () => {
  const electron = row({ bytesUp: null, bytesDown: null, source: { kind: 'app', repository: null, worktree: null } });
  const refused = row({ outcome: 'rejected', bytesUp: null, bytesDown: null });
  const only = model.totals([electron, refused], []);
  assert.deepEqual([only.measured, only.unmeasured, only.up], [0, 1, 0]);
  const mixed = model.totals([electron, row()], []);
  assert.deepEqual([mixed.measured, mixed.unmeasured, mixed.up, mixed.down], [1, 1, 100, 1000]);
  // An app request has no repository or worktree: it is "none", listed after the others.
  assert.deepEqual(model.filterOptions([electron, row()], model.defaultFilters()).worktree, [A, model.NONE]);
  assert.equal(model.filterRows([electron, row()], { ...model.defaultFilters(), worktree: model.NONE }).length, 1);
});

test('bytes, durations and destinations are written as the view shows them', () => {
  assert.deepEqual(model.formatBytes(0), { value: '0', unit: 'B' });
  assert.deepEqual(model.formatBytes(1536), { value: '1.5', unit: 'KB' });
  assert.deepEqual(model.formatBytes(200 * 1024 * 1024), { value: '200', unit: 'MB' });
  assert.equal(model.formatBytes(null), null);
  assert.deepEqual([model.formatDuration(12), model.formatDuration(2500), model.formatDuration(185000), model.formatDuration(7260000), model.formatDuration(null)],
    ['12ms', '2.5s', '3m05s', '2h01m', '']);
  assert.equal(model.destinationText({ protocol: 'mailto', host: null, port: null }), 'mailto:');
  assert.equal(model.destinationText({ protocol: 'https', host: 'a.example', port: 443 }), 'a.example:443');
});

test('the Report counts outcomes, destinations and transfer, and leaves HANDOFF out of the charts', () => {
  const day = (/** @type {number} */ d, /** @type {number} */ h) => new Date(2026, 11, d, h, 30).getTime();
  const rows = [
    row({ time: day(14, 9), outcome: 'ok' }), // a Monday
    row({ time: day(14, 9), outcome: 'rejected', host: 'pastebin.com', bytesUp: null, bytesDown: null }),
    row({ time: day(15, 22), outcome: 'error', host: 'example.invalid', bytesUp: 0, bytesDown: 0 }),
    row({ time: day(16, 3), outcome: 'handoff', host: 'github.com', bytesUp: null, bytesDown: null, source: { kind: 'app', repository: null, worktree: null } }),
    row({ time: day(16, 3), outcome: 'ok', host: 'github.com', bytesUp: null, bytesDown: null, source: { kind: 'app', repository: null, worktree: null } }),
    row({ time: day(20, 12), outcome: 'handoff', handoff: 'app', protocol: 'mailto', host: null, port: null, bytesUp: null, bytesDown: null }),
  ];
  const sum = model.reportTotals(rows);
  assert.deepEqual([sum.total, sum.final, sum.hosts, sum.counts.handoff], [6, 4, 5, 2]);
  // Electron rows are not measured; the refused one sent nothing and is not counted either way.
  assert.deepEqual([sum.up, sum.down, sum.measured, sum.unmeasured], [100, 1000, 2, 3]);
  const charts = model.charts(rows, { since: day(14, 0), until: day(20, 23) });
  assert.deepEqual(charts.days.map((item) => [new Date(item.day).getDate(), item.total]), [[14, 2], [15, 1], [16, 1], [17, 0], [18, 0], [19, 0], [20, 0]]);
  assert.deepEqual([charts.hours[9].ok, charts.hours[9].rejected, charts.hours[3].total], [1, 1, 1]);
  assert.deepEqual(charts.weekdays.map((item) => item.total), [2, 1, 1, 0, 0, 0, 0]);
  assert.deepEqual([charts.heat[0][9], charts.heatMax], [2, 2]);
  const top = model.topDestinations(rows, 2);
  assert.equal(top.count, 5);
  assert.deepEqual(top.items.map((item) => [item.host, item.total, item.ok, item.handoff, item.measured]), [
    ['github.com', 2, 1, 1, 0], ['example.invalid', 1, 0, 0, 1],
  ]);
  assert.deepEqual(top.items[0].sources, ['app']);
  const { agents, environments } = model.breakdowns(rows);
  assert.deepEqual([agents, environments], [[{ name: model.NONE, total: 6 }], [{ name: 'windows', total: 6 }]]);
});

test('the detail table sorts by a column and pages, with unmeasured bytes below 0 B', () => {
  const rows = [
    row({ time: 1, host: 'b.example', bytesUp: 0 }),
    row({ time: 3, host: 'a.example', bytesUp: null, bytesDown: null }),
    row({ time: 2, host: 'c.example', bytesUp: 50 }),
  ];
  const hosts = (/** @type {any} */ page) => page.rows.map((/** @type {any} */ item) => item.host);
  assert.deepEqual(hosts(model.tablePage(rows, { key: 'time', descending: true }, 0, 10)), ['a.example', 'c.example', 'b.example']);
  assert.deepEqual(hosts(model.tablePage(rows, { key: 'destination', descending: false }, 0, 10)), ['a.example', 'b.example', 'c.example']);
  assert.deepEqual(hosts(model.tablePage(rows, { key: 'up', descending: true }, 0, 10)), ['c.example', 'b.example', 'a.example']);
  const second = model.tablePage(rows, { key: 'time', descending: true }, 1, 2);
  assert.deepEqual([hosts(second), second.page, second.pages, second.from, second.total], [['b.example'], 1, 2, 3, 3]);
  // A page past the end shows the last one.
  assert.equal(model.tablePage(rows, { key: 'time', descending: true }, 9, 2).page, 1);
  assert.deepEqual(model.axis(4812), { top: 6000, ticks: [0, 2000, 4000, 6000] });
  // Connections are whole: no step is below 1, and an empty chart still has a line.
  assert.deepEqual(model.axis(0), { top: 1, ticks: [0, 1] });
  assert.deepEqual(model.axis(1), { top: 1, ticks: [0, 1] });
  assert.deepEqual(model.axis(2), { top: 2, ticks: [0, 1, 2] });
  assert.deepEqual(model.axis(9), { top: 10, ticks: [0, 2.5, 5, 7.5, 10] });
  assert.deepEqual(model.axis(10.1), { top: 15, ticks: [0, 5, 10, 15] });
  assert.deepEqual(model.axis(1e6), { top: 1e6, ticks: [0, 250000, 500000, 750000, 1e6] });
});

test('connections are told apart by what sent them, and the counts follow the other filters', () => {
  const rows = [
    row(), row({ host: 'github.com' }), row({ path: 'core-local', source: { worktree: B } }),
    row({ path: 'electron-tabs' }), row({ path: 'electron-app', outcome: 'error' }), row({ path: 'external-links', outcome: 'handoff' }),
  ];
  assert.deepEqual(rows.map(model.originOf), ['tools', 'tools', 'tools', 'editor', 'app', 'links']);
  // Every path Electron's part records, so that a new one is not counted as a tool in a tab unnoticed.
  assert.deepEqual(electronPaths('win32').filter((path) => path.level === 'enforce').map((path) => [path.path, model.originOf(path)]), [
    ['electron-app', 'app'], ['electron-tabs', 'editor'], ['electron-header', 'app'], ['electron-github', 'app'], ['external-links', 'links'],
  ]);
  const filters = model.defaultFilters();
  assert.deepEqual(model.originCounts(rows, filters), { all: 6, tools: 3, editor: 1, app: 1, links: 1 });
  // The chosen origin does not change the counts, so the other buttons still say what they would show.
  assert.deepEqual(model.originCounts(rows, { ...filters, origin: 'editor' }), { all: 6, tools: 3, editor: 1, app: 1, links: 1 });
  assert.deepEqual(model.originCounts([...rows, open()], { ...filters, worktree: A, outcomes: ['ok'] }), { all: 4, tools: 3, editor: 1, app: 0, links: 0 });
  assert.equal(model.filterRows(rows, { ...filters, origin: 'tools' }).length, 3);
  assert.equal(model.filterOpen([open()], { ...filters, origin: 'app' }).length, 0, 'only the tools\' open connections are known');
  assert.deepEqual(model.breakdowns(rows).origins, [{ name: 'tools', total: 3 }, { name: 'editor', total: 1 }, { name: 'app', total: 1 }, { name: 'links', total: 1 }]);
});

test('only a connection with nothing to explain is routine', () => {
  const plain = { mode: 'monitor', matched: { action: 'allow', reason: 'default-allow', rule: null } };
  const closed = { ...plain, outcome: 'closed', result: 'client_reset' };
  assert.equal(model.routine(row(plain)), true);
  assert.equal(model.routine(row({ ...plain, path: 'electron-app', bytesUp: null, bytesDown: null })), true, 'Electron does not measure');
  assert.equal(model.routine(row(closed)), true, 'the program had its answer and closed the connection');
  const explained = {
    'completed with nothing received': { ...plain, bytesDown: 0 },
    'closed before anything came back': { ...closed, bytesDown: 0 },
    'closed with nothing sent': { ...closed, bytesUp: 0 },
    'closed by the other side': { ...closed, result: 'upstream_reset' },
    'closed because the rules changed': { ...closed, result: 'policy_changed' },
    'a rule names it': { ...plain, matched: { action: 'allow', reason: 'rule-allow', rule: 'npm' } },
    'the rules would have denied it': { ...plain, matched: { action: 'deny', reason: 'rule-deny', rule: 'no-paste' } },
    'another mode': { ...plain, mode: 'standard' },
    'through a proxy': { ...plain, via: 'upstream-proxy' },
    refused: { ...plain, outcome: 'rejected', result: 'token_missing' },
    failed: { ...plain, outcome: 'error', result: 'dns_error' },
    'no decision kept': { ...plain, matched: null },
  };
  for (const [what, fields] of Object.entries(explained)) assert.equal(model.routine(row(fields)), false, what);
});

test('routine rows of one source and destination within a minute are one group; anything to notice stays alone', () => {
  const plain = { mode: 'monitor', matched: { action: 'allow', reason: 'default-allow', rule: null } };
  const at = (/** @type {number} */ seconds, /** @type {any} */ fields = {}) => row({ ...plain, time: seconds * 1000, ...fields });
  // Newest first, as the feed draws them.
  const rows = [
    at(300, { id: 9 }), at(290, { id: 8, host: 'github.com' }), at(250, { id: 7, outcome: 'closed', result: 'client_reset' }), at(190, { id: 6 }),
    at(129, { id: 5 }), at(128, { id: 4, port: 8443 }), at(127, { id: 3, source: { worktree: B } }), at(126, { id: 2, outcome: 'error', result: 'dns_error' }), at(125, { id: 1, first: true }),
  ];
  assert.deepEqual(model.groupRows(rows).map((group) => group.map((item) => item.id)), [[9, 7, 6], [8], [5], [4], [3], [2], [1]]);
  const joined = model.groupRow([row({ id: 2, bytesUp: 5, bytesDown: 1, duration: 10 }), row({ id: 1, bytesUp: null, bytesDown: null, duration: 90 })]);
  assert.deepEqual([joined.id, joined.bytesUp, joined.bytesDown, joined.duration], [2, 5, 1, 90]);
  assert.equal(model.groupRow([row({ bytesUp: null }), row({ bytesUp: null })]).bytesUp, null, 'not measured is not 0 B');
});
