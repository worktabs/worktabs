// @ts-check
'use strict';

// Outbound recording for local tabs (docs/outbound.md#the-core): runs the Rust core while a tab
// needs it, gives each launch of a tab a scope (a loopback listener and a token) and the proxy
// variables that point at it, sends the core the rules the app applies, restarts the core with the
// same ports and tokens if it exits, and turns the connections it reports into activity events
// and, while they are open, into the Security view's open connections (connections.js).
// The core decides each connection with the rules; local tabs' scopes only record, since their
// workloads can go around the proxy, so nothing here blocks. A scope that enforces would ask the
// user through `ask` when the core holds a connection for an answer.
// Off unless the user turns it on; with it off, open() returns null.
// The core also decides Electron's requests and the external links (`decide`) in the modes that
// block, with recording off too. With recording off and only Monitor in the rules, it never starts.
// Testable without Electron: the process, timers and port holder are passed in.

const crypto = require('crypto');
const net = require('net');
const { CoreProcess } = require('./core-process');
const { directOf } = require('./direct');

/** @typedef {InstanceType<typeof CoreProcess>} Core */
const { proxyAddress, proxyEnv, readUpstream, upstreamLabel } = require('./core-env');
const { keyOf } = require('./connections');
const { parseDestination } = require('./destinations');

/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./destinations').Destination} Destination */
/** @typedef {import('./core-env').UpstreamProblem} UpstreamProblem */
/** @typedef {import('./coverage').Capability} Capability */
/**
 * @typedef {{ name: string, token: string, port: number, upstream: string | null, source: Source, tabId: string, pid: number | null }} Scope
 * @typedef {{ close: () => Promise<void> }} Hold
 * @typedef {'off' | 'idle' | 'active' | 'interrupted'} State
 * @typedef {{ from: number, to: number, reason: string, moved: number }} Gap
 * Why a tab started with or without the core's variables, for the coverage report.
 * @typedef {'recording' | 'off' | 'platform' | 'core-unavailable' | UpstreamProblem} TabReason
 * A connection the core holds until the user answers. `signal` aborts when the question ended
 * without the answer (it expired, or the tab closed).
 * @typedef {{ tabId: string, source: Source, destination: Destination, timeoutMs: number, signal: AbortSignal }} Question
 */

const PATH = 'core-local';
// What a tab's program connected to by itself, seen in the machine's list of sockets.
const BYPASS = 'core-bypass';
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
 * @param {string} address
 * @returns {Promise<Hold | null>}
 */
