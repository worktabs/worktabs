// @ts-check
'use strict';

// The status chips at the top of the Security view (docs/outbound.md#status): the mode the rules
// ask for, the state of the rules file, and what each environment can apply of it (coverage.js).
// An environment that cannot apply a mode its tabs ask for says so: the mode is unavailable
// there, never shown as Monitor.
// Testable without Electron.

const { protection } = require('./coverage');
const { modeOf } = require('./policy');

/** @typedef {import('./coverage').Capability} Capability */
/** @typedef {import('./coverage').Level} Level */
/** @typedef {import('./policy').Mode} Mode */
/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./rules-store').RulesState} RulesState */
/**
 * A tab, for the chips: where its programs run, its source for the rules, and what its way out
 * can do. `watched` is false when connections around that way out are not seen.
 * @typedef {{ environment: string, source: Source, capability: Capability, watched?: boolean }} StatusTab
 */
/**
 * One chip. `modes` are the modes asked for there, strictest last; `unavailable` those it cannot
 * apply. `asks`: Strict is asked for there and a path can hold a connection for an answer;
 * Electron's cannot, so Worktabs' own chip never asks. `app` is Worktabs' own requests through
 * Electron. `unwatched`: a tab there is recorded, but not what goes around the core.
 * @typedef {{ environment: string, level: Level, state: 'active' | 'unverified' | 'interrupted',
 *   modes: Mode[], unavailable: Mode[], asks: boolean, handoff: boolean, unwatched?: boolean }} EnvironmentStatus
 */
/**
 * @typedef {{
 *   mode: { app: Mode, scopes: Partial<Record<Mode, number>> } | null,
 *   rules: { status: RulesState['status'], count: number, problems: number },
 *   environments: EnvironmentStatus[],
 * }} SecurityStatus
 */

const ORDER = ['monitor', 'standard', 'strict', 'offline'];
const RANK = { none: 0, observe: 1, enforce: 2 };
const STATES = ['active', 'unverified', 'interrupted'];

/**
 * @param {{ rules: RulesState, app: Capability[], tabs: StatusTab[] }} input
 * `app`: Worktabs' own paths (electron-outbound.js electronPaths); those through Electron make the
 * app's chip. The tabs' chips come from `tabs`, one per environment.
 * @returns {SecurityStatus}
 */
function securityStatus({ rules, app, tabs }) {
  const policy = rules.policy;
  /** @type {Partial<Record<Mode, number>>} */
  const scopes = {};
  for (const entry of policy ? policy.scopes : []) scopes[entry.mode] = (scopes[entry.mode] || 0) + 1;
  /** @type {EnvironmentStatus[]} */
  const environments = [];
  // Electron's own paths: Node's HTTP and the commands the app runs are not covered, which the
  // view says in the chip's tooltip rather than hiding what Electron enforces.
  const electron = app.filter((item) => item.environment === 'app' && item.path.startsWith('electron-'));
  if (electron.length) environments.push(chip('app', electron, policy ? [policy.mode] : []));
  /** @type {Map<string, StatusTab[]>} */
  const groups = new Map();
  for (const tab of tabs) groups.set(tab.environment, [...(groups.get(tab.environment) || []), tab]);
  for (const [environment, members] of groups) {
    const modes = policy ? members.map((tab) => modeOf(policy, tab.source)) : [];
    const unwatched = members.some((tab) => tab.watched === false && tab.capability.level !== 'none' && tab.capability.state !== 'interrupted');
    environments.push({ ...chip(environment, members.map((tab) => tab.capability), modes), ...(unwatched ? { unwatched } : {}) });
  }
  return {
    mode: policy ? { app: policy.mode, scopes } : null,
    rules: {
      status: rules.status, count: policy ? policy.rules.length : 0,
      problems: rules.pending && rules.pending.status === 'invalid' ? rules.pending.errors.length : 0,
    },
    environments,
  };
}

/**
 * One environment's chip: its weakest path, its worst state, and the modes asked there that one
 * of its paths cannot apply.
 * @param {string} environment
 * @param {Capability[]} paths
 * @param {Mode[]} asked
 * @returns {EnvironmentStatus}
 */
function chip(environment, paths, asked) {
  const level = paths.reduce((low, item) => RANK[item.level] < RANK[low] ? item.level : low, /** @type {Level} */ ('enforce'));
  const state = paths.reduce((worst, item) => STATES.indexOf(item.state) > STATES.indexOf(worst) ? item.state : worst,
    /** @type {EnvironmentStatus['state']} */ ('active'));
  const modes = ORDER.filter((mode) => asked.includes(/** @type {Mode} */ (mode)));
  const unavailable = modes.filter((mode) => paths.some((item) => protection(/** @type {Mode} */ (mode), item).effective === 'unavailable'));
  return {
    environment, level, state, modes: /** @type {Mode[]} */ (modes), unavailable: /** @type {Mode[]} */ (unavailable),
    asks: modes.includes('strict') && !unavailable.includes('strict') && paths.some((item) => !item.path.startsWith('electron-')),
    handoff: paths.some((item) => Boolean(item.handoff)),
  };
}

module.exports = { securityStatus };
