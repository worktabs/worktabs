'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const model = require('../src/harness-view/security-model');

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
