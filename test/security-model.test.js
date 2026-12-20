const assert = require('node:assert/strict');
const test = require('node:test');
const model = require('../src/harness-view/security-model');

const HOUR = 60 * 60 * 1000;
const base = new Date(2026, 11, 14, 10, 0, 0).getTime(); // a Monday
let next = 1;
function record(overrides = {}) {
  const { source, ...rest } = overrides;
  return {
    id: next++, time: base, path: 'electron-tabs', outcome: 'ok', action: 'allow', reason: 'default-allow', rule: null, mode: 'standard',
    scope: null, via: null, handoff: null, unresolved: false, level: 'enforce', protocol: 'https', host: 'registry.npmjs.org', port: 443,
    source: { kind: 'workload', repository: 'C:/repos/api', worktree: 'C:/repos/api-fix', environment: 'windows', agent: 'claude', process: null, ...source },
    violation: null, bytesUp: null, bytesDown: null, duration: null, ...rest,
  };
}

test('one set of filters decides totals, charts and rows alike', () => {
  const records = [
    record(),
    record({ outcome: 'rejected', host: 'pastebin.com', reason: 'not-allowed' }),
    record({ source: { repository: 'C:/repos/web', worktree: 'C:/repos/web', agent: 'codex', environment: 'wsl:Ubuntu' }, bytesUp: 100, bytesDown: 2048 }),
    record({ source: { kind: 'app', repository: null, worktree: null, environment: 'app', agent: null }, host: 'open-vsx.org' }),
    record({ outcome: 'handoff', path: 'external-links', handoff: 'browser', host: 'github.com' }),
  ];
  const filters = { ...model.defaultFilters(), repository: 'C:/repos/api' };
  const shown = model.filterRecords(records, filters);
  assert.deepEqual(shown.map((item) => item.host), ['registry.npmjs.org', 'pastebin.com', 'github.com']);
  const sum = model.totals(shown);
  assert.equal(sum.total, 3);
  assert.equal(sum.final, 2);
  assert.deepEqual([sum.counts.ok, sum.counts.rejected, sum.counts.handoff], [1, 1, 1]);
  // Handoffs leave the charts: their end is outside Worktabs.
  const charts = model.charts(shown, { since: base - 6 * 24 * HOUR, until: base + HOUR });
  assert.equal(charts.days.length, 7);
  assert.equal(charts.days.at(-1).total, 2);
  assert.equal(charts.weekdays[0].rejected, 1);
  assert.equal(charts.hours[10].total, 2);
  assert.equal(charts.heatMax, 2);
  // Outcome chips and the text search.
  assert.deepEqual(model.filterRecords(records, { ...model.defaultFilters(), outcomes: ['rejected'] }).map((item) => item.host), ['pastebin.com']);
  assert.deepEqual(model.filterRecords(records, { ...model.defaultFilters(), search: 'NOT-ALLOWED' }).map((item) => item.host), ['pastebin.com']);
  assert.deepEqual(model.filterRecords(records, { ...model.defaultFilters(), destination: ':443' }).length, 5);
  // An app request has no repository: it is listed as none, and the environment filter finds it.
  const options = model.filterOptions(records, model.defaultFilters());
  assert.deepEqual(options.repository, ['C:/repos/api', 'C:/repos/web', '-']);
  assert.deepEqual(model.filterRecords(records, { ...model.defaultFilters(), environment: 'app' }).map((item) => item.host), ['open-vsx.org']);
  // The other selects follow a choice, so no choice leads to an empty view.
  assert.deepEqual(model.filterOptions(records, { ...model.defaultFilters(), agent: 'codex' }).repository, ['C:/repos/web']);
  // Transfer counts only what was measured.
  const all = model.totals(records);
  assert.deepEqual([all.up, all.down, all.unmeasured], [100, 2048, 3]);
});

