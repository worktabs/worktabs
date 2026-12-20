// @ts-check
'use strict';

// Outbound recording for local tabs (docs/outbound.md#the-core): runs the Rust core while a tab
// needs it, gives each launch of a tab a scope (a loopback listener and a token) and the proxy
// variables that point at it, restarts the core with the same ports and tokens if it exits, and
// turns the connections it reports into activity events. It records and blocks nothing.
// Off unless the user turns it on; with it off, open() returns null and nothing is started.
// Testable without Electron: the process, timers and port holder are passed in.

const crypto = require('crypto');
const net = require('net');
const { CoreProcess } = require('./core-process');

/** @typedef {InstanceType<typeof CoreProcess>} Core */
const { proxyEnv, readUpstream, upstreamLabel } = require('./core-env');
const { parseDestination } = require('./destinations');
const { evaluate } = require('./policy');

/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./policy').Policy} Policy */
/** @typedef {import('./core-env').UpstreamProblem} UpstreamProblem */
/** @typedef {import('./coverage').Capability} Capability */
/**
 * @typedef {{ name: string, token: string, port: number, upstream: string | null, source: Source, tabId: string }} Scope
 * @typedef {{ close: () => Promise<void> }} Hold
 * @typedef {'off' | 'idle' | 'active' | 'interrupted'} State
 * @typedef {{ from: number, to: number, reason: string, moved: number }} Gap
 * Why a tab started with or without the core's variables, for the coverage report.
 * @typedef {'recording' | 'off' | 'platform' | 'core-unavailable' | UpstreamProblem} TabReason
 */

const PATH = 'core-local';
// Restarts wait 0.5 s, then twice as long after each failed start, up to 30 s.
const FIRST_DELAY = 500;
const MAX_DELAY = 30_000;
// Scopes whose tab has gone, kept so a connection that ends after its tab still has a source.
const ENDED_KEPT = 200;
const GAPS_KEPT = 20;

/**
 * Holds a port while the core is down: every connection is reset at once, so a tool fails fast
 * instead of waiting out a refused connect (seconds on Windows), and no other process can take
 * the port the tabs point at before the core binds it again. A reset leaves no TIME_WAIT behind
 * to keep the core from binding.
 * @param {number} port
 * @returns {Promise<Hold | null>}
 */
function holdPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.resetAndDestroy());
    server.once('error', () => resolve(null));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      resolve({ close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

/**
 * The protocol a rule would name for a connection: plain HTTP is `http`; a tunnel is judged by
 * its port, since the core never looks inside it (`https` on 443, `http` on 80, else `tcp`).
 * @param {string} method
 * @param {number} port
 */
function protocolOf(method, port) {
  if (method === 'HTTP') return 'http';
  return port === 443 ? 'https' : port === 80 ? 'http' : 'tcp';
}

const KINDS = /** @type {Record<string, string>} */ ({ CONNECT: 'connect', HTTP: 'http', SOCKS5: 'socks' });

/**
 * The decision on a path that only records: allowed (`monitor`), whatever mode the rules ask
 * for, with what the rules in that mode would have done in `matched`. Strict's prompt counts as
 * a denial there, since nothing could have asked. No approval is offered or used.
 * @param {Policy | null} policy
 * @param {import('./policy').Request} request
 * @param {string[]} hostAddresses
 * @returns {import('./policy').Decision}
 */
function monitorDecision(policy, request, hostAddresses) {
  const real = evaluate(policy, request, { hostAddresses });
  if (!policy || real.reason === 'monitor' || real.reason === 'invalid-request') return real;
  return {
    ...real, action: 'allow', reason: 'monitor',
    matched: { action: real.action === 'allow' ? 'allow' : 'deny', reason: real.reason, rule: real.rule },
  };
}

/**
 * @param {{
 *   exe: string, enabled: () => boolean, activity?: ReturnType<typeof import('./activity').createActivity>,
 *   rules?: () => Policy | null, hostAddresses?: () => string[], log?: (line: string) => void,
 *   spawn?: typeof import('child_process').spawn, hold?: typeof holdPort, token?: () => string,
 *   setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (timer: any) => void, now?: () => number,
 *   platform?: NodeJS.Platform,
 * }} options
 */
function createCoreService({
  exe, enabled, activity, rules = () => null, hostAddresses = () => [], log = () => {}, spawn, hold = holdPort,
  token = () => crypto.randomBytes(24).toString('hex'), setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
  platform = process.platform,
}) {
  /** @type {Core | null} */
  let core = null;
  /** @type {Promise<Core> | null} */
  let starting = null;
  /** @type {State} */
  let state = 'idle';
  let failures = 0;
  let restarts = 0;
  let launches = 0;
  let stopping = false;
  /** @type {any} */
  let timer = null;
  /** @type {{ since: number, reason: string } | null} */
  let interruption = null;
  /** @type {Gap[]} */
  const gaps = [];
  /** @type {Map<string, Scope>} */
  const scopes = new Map();
  /** @type {Map<string, Scope>} */
  const ended = new Map();
  // Ports held while the core is down, as promises: a start that comes quickly must wait for a
  // hold still being set up and release it, or the core would find its own port taken.
  /** @type {Map<number, Promise<Hold | null>>} */
  const holds = new Map();
  /** @type {Map<string, TabReason>} */
  const tabReasons = new Map();
  // Upstreams that asked for a login the core cannot give (NTLM, Negotiate): later tabs start
  // without the core rather than fail every connection through it.
  /** @type {Set<string>} */
  const refusedUpstreams = new Set();

  function ensureCore() {
    if (core && state === 'active') return Promise.resolve(core);
    if (starting) return starting;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    starting = startCore().finally(() => { starting = null; });
    return starting;
  }

  async function startCore() {
    const proc = new CoreProcess({ exe, ...(spawn ? { spawn } : {}) });
    proc.on('event', receive);
    proc.on('exit', () => exited(proc));
    try {
      await proc.start();
    } catch (error) {
      failures++;
      proc.kill();
      log(`outbound core: could not start (${/** @type {Error} */ (error).message})`);
      if (scopes.size && !stopping) scheduleRestart();
      throw error;
    }
    core = proc;
    failures = 0;
    state = 'active';
    let moved = 0;
    // Back where the running tabs point, with the tokens they already have.
    for (const scope of scopes.values()) {
      await release(scope.port);
      if (!await reopen(proc, scope)) moved++;
    }
    if (interruption) {
      const gap = { from: interruption.since, to: now(), reason: interruption.reason, moved };
      gaps.push(gap);
      if (gaps.length > GAPS_KEPT) gaps.shift();
      interruption = null;
      restarts++;
      log(`outbound core: running again after ${gap.to - gap.from} ms${moved ? `; ${moved} tab(s) must restart to be recorded again` : ''}`);
    }
    return proc;
  }

  /**
   * Opens a scope again on its port. When another process took the port meanwhile, it opens on
   * a new one, which the tab cannot learn until it restarts: its connections fail until then.
   * @param {Core} proc
   * @param {Scope} scope
   * @returns {Promise<boolean>} whether it is on its old port
   */
  async function reopen(proc, scope) {
    const fields = { scope: scope.name, token: scope.token, upstream: scope.upstream };
    try {
      await proc.request('openScope', { ...fields, port: scope.port });
      return true;
    } catch (error) {
      log(`outbound core: port ${scope.port} of ${scope.tabId} is gone (${/** @type {Error} */ (error).message})`);
      try {
        scope.port = (await proc.request('openScope', fields)).port;
      } catch {}
      return false;
    }
  }

  /** @param {Core} proc */
  function exited(proc) {
    if (proc !== core) return;
    core = null;
    if (stopping) {
      state = 'idle';
      return;
    }
    state = 'interrupted';
    interruption = { since: now(), reason: 'exited' };
    log(`outbound core: exited; ${scopes.size} tab(s) cannot connect out until it is back`);
    for (const scope of scopes.values()) {
      if (!holds.has(scope.port)) holds.set(scope.port, hold(scope.port).catch(() => null));
    }
    scheduleRestart();
  }

  /** @param {number} port */
  async function release(port) {
    const held = holds.get(port);
    holds.delete(port);
    await (await held)?.close();
  }

  function scheduleRestart() {
    if (timer) return;
    const delay = Math.min(FIRST_DELAY * 2 ** Math.max(0, failures - 1), MAX_DELAY);
    timer = setTimer(() => {
      timer = null;
      ensureCore().catch(() => {});
    }, failures ? delay : FIRST_DELAY);
  }

  /** @param {any} event */
  function receive(event) {
    if (event.event !== 'finished' || !activity) return;
    const scope = scopes.get(event.scope) || ended.get(event.scope);
    if (!scope || typeof event.host !== 'string' || !Number.isInteger(event.port)) return;
    if (event.reason === 'upstream_auth_unsupported' && scope.upstream && !refusedUpstreams.has(scope.upstream)) {
      refusedUpstreams.add(scope.upstream);
      log(`outbound core: ${upstreamLabel(scope.upstream)} asks for a login the core cannot give; tabs started from now on are not recorded`);
    }
    const destination = parseDestination({ protocol: protocolOf(event.method, event.port), host: event.host, port: event.port });
    if (!destination) return;
    const upstream = event.via === 'upstream';
    const addresses = !upstream && typeof event.ip === 'string' ? [event.ip] : [];
    const decision = monitorDecision(rules(), { source: scope.source, destination, addresses }, hostAddresses());
    activity.record({
      path: PATH, source: scope.source, destination,
      decision: upstream ? { ...decision, via: 'upstream-proxy', unresolved: true } : decision,
      // A connection without its token was never relayed.
      action: event.outcome === 'rejected' ? 'deny' : 'allow',
      kind: KINDS[event.method] || null,
      outcome: {
        result: event.outcome, reason: event.reason, up: event.up, down: event.down, ms: event.ms,
        token: event.token, challenged: event.challenged === true,
      },
    });
  }

  /**
   * The proxy variables for a launch of a local tab, and how to close its scope when that launch
   * ends. Null when the tab should start as it always did: recording off, a platform this first
   * version does not cover, a proxy of the user's the core cannot chain through, or a core that
   * cannot start. coverage(tabId) then says which.
   * @param {{ id: string, source: Source }} tab
   * @param {Record<string, string | undefined>} base the environment the tab would get without the core
   * @param {{ nodeEnvProxy?: boolean, local?: string[] }} [options]
   * @returns {Promise<{ env: Record<string, string>, close: () => void } | null>}
   */
  async function open(tab, base, { nodeEnvProxy = false, local = [] } = {}) {
    if (!enabled()) {
      tabReasons.set(tab.id, 'off');
      return null;
    }
    if (platform !== 'win32' && platform !== 'darwin') {
      tabReasons.set(tab.id, 'platform');
      return null;
    }
    const upstream = readUpstream(base);
    if (upstream.kind === 'unsupported' || (upstream.kind === 'http' && refusedUpstreams.has(upstream.url))) {
      const reason = upstream.kind === 'unsupported' ? upstream.reason : 'upstream-auth';
      tabReasons.set(tab.id, reason);
      log(`outbound core: ${tab.id} starts unrecorded (${reason})`);
      return null;
    }
    /** @type {Scope} */
    const scope = {
      name: `${tab.id}:${++launches}`, token: token(), port: 0,
      upstream: upstream.kind === 'http' ? upstream.url : null, source: tab.source, tabId: tab.id,
    };
    try {
      const proc = await ensureCore();
      scope.port = (await proc.request('openScope', { scope: scope.name, token: scope.token, upstream: scope.upstream })).port;
    } catch (error) {
      tabReasons.set(tab.id, 'core-unavailable');
      log(`outbound core: ${tab.id} starts unrecorded (${/** @type {Error} */ (error).message})`);
      return null;
    }
    scopes.set(scope.name, scope);
    tabReasons.set(tab.id, 'recording');
    let closed = false;
    return {
      env: proxyEnv({ port: scope.port, token: scope.token, base, local, nodeEnvProxy }),
      close: () => {
        if (closed) return;
        closed = true;
        closeScope(scope);
      },
    };
  }

  /** @param {Scope} scope */
  function closeScope(scope) {
    scopes.delete(scope.name);
    ended.set(scope.name, scope);
    if (ended.size > ENDED_KEPT) ended.delete(/** @type {string} */ (ended.keys().next().value));
    void release(scope.port);
    core?.request('closeScope', { scope: scope.name }).catch(() => {});
    // Turned off meanwhile: the core goes with the last tab that used it.
    if (!scopes.size && !enabled()) stop();
  }

  /**
   * What recording covers for a tab's workloads (code-server, extensions, agents, terminals):
   * observed while its scope works, interrupted while the core is down, and not at all when the
   * tab started without the core.
   * @param {string} tabId
   * @returns {{ capability: Capability, reason: TabReason }}
   */
  function coverage(tabId) {
    const reason = tabReasons.get(tabId) || (enabled() ? 'recording' : 'off');
    const recording = reason === 'recording';
    const mine = [...scopes.values()].filter((scope) => scope.tabId === tabId);
    const capability = /** @type {Capability} */ ({
      path: PATH, environment: 'tabs', level: recording ? 'observe' : 'none',
      state: recording && state === 'interrupted' ? 'interrupted' : 'active',
      ...(recording && mine.some((scope) => scope.upstream) ? { handoff: 'target-visible' } : {}),
    });
    return { capability, reason };
  }

  function status() {
    return {
      state: /** @type {State} */ (!enabled() && !scopes.size ? 'off' : state), scopes: scopes.size, restarts, failures,
      interruptedSince: interruption?.since ?? null, gaps: gaps.map((gap) => ({ ...gap })),
    };
  }

  // Ends the core: at quit, or when recording was turned off and its last tab closed.
  function stop() {
    stopping = true;
    if (timer) clearTimer(timer);
    timer = null;
    for (const port of [...holds.keys()]) void release(port);
    const proc = core;
    core = null;
    state = 'idle';
    proc?.stop();
    stopping = false;
  }

  return { open, coverage, status, stop };
}

module.exports = { createCoreService, holdPort, monitorDecision, protocolOf };
