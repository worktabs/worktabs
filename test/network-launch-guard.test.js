'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLaunchGuard, notStartedError } = require('../src/network/launch-guard');

/** @typedef {{ folder: string, name: string, repo?: string | null }} Tab */
/** @typedef {import('../src/network/coverage').Capability} Capability */

/** @type {Capability[]} */
const NONE = [{ path: 'workloads', environment: 'wsl:Ubuntu', level: 'none', state: 'active' }];
/** @type {Capability[]} */
const OBSERVE = [{ path: 'core-local', environment: 'windows', level: 'observe', state: 'active' }];
/** @type {Capability[]} */
const ENFORCED = [{ path: 'core-local', environment: 'windows', level: 'enforce', state: 'active' }];

/** @param {{ answers?: number[], paths?: Capability[] }} [options] */
function setup({ answers = [], paths = NONE } = {}) {
  /** @type {any[]} */
  const asked = [];
  /** @type {Map<string, any>} */
  const modes = new Map([['C:/repos/api', 'strict']]);
  let current = paths;
  const guard = createLaunchGuard({
    ask: async (options) => { asked.push(options); return { response: answers.shift() ?? 0 }; },
    modeOf: (/** @type {Tab} */ tab) => modes.has(tab.folder) ? modes.get(tab.folder) : 'standard', paths: () => current,
    worktreeOf: (tab) => tab.folder, nameOf: (tab) => tab.name, environmentName: () => 'WSL · Ubuntu',
  });
  return { guard, asked, modes, setPaths: (/** @type {Capability[]} */ next) => { current = next; } };
}

const tab = { folder: 'C:/repos/api', name: 'api' };

test('Standard and Monitor start without asking, also where nothing is covered', async () => {
  const { guard, asked, modes } = setup();
  assert.equal(await guard.check({ folder: 'C:/repos/web', name: 'web' }), true);
  modes.set('C:/repos/api', 'monitor');
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 0);
});

test('while no policy applies, the mode is not known and nothing is asked here', async () => {
  const { guard, asked, modes } = setup();
  modes.set('C:/repos/api', null);
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 0);
});

test('Strict where it cannot apply asks first; not starting is the default and the cancel', async () => {
  const { guard, asked } = setup({ answers: [0] });
  assert.equal(await guard.check(tab), false);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].type, 'warning');
  assert.equal(asked[0].message, 'Start api without Strict protection?');
  assert.match(asked[0].detail, /in WSL · Ubuntu Worktabs cannot stop or hold the connections of its programs/);
  assert.match(asked[0].detail, /• WSL · Ubuntu: not covered \(Strict unavailable\)/);
  assert.match(asked[0].detail, /never lowers the mode by itself/);
  assert.deepEqual(asked[0].buttons, ['Don’t start', 'Start without protection']);
  assert.equal(asked[0].defaultId, 0);
  assert.equal(asked[0].cancelId, 0);
  // Not starting asks again next time.
  await guard.check(tab);
  assert.equal(asked.length, 2);
  const error = notStartedError('api');
  assert.equal(error.retryable, true);
  assert.match(error.message, /^api was not started/);
});

test('a path that only records says so', async () => {
  const { guard, asked } = setup({ paths: OBSERVE, answers: [0] });
  await guard.check(tab);
  assert.match(asked[0].detail, /: records only \(Strict unavailable\)/);
});

test('starting unprotected is remembered for the worktree and mode, and asked again when either changes', async () => {
  const { guard, asked, modes, setPaths } = setup({ answers: [1, 1, 1] });
  const [first, second] = await Promise.all([guard.check(tab), guard.check(tab)]);
  assert.deepEqual([first, second], [true, true]);
  assert.equal(asked.length, 1);
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 1);
  modes.set('C:/repos/api', 'offline');
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 2);
  assert.match(asked[1].message, /Offline/);
  // An interrupted path asks again even after a yes.
  setPaths([{ path: 'core-local', environment: 'windows', level: 'enforce', state: 'interrupted' }]);
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 3);
  assert.match(asked[2].detail, /stopped working/);
});

test('the mode is read only after the tab’s repository lookup ends', async () => {
  /** @type {any[]} */
  const asked = [];
  /** @type {() => void} */
  let finish = () => {};
  const lookup = new Promise((resolve) => { finish = () => resolve(undefined); });
  /** @type {Tab} */
  const scoped = { folder: 'C:/repos/api', name: 'api', repo: null };
  const guard = createLaunchGuard({
    ask: async (options) => { asked.push(options); return { response: 0 }; },
    // The repository's override is Strict; without a repository the app's Standard applies.
    modeOf: (/** @type {Tab} */ item) => item.repo ? 'strict' : 'standard', paths: () => NONE,
    worktreeOf: (item) => item.folder, nameOf: (item) => item.name, environmentName: () => 'Windows', ready: () => lookup,
  });
  const result = guard.check(scoped);
  scoped.repo = 'C:/repos/api';
  finish();
  assert.equal(await result, false);
  assert.equal(asked.length, 1);
  // A failed lookup still decides, with what the tab has.
  const failed = createLaunchGuard({
    ask: async () => ({ response: 0 }), modeOf: () => 'standard', paths: () => NONE, environmentName: () => 'Windows',
    worktreeOf: (/** @type {Tab} */ item) => item.folder, nameOf: (item) => item.name, ready: () => Promise.reject(new Error('git failed')),
  });
  assert.equal(await failed.check({ folder: 'C:/repos/x', name: 'x' }), true);
});

test('a path that blocks starts in Strict without asking, and a failed dialog does not start', async () => {
  const covered = setup({ paths: ENFORCED });
  assert.equal(await covered.guard.check(tab), true);
  assert.equal(covered.asked.length, 0);
  const guard = createLaunchGuard({
    ask: () => Promise.reject(new Error('closed')), modeOf: () => 'strict', paths: () => NONE, environmentName: () => 'Windows',
    worktreeOf: (/** @type {Tab} */ item) => item.folder, nameOf: (item) => item.name,
  });
  assert.equal(await guard.check(tab), false);
});