test('violations, breakdowns and top destinations', () => {
  const records = [
    record({ violation: { reason: 'rule-deny', rule: 'no-pastebin' }, host: 'pastebin.com' }),
    record({ host: 'pastebin.com', outcome: 'rejected' }),
    record({ source: { agent: null } }),
    record({ source: { kind: 'unknown', repository: null, worktree: null, agent: null, environment: 'windows' } }),
  ];
  assert.equal(model.totals(records).violations, 1);
  const { agents, environments } = model.breakdowns(records);
  assert.deepEqual(agents, [{ name: 'claude', total: 2 }, { name: '-', total: 1 }, { name: 'unknown', total: 1 }]);
  assert.deepEqual(environments, [{ name: 'windows', total: 4 }]);
  const top = model.topDestinations(records, 1);
  assert.equal(top.count, 2);
  assert.deepEqual([top.items[0].host, top.items[0].ok, top.items[0].rejected], ['pastebin.com', 1, 1]);
  assert.deepEqual(top.items[0].sources, ['C:/repos/api']);
});

test('a link handed to another app counts by its scheme and never as a host', () => {
  const links = [record({ outcome: 'handoff', handoff: 'app', protocol: 'mailto', host: null, port: null }),
    record({ outcome: 'handoff', handoff: 'app', protocol: 'mailto', host: null, port: null }), record()];
  assert.equal(model.destinationText(links[0]), 'mailto:');
  assert.equal(model.totals(links).hosts, 2);
  assert.deepEqual(model.topDestinations(links).items.map((item) => [item.host, item.total]), [['mailto:', 2], ['registry.npmjs.org', 1]]);
  const filters = { ...model.defaultFilters(), destination: 'mailto' };
  assert.equal(model.filterRecords(links, filters).length, 2);
  assert.equal(model.tablePage(links, { key: 'destination', descending: false }, 0, 10).rows[0].protocol, 'mailto');
});

test('the detail table sorts and pages', () => {
  const records = [record({ time: base, port: 8080 }), record({ time: base + 1, port: 443 }), record({ time: base + 2, port: 22, host: 'a.example' })];
  assert.deepEqual(model.tablePage(records, { key: 'time', descending: true }, 0, 2).rows.map((item) => item.time), [base + 2, base + 1]);
  const destination = model.tablePage(records, { key: 'destination', descending: false }, 1, 2);
  assert.deepEqual([destination.page, destination.pages, destination.from, destination.rows[0].port], [1, 2, 3, 8080]);
  assert.equal(model.tablePage(records, { key: 'time', descending: true }, 9, 2).page, 1);
  assert.equal(model.tablePage([], { key: 'time', descending: true }, 0, 2).from, 0);
});

test('bytes, axes and coverage chips', () => {
  assert.equal(model.formatBytes(null), null);
  assert.deepEqual(model.formatBytes(512), { value: '512', unit: 'B' });
  assert.deepEqual(model.formatBytes(1536), { value: '1.5', unit: 'KB' });
  assert.deepEqual(model.formatBytes(150 * 1024 * 1024), { value: '150', unit: 'MB' });
  assert.deepEqual(model.axis(0), { top: 1, ticks: [0, 1] });
  assert.deepEqual(model.axis(37), { top: 40, ticks: [0, 10, 20, 30, 40] });
  const { chips, handoffs } = model.coverageChips([
    { path: 'electron-app', group: 'pages', environment: 'app', level: 'enforce', state: 'active', effective: 'strict', requested: 'strict', handoff: null },
    { path: 'electron-tabs', group: 'pages', environment: 'app', level: 'enforce', state: 'unverified', effective: 'strict', requested: 'strict', handoff: null },
    { path: 'workloads', group: 'windows', environment: 'windows', level: 'none', state: 'active', effective: 'unavailable', requested: 'strict', handoff: null },
    { path: 'external-links', group: 'browser', environment: 'app', level: 'enforce', state: 'active', effective: 'strict', requested: 'strict', handoff: 'target-visible' },
  ]);
  assert.deepEqual(chips.map((chip) => [chip.group, chip.level, chip.state, chip.unavailable]), [['pages', 'enforce', 'unverified', false], ['windows', 'none', 'active', true]]);
  assert.deepEqual(handoffs.map((item) => item.group), ['browser']);
});