function holdPort(port, address) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.resetAndDestroy());
    server.once('error', () => resolve(null));
    server.listen({ port, host: address, exclusive: true }, () => {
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
 * `rulesText` is the rules file the app applies (rules-store.js), null when it has no policy it
 * may apply. The core reads it with the same checks as the app.
 * @param {{
 *   exe: string, enabled: () => boolean, blocks?: () => boolean, activity?: ReturnType<typeof import('./activity').createActivity>,
 *   connections?: ReturnType<typeof import('./connections').createConnections>,
 *   rulesText?: () => string | null, hostAddresses?: () => string[], log?: (line: string) => void,
 *   ask?: (question: Question) => Promise<'allowOnce' | 'deny' | null>,
 *   spawn?: typeof import('child_process').spawn, hold?: typeof holdPort, token?: () => string,
 *   setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (timer: any) => void, now?: () => number,
 *   platform?: NodeJS.Platform, statusChanged?: () => void,
 * }} options
 * `blocks`: whether the rules have a mode other than Monitor anywhere, so that `decide` needs the core.
 * `statusChanged`: called when status() may say something else (the core started, exited or
 * stopped, or a scope opened or closed), so a view of it need not wait for traffic.
 */
function createCoreService({
  exe, enabled, blocks = () => false, activity, connections, rulesText = () => null, hostAddresses = () => [], log = () => {}, ask, spawn, hold = holdPort,
  token = () => crypto.randomBytes(24).toString('hex'), setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
  platform = process.platform, statusChanged = () => {},
}) {
  const address = proxyAddress(platform);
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
  // Why this run of the core cannot read the machine's sockets, for the connections around it.
  /** @type {string | null} */
  let blind = null;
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
  // Questions shown to the user, by the core's id, so one that ends unanswered can be withdrawn.
  /** @type {Map<string, AbortController>} */
  const questions = new Map();
  // Each start of the core is a run. Its connection numbers start again, so the open connections
  // are told apart by run, and a run's connections end with its process.
  let runs = 0;
  // The connection each question holds, so its end clears the connection's PENDING.
  /** @type {Map<string, { run: number, conn: unknown }>} */
  const held = new Map();

  // Whether anything uses the core: a tab's scope, or a mode that blocks.
  const needed = () => scopes.size > 0 || blocks();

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
    const run = ++runs;
    proc.on('event', (/** @type {any} */ event) => receive(event, run));
    proc.on('exit', () => {
      connections?.endRun(run);
      for (const [id, item] of held) if (item.run === run) held.delete(id);
      exited(proc);
    });
    try {
      await proc.start();
    } catch (error) {
      failures++;
      proc.kill();
      log(`outbound core: could not start (${/** @type {Error} */ (error).message})`);
      if (needed() && !stopping) scheduleRestart();
      throw error;
    }
    core = proc;
    blind = null;
    failures = 0;
    state = 'active';
    statusChanged();
    // The rules go first, so no scope decides a connection without them.
    await sendRules(proc);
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
    const fields = scopeFields(scope);
    try {
      await proc.request('openScope', { ...fields, port: scope.port });
      sendWatch(proc, scope);
      return true;
    } catch (error) {
      log(`outbound core: port ${scope.port} of ${scope.tabId} is gone (${/** @type {Error} */ (error).message})`);
      try {
        scope.port = (await proc.request('openScope', fields)).port;
        sendWatch(proc, scope);
      } catch {}
      return false;
    }
  }

  /**
   * What the core opens a scope with. Local tabs' scopes never enforce: their workloads can go
   * around the proxy, so the core records what the rules decide and blocks nothing. Their local
   * services stay direct through NO_PROXY.
   * @param {Scope} scope
   */
  function scopeFields(scope) {
    const { kind, repository, worktree } = scope.source;
    return {
      scope: scope.name, token: scope.token, address, upstream: scope.upstream, enforce: false,
      source: { kind, ...(repository ? { repository } : {}), ...(worktree ? { worktree } : {}) },
    };
  }

  /**
   * Tells the core which process the scope's programs come from.
   * @param {Core} proc
   * @param {Scope} scope
   */
  function sendWatch(proc, scope) {
    if (scope.pid === null) return;
    proc.request('watch', { scope: scope.name, pid: scope.pid }).catch((error) => {
      // With the tab closed meanwhile, nothing is left to watch.
      if (proc === core && scopes.get(scope.name) === scope) setBlind(error.message);
    });
  }

  /** @param {string | null} why */
  function setBlind(why) {
    if (blind === why) return;
    blind = why;
    log(why ? `outbound core: connections around it are not seen (${why})` : 'outbound core: connections around it are seen again');
    statusChanged();
  }

  // The addresses last sent, so a change of this machine's interfaces reaches the core too.
  let sentAddresses = '';

  /** @param {Core} proc */
  async function sendRules(proc) {
    const addresses = hostAddresses();
    sentAddresses = addresses.join(',');
    try {
      await proc.request('setRules', { rules: rulesText(), hostAddresses: addresses });
    } catch (error) {
      // The core applies no policy then: where it enforces it denies, where it records it says so.
      log(`outbound core: the rules were not applied (${/** @type {Error} */ (error).message})`);
    }
  }

  // The rules or this machine's addresses changed: the core decides new connections with them at
  // once, and closes the open ones they now deny where it enforces.
  function rulesChanged() {
    if (core && state === 'active') void sendRules(core);
    stopUnused();
  }

  // With recording off, the core goes with the last tab or rule that needed it.
  function stopUnused() {
    if (!needed() && !enabled() && (core || timer)) stop();
  }

  // The core's periodic stats and finished connections are the ticks to look again: the reader
  // keeps the addresses for a while, so this is cheap, and the rules then see a public address
  // this machine gained as its own (internal) at once rather than at the next rules change.
  function addressesChanged() {
    if (hostAddresses().join(',') !== sentAddresses) rulesChanged();
  }

  /** @param {Core} proc */
  function exited(proc) {
    if (proc !== core) return;
    core = null;
    if (stopping) {
      state = 'idle';
      statusChanged();
      return;
    }
    state = 'interrupted';
    statusChanged();
    interruption = { since: now(), reason: 'exited' };
    log(`outbound core: exited; ${scopes.size} tab(s) cannot connect out until it is back`);
    for (const scope of scopes.values()) {
      if (!holds.has(scope.port)) holds.set(scope.port, hold(scope.port, address).catch(() => null));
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

  /**
   * Asks the user about a connection the core holds, and passes the answer on. Without a way to
   * ask, or for a scope the app does not know, the answer is no.
   * @param {any} event
   */
  async function question(event) {
    const proc = core;
    const scope = scopes.get(event.scope);
    const destination = parseDestination({ protocol: event.protocol, host: event.host, port: event.port });
    /** @type {'allowOnce' | 'deny'} */
    let answer = 'deny';
    if (proc && scope && destination && ask && typeof event.id === 'string') {
      const controller = new AbortController();
      questions.set(event.id, controller);
      try {
        const timeoutMs = Number.isSafeInteger(event.timeoutMs) ? event.timeoutMs : 0;
        answer = (await ask({ tabId: scope.tabId, source: scope.source, destination, timeoutMs, signal: controller.signal })) === 'allowOnce' ? 'allowOnce' : 'deny';
      } catch (error) {
        log(`outbound core: could not ask about a connection (${/** @type {Error} */ (error).message})`);
      } finally {
        questions.delete(event.id);
      }
      if (controller.signal.aborted) return;
    }
    proc?.request('answer', { pending: event.id, answer }).catch(() => {});
  }

  /**
   * @param {any} event
   * @param {number} run the start of the core that sent it
   */
  function receive(event, run) {
    if (event.event === 'bypassWatch') return setBlind(event.ok ? null : String(event.error));
    if (event.event === 'bypassOpened' || event.event === 'bypassEnded') return bypass(event, run);
    if (event.event === 'opened') {
      const scope = scopes.get(event.scope) || ended.get(event.scope);
      if (scope) connections?.opened(run, event.conn, scope.source, Boolean(scope.upstream));
      return;
    }
    if (event.event === 'dest') {
      const destination = typeof event.method === 'string' && Number.isInteger(event.port)
        ? parseDestination({ protocol: protocolOf(event.method, event.port), host: event.host, port: event.port }) : null;
      if (destination) connections?.destination(run, event.conn, destination, KINDS[event.method] || null);
      return;
    }
    if (event.event === 'pending') {
      if (typeof event.id === 'string') held.set(event.id, { run, conn: event.conn });
      connections?.pending(run, event.conn, true);
      return void question(event);
    }
    if (event.event === 'pendingEnded') {
      const item = held.get(event.id);
      held.delete(event.id);
      if (item) connections?.pending(item.run, item.conn, false);
      questions.get(event.id)?.abort();
      return;
    }
    if (event.event === 'stats') connections?.bytes(run, event.conns);
    if (event.event === 'finished') connections?.ended(run, event.conn);
    if (event.event === 'stats' || event.event === 'finished') addressesChanged();
    if (event.event !== 'finished' || !activity) return;
    const scope = scopes.get(event.scope) || ended.get(event.scope);
    if (!scope || typeof event.host !== 'string' || !Number.isInteger(event.port)) return;
    if (event.reason === 'upstream_auth_unsupported' && scope.upstream && !refusedUpstreams.has(scope.upstream)) {
      refusedUpstreams.add(scope.upstream);
      log(`outbound core: ${upstreamLabel(scope.upstream)} asks for a login the core cannot give; tabs started from now on are not recorded`);
    }
    const destination = parseDestination({ protocol: protocolOf(event.method, event.port), host: event.host, port: event.port });
    // The core decides every connection it was told the destination of; the decision comes with it.
    const decision = event.decision && typeof event.decision === 'object' ? event.decision : null;
    if (!destination || !decision) return;
    const upstream = event.via === 'upstream';
    activity.record({
      path: PATH, source: scope.source, destination,
      decision: upstream ? { ...decision, via: 'upstream-proxy', unresolved: true } : decision,
      // A connection refused for its token or by the rules was never relayed.
      action: event.outcome === 'rejected' ? 'deny' : 'allow',
      kind: KINDS[event.method] || null, connection: keyOf(run, event.conn),
      outcome: {
        result: event.outcome, reason: event.reason, up: event.up, down: event.down, ms: event.ms,
        token: event.token, challenged: event.challenged === true,
      },
    });
  }

  /**
   * A connection a tab's program made around the core. The rules were not asked and nothing was
   * stopped, so there is no decision to record. Windows does not say where a UDP socket sends.
   * @param {any} event
   * @param {number} run
   */
  function bypass(event, run) {
    const scope = scopes.get(event.scope) || ended.get(event.scope);
    const known = event.protocol === 'tcp' ? protocolOf('CONNECT', event.port) : 'udp';
    const destination = event.host === null ? { protocol: known, host: null, port: null } : parseDestination({ protocol: known, host: event.host, port: event.port });
    if (!scope || !destination) return;
    const source = { ...scope.source, process: typeof event.process === 'string' ? event.process : '', direct: directOf(event) };
    if (event.event === 'bypassOpened') {
      connections?.opened(run, event.conn, source, false, BYPASS);
      connections?.destination(run, event.conn, destination, null);
      return;
    }
    connections?.ended(run, event.conn);
    activity?.record({
      path: BYPASS, source, destination, connection: keyOf(run, event.conn),
      decision: { action: 'allow', reason: 'bypass', mode: null, rule: null, scope: null, addresses: [], unresolved: true, approval: null, via: null },
      outcome: { result: 'ok', reason: null, up: null, down: null, ms: event.ms, token: 'valid' },
    });
  }

  /**
   * Has the core decide something Worktabs itself then sends or opens (electron-outbound.js),
   * starting it when needed. Rejects when the core cannot answer, and the caller denies then. After a
   * failed start it rejects at once until the next try, so a page's requests do not each start a
   * process that fails.
   * @param {import('./electron-outbound').CoreQuestion} question
   * @returns {Promise<import('./policy').Decision>}
   */
  async function decide(question) {
    if (timer && failures) throw new Error('the core could not start');
    const proc = await ensureCore();
    // Before the question, on the same ordered pipe: the core judges with this machine's addresses now.
    addressesChanged();
    const { kind, source } = question;
    const { decision } = await proc.request('query', kind === 'handoff' ? { kind, source } : { kind, request: { source, destination: question.destination } });
    stopUnused();
    if (!decision || !['allow', 'deny', 'prompt'].includes(decision.action)) throw new Error('the core gave no decision');
    return decision;
  }

  /**
   * The proxy variables for a launch of a local tab, and how to close its scope when that launch
   * ends. `watch` names its process, so that the core also sees what goes around it. Null when the
   * tab should start as it always did: recording off, a platform this first version does not cover,
   * a proxy of the user's the core cannot chain through, or a core that cannot start.
   * coverage(tabId) then says which.
   * @param {{ id: string, source: Source }} tab
   * @param {Record<string, string | undefined>} base the environment the tab would get without the core
   * @param {{ nodeEnvProxy?: boolean, local?: string[] }} [options]
   * @returns {Promise<{ env: Record<string, string>, watch: (pid: number) => void, close: () => void } | null>}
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
      upstream: upstream.kind === 'http' ? upstream.url : null, source: tab.source, tabId: tab.id, pid: null,
    };
    try {
      const proc = await ensureCore();
      scope.port = (await proc.request('openScope', scopeFields(scope))).port;
    } catch (error) {
      tabReasons.set(tab.id, 'core-unavailable');
      log(`outbound core: ${tab.id} starts unrecorded (${/** @type {Error} */ (error).message})`);
      return null;
    }
    scopes.set(scope.name, scope);
    tabReasons.set(tab.id, 'recording');
    statusChanged();
    let closed = false;
    return {
      env: proxyEnv({ address, port: scope.port, token: scope.token, base, local, nodeEnvProxy }),
      watch: (pid) => {
        scope.pid = pid;
        // A core that is down is told when it opens the scope again.
        if (core && state === 'active') sendWatch(core, scope);
      },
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
    // The core ends the scope's questions; the user is not asked about a launch that ended.
    ended.set(scope.name, scope);
    if (ended.size > ENDED_KEPT) ended.delete(/** @type {string} */ (ended.keys().next().value));
    void release(scope.port);
    core?.request('closeScope', { scope: scope.name }).catch(() => {});
    stopUnused();
    statusChanged();
  }

  /**
   * What recording covers for a tab's workloads (code-server, extensions, agents, terminals):
   * observed while its scope works, interrupted while the core is down, and not at all when the
   * tab started without the core. `watched`: whether connections around the core are seen too.
   * @param {string} tabId
   * @returns {{ capability: Capability, reason: TabReason, watched: boolean }}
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
    return { capability, reason, watched: recording && !blind };
  }

  function status() {
    return {
      state: /** @type {State} */ (!enabled() && !scopes.size ? 'off' : state), scopes: scopes.size, restarts, failures,
      interruptedSince: interruption?.since ?? null, gaps: gaps.map((gap) => ({ ...gap })),
    };
  }

  // Ends the core: at quit, or when recording is off and nothing else needs it (stopUnused).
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
    statusChanged();
  }

  return { open, decide, coverage, status, stop, rulesChanged };
}

module.exports = { createCoreService, holdPort, protocolOf };
