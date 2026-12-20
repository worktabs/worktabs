const assert = require('node:assert/strict');
const test = require('node:test');
const { coverageReport, launchCheck, protection } = require('../src/network/coverage');

const electron = { path: 'electron', environment: 'app', level: 'enforce', state: 'active' };
const watcher = { path: 'terminal', environment: 'wsl', level: 'observe', state: 'active' };
const none = { path: 'agent', environment: 'ssh', level: 'none', state: 'active' };

test('a mode is in effect only where the path can apply it, and is never downgraded to Monitor', () => {
  assert.deepEqual(protection('strict', electron), { path: 'electron', environment: 'app', requested: 'strict', handoff: null, effective: 'strict', state: 'active', reason: 'covered' });
  assert.deepEqual(protection('monitor', watcher), { path: 'terminal', environment: 'wsl', requested: 'monitor', handoff: null, effective: 'monitor', state: 'active', reason: 'covered' });
  for (const mode of ['standard', 'strict', 'offline']) {
    const result = protection(mode, watcher);
    assert.equal(result.effective, 'unavailable', mode);
    assert.equal(result.reason, 'monitor-only', mode);
    assert.equal(result.state, 'unsupported', mode);
  }
  assert.equal(protection('monitor', none).reason, 'not-covered');
  assert.equal(protection('monitor', none).effective, 'unavailable');
});

test('interrupted and unverified paths are reported as such', () => {
  const stopped = protection('strict', { ...electron, state: 'interrupted' });
  assert.equal(stopped.effective, 'unavailable');
  assert.equal(stopped.reason, 'interrupted');
  assert.equal(protection('monitor', { ...watcher, state: 'interrupted' }).effective, 'unavailable');
  const untested = protection('offline', { ...electron, environment: 'wsl-nat', state: 'unverified' });
  assert.equal(untested.effective, 'offline');
  assert.equal(untested.reason, 'unverified');
});

test('a protected launch starts only when every path applies the mode', () => {
  const full = coverageReport('strict', [electron]);
  assert.equal(full.complete, true);
  assert.deepEqual(launchCheck(full), { start: true, gaps: [] });
  const partial = coverageReport('strict', [electron, watcher]);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.gaps.map(gap => gap.path), ['terminal']);
  assert.equal(launchCheck(partial).start, false);
  const untested = coverageReport('offline', [{ ...electron, state: 'unverified' }]);
  assert.equal(launchCheck(untested).start, true);
  assert.equal(untested.gaps.length, 1);
  // Monitor blocks nothing, so it starts, and still reports what it cannot see.
  const watch = coverageReport('monitor', [electron, none]);
  assert.equal(launchCheck(watch).start, true);
  assert.deepEqual(launchCheck(watch).gaps.map(gap => gap.reason), ['not-covered']);
});

test('a handoff to another app is reported as a gap, without stopping the launch', () => {
  // A workload's traffic to the user's own upstream proxy: Worktabs decides the hop, and the
  // proxy app makes the real connections.
  const upstream = { path: 'terminal', environment: 'wsl', level: 'enforce', state: 'active', handoff: 'target-unknown' };
  const result = protection('strict', upstream);
  assert.equal(result.effective, 'strict');
  assert.equal(result.reason, 'handoff');
  assert.equal(result.handoff, 'target-unknown');
  const report = coverageReport('strict', [electron, upstream, { ...upstream, path: 'browser', handoff: 'target-visible' }]);
  assert.equal(report.complete, false);
  assert.deepEqual(report.gaps.map(gap => gap.handoff), ['target-unknown', 'target-visible']);
  assert.equal(launchCheck(report).start, true);
  // The hop itself still needs a path that can apply the mode.
  assert.equal(protection('strict', { ...upstream, level: 'observe' }).effective, 'unavailable');
});
