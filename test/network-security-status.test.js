'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { electronPaths } = require('../src/network/electron-outbound');
const { parsePolicy } = require('../src/network/policy');
const { securityStatus } = require('../src/network/security-status');

const POLICY = /** @type {any} */ (parsePolicy(JSON.stringify({
  version: 1, mode: 'standard',
  scopes: [{ worktree: 'C:/repos/api-fix', mode: 'strict' }, { repository: 'C:/repos/docs', mode: 'strict' }, { worktree: '/home/u/web', mode: 'offline' }],
  rules: [{ id: 'npm', action: 'allow', host: 'registry.npmjs.org' }, { id: 'paste', action: 'deny', host: 'pastebin.com' }],
})).policy);

/** @param {string} worktree @param {string} environment @param {any} level @param {any} [state] */
const tab = (worktree, environment, level, state = 'active') => ({
  environment, source: /** @type {any} */ ({ kind: 'workload', worktree }), capability: { path: 'core-local', environment, level, state },
});

test('the mode chip counts the scopes set apart; the rules chip counts the rules', () => {
  const status = securityStatus({ rules: { status: 'trusted', policy: POLICY, text: '', pending: null }, app: [], tabs: [] });
  assert.deepEqual(status.mode, { app: 'standard', scopes: { strict: 2, offline: 1 } });
  assert.deepEqual(status.rules, { status: 'trusted', count: 2, problems: 0 });
  assert.deepEqual(status.environments, []);
});

test('Worktabs’ own chip comes from its Electron paths; each environment of the tabs has one, with the modes it cannot apply', () => {
  const status = securityStatus({
    rules: { status: 'trusted', policy: POLICY, text: '', pending: null }, app: /** @type {any} */ (electronPaths('win32')),
    tabs: [
      tab('C:/repos/api-fix', 'windows', 'enforce'), tab('C:/repos/other', 'windows', 'enforce', 'unverified'),
      tab('/home/u/web', 'wsl:Ubuntu', 'observe'), tab('/home/u/site', 'wsl:Ubuntu', 'observe'),
      tab('C:/repos/mac', 'macos', 'enforce', 'interrupted'),
    ],
  });
  assert.deepEqual(status.environments, [
    { environment: 'app', level: 'enforce', state: 'active', modes: ['standard'], unavailable: [], asks: false, handoff: false },
    // The core's path can hold a connection, so Strict asks there.
    { environment: 'windows', level: 'enforce', state: 'unverified', modes: ['standard', 'strict'], unavailable: [], asks: true, handoff: false },
    // Records only: Standard and Offline are asked for there, and neither applies.
    { environment: 'wsl:Ubuntu', level: 'observe', state: 'active', modes: ['standard', 'offline'], unavailable: ['standard', 'offline'], asks: false, handoff: false },
    { environment: 'macos', level: 'enforce', state: 'interrupted', modes: ['standard'], unavailable: ['standard'], asks: false, handoff: false },
  ]);
});

test('an environment says when what goes around the core is not seen there', () => {
  const rules = /** @type {any} */ ({ status: 'trusted', policy: POLICY, text: '', pending: null });
  const environments = (/** @type {any[]} */ tabs) => securityStatus({ rules, app: [], tabs }).environments.map((item) => item.unwatched);
  assert.deepEqual(environments([{ ...tab('C:/a', 'windows', 'observe'), watched: true }, { ...tab('C:/b', 'windows', 'observe'), watched: false }]), [true]);
  assert.deepEqual(environments([{ ...tab('C:/a', 'windows', 'observe'), watched: true }]), [undefined]);
  // Where nothing is recorded, or it stopped, the chip already says so.
  assert.deepEqual(environments([{ ...tab('C:/a', 'windows', 'none'), watched: false }, { ...tab('C:/b', 'macos', 'observe', 'interrupted'), watched: false }]), [undefined, undefined]);
});

test('with no trusted rules, no mode applies and the problems of the file are counted', () => {
  const status = securityStatus({
    rules: { status: 'invalid', policy: null, text: null, pending: { status: 'invalid', digest: 'x', errors: [{ path: 'a', message: 'b' }, { path: 'c', message: 'd' }] } },
    app: [], tabs: [tab('C:/repos/api-fix', 'windows', 'none')],
  });
  assert.equal(status.mode, null);
  assert.deepEqual(status.rules, { status: 'invalid', count: 0, problems: 2 });
  assert.deepEqual(status.environments[0].modes, []);
  assert.equal(status.environments[0].level, 'none');
});

test('in Strict, Worktabs’ own chip blocks but never asks: Electron cannot hold a request', () => {
  const strict = /** @type {any} */ (parsePolicy(JSON.stringify({ version: 1, mode: 'strict' })).policy);
  const status = securityStatus({
    rules: { status: 'trusted', policy: strict, text: '', pending: null }, app: /** @type {any} */ (electronPaths('win32')),
    tabs: [tab('C:/repos/api-fix', 'windows', 'enforce'), tab('/home/u/web', 'wsl:Ubuntu', 'observe')],
  });
  assert.deepEqual(status.environments.map((item) => [item.environment, item.modes, item.asks]), [
    ['app', ['strict'], false], ['windows', ['strict'], true], ['wsl:Ubuntu', ['strict'], false],
  ]);
});
