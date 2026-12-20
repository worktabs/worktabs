const assert = require('node:assert/strict');
const test = require('node:test');
const { createLaunchGuard, notStartedError } = require('../src/network/launch-guard');

const NONE = [{ path: 'workloads', environment: 'windows', level: 'none', state: 'active' }];
const ENFORCED = [{ path: 'workloads', environment: 'windows', level: 'enforce', state: 'active' }];

function setup({ answers = [], paths = NONE } = {}) {
  const asked = [];
  const modes = new Map([['C:/repos/api', 'strict']]);
  let current = paths;
  const guard = createLaunchGuard({
    ask: async (options) => { asked.push(options); return { response: answers.shift() ?? 1 }; },
    modeOf: (tab) => modes.has(tab.folder) ? modes.get(tab.folder) : 'standard', paths: () => current,
    worktreeOf: (tab) => tab.folder, nameOf: (tab) => tab.name,
  });
  return { guard, asked, modes, setPaths: (next) => { current = next; } };
}

const tab = { folder: 'C:/repos/api', name: 'api' };

test('Standard and Monitor start without asking, also where nothing is covered', async () => {
  const { guard, asked, modes } = setup();
  assert.equal(await guard.check({ folder: 'C:/repos/web', name: 'web' }), true);
  modes.set('C:/repos/api', 'monitor');
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 0);
});

test('while no policy applies (the rules wait for review), a launch where nothing is covered asks first', async () => {
  const { guard, asked, modes } = setup({ answers: [1, 0] });
  modes.set('C:/repos/api', null);
  assert.equal(await guard.check(tab), false);
  assert.match(asked[0].message, /before the outbound rules are reviewed/);
  assert.equal(await guard.check(tab), true);
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 2);
  // Strict for the same worktree is a different answer, asked about on its own.
  modes.set('C:/repos/api', 'strict');
  await guard.check(tab);
  assert.equal(asked.length, 3);
});

test('Strict where it cannot apply asks first, and a refusal does not start the tab', async () => {
  const { guard, asked } = setup({ answers: [1] });
  assert.equal(await guard.check(tab), false);
  assert.equal(asked.length, 1);
  assert.match(asked[0].message, /Start api without Strict protection\?/);
  assert.deepEqual(asked[0].buttons, ['Start without protection', 'Don’t start']);
  // The safe answer is the default and the cancel.
  assert.equal(asked[0].defaultId, 1);
  assert.equal(asked[0].cancelId, 1);
  const error = notStartedError('api');
  assert.equal(error.retryable, true);
});

test('starting unprotected is remembered for the worktree and mode, and asked again when either changes', async () => {
  const { guard, asked, modes, setPaths } = setup({ answers: [0, 0, 0] });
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
  setPaths([{ path: 'workloads', environment: 'windows', level: 'enforce', state: 'interrupted' }]);
  assert.equal(await guard.check(tab), true);
  assert.equal(asked.length, 3);
  assert.match(asked[2].detail, /stopped working/);
});

test('the mode is read only after the tab’s repository lookup ends', async () => {
  const asked = [];
  let finish;
  const lookup = new Promise((resolve) => { finish = resolve; });
  const scoped = { folder: 'C:/repos/api', name: 'api', repo: null };
  const guard = createLaunchGuard({
    ask: async (options) => { asked.push(options); return { response: 1 }; },
    // The repository's override is Strict; without a repository the app's Standard applies.
    modeOf: (item) => item.repo ? 'strict' : 'standard', paths: () => NONE,
    worktreeOf: (item) => item.folder, nameOf: (item) => item.name, ready: () => lookup,
  });
  const result = guard.check(scoped);
  scoped.repo = 'C:/repos/api';
  finish();
  assert.equal(await result, false);
  assert.equal(asked.length, 1);
  // A failed lookup still decides, with what the tab has.
  const failed = createLaunchGuard({ ask: async () => ({ response: 1 }), modeOf: () => 'standard', paths: () => NONE,
    worktreeOf: (item) => item.folder, nameOf: (item) => item.name, ready: () => Promise.reject(new Error('git failed')) });
  assert.equal(await failed.check({ folder: 'C:/repos/x', name: 'x' }), true);
});

test('a covered path starts in Strict without asking, and a failed dialog does not start', async () => {
  const covered = setup({ paths: ENFORCED });
  assert.equal(await covered.guard.check(tab), true);
  assert.equal(covered.asked.length, 0);
  const guard = createLaunchGuard({ ask: () => Promise.reject(new Error('closed')), modeOf: () => 'strict', paths: () => NONE, worktreeOf: (item) => item.folder, nameOf: (item) => item.name });
  assert.equal(await guard.check(tab), false);
});
