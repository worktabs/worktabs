// What each environment can do with the outbound rules, apart from the mode the user asked for
// (docs/outbound.md#coverage). A mode is only reported as in effect where it can be applied.

/** @typedef {import('./policy').Mode} Mode */
/**
 * What a path can do for the connections that take it: for example an Electron session, or a
 * mechanism the OS enforces. `observe` sees and records them, but a workload can go around it.
 * `enforce` decides every connection of the workload it covers, so a denied one sends nothing.
 * @typedef {'none' | 'observe' | 'enforce'} Level
 */
/**
 * `active` works and was verified in this combination; `unverified` works but this combination
 * (an OS version, a WSL networking mode) was not tested; `interrupted` stopped working while in
 * use (the component exited, the user revoked a permission).
 * @typedef {'active' | 'unverified' | 'interrupted'} State
 */
/**
 * A way out of one environment: for example Electron's requests, or the connections of an agent
 * in a WSL worktree. `handoff` marks a path that hands connections to another app, such as the
 * system browser or an upstream proxy the user runs: `level` is what Worktabs can do with the
 * hop to that app, and the other app's own connections are outside it. `target-visible` means
 * Worktabs sees the final destination before the hop; `target-unknown` means it does not.
 * @typedef {{ path: string, environment: string, level: Level, state: State, handoff?: 'target-visible' | 'target-unknown' }} Capability
 */
/**
 * @typedef {{
 *   path: string, environment: string, requested: Mode, effective: Mode | 'unavailable',
 *   state: State | 'unsupported', handoff: 'target-visible' | 'target-unknown' | null,
 *   reason: 'covered' | 'not-covered' | 'monitor-only' | 'interrupted' | 'unverified' | 'handoff',
 * }} Protection
 */

const RANK = { none: 0, observe: 1, enforce: 2 };

/**
 * The mode in effect on one path. Monitor needs a path that observes; the other modes block, so
 * they need one that enforces. When the path cannot do what the mode needs, the mode is
 * `unavailable`: never Monitor, which would let traffic through while the user believes it is
 * protected.
 * @param {Mode} mode
 * @param {Capability} capability
 * @returns {Protection}
 */
function protection(mode, { path, environment, level, state, handoff = null }) {
  const base = { path, environment, requested: mode, handoff };
  if (state === 'interrupted') return { ...base, effective: 'unavailable', state, reason: 'interrupted' };
  const needed = mode === 'monitor' ? 'observe' : 'enforce';
  if (RANK[level] < RANK[needed]) {
    return { ...base, effective: 'unavailable', state: 'unsupported', reason: level === 'none' ? 'not-covered' : 'monitor-only' };
  }
  // A handoff is a gap even when the hop is covered: what the other app connects to is not.
  const reason = handoff ? 'handoff' : state === 'unverified' ? 'unverified' : 'covered';
  return { ...base, effective: mode, state, reason };
}

/**
 * The coverage of one launch: the mode on each of its paths, and those where it is not fully
 * in effect.
 * @param {Mode} mode
 * @param {Capability[]} capabilities
 */
function coverageReport(mode, capabilities) {
  const paths = capabilities.map(capability => protection(mode, capability));
  const gaps = paths.filter(item => item.reason !== 'covered');
  return { mode, paths, gaps, complete: gaps.length === 0 };
}

/**
 * Whether a launch may start. A protected mode starts only when every path it would use can
 * apply it; unverified paths and handoffs to other apps start but are shown before starting. To
 * run without protection, the user changes the mode of that scope in Worktabs; Worktabs never
 * does it for them. Monitor
 * blocks nothing, so it starts even where nothing is observed, and says so.
 * @param {ReturnType<typeof coverageReport>} report
 */
function launchCheck(report) {
  const blocked = report.mode !== 'monitor' && report.paths.some(item => item.effective === 'unavailable');
  return { start: !blocked, gaps: report.gaps };
}

module.exports = { coverageReport, launchCheck, protection };
