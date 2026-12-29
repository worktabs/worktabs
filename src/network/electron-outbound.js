// The outbound rules applied to what Electron sends: the requests of every session (pages, tabs,
// webviews, WebSocket handshakes, each redirect hop, downloads, and the main process's net.fetch,
// which update checks and downloads use), and the links Worktabs hands to the system browser.
// Monitor blocks nothing, so it is answered and recorded here at once. In the other modes the Rust
// core decides (core-service.js), and a denied request is cancelled before Chromium sends anything.
// See docs/outbound.md#electron.
// Testable without Electron: sessions, the opener, the core and the app's lookups are passed in.
const os = require('node:os');
const { coverageReport } = require('./coverage');
const { destinationFromUrl } = require('./destinations');
const { decision, isLocalService, modeFor, modeOf, monitorDecision, scopeChain } = require('./policy');
const { NETWORK_FILTER, requestHooks, withAllowlist } = require('./request-hooks');

/** @typedef {import('./policy').Source} Source */
/** @typedef {import('./policy').LocalService} LocalService */
/** @typedef {import('./policy').Decision} Decision */
/** @typedef {import('./destinations').Destination} Destination */
/** @typedef {import('./coverage').Capability} Capability */
/**
 * The sessions Worktabs names. `app` is the default session: the side bar and dialog pages, and
 * the main process's net.fetch. `tabs` holds the tabs' workbenches and the hidden update probe
 * (and one per SSH host). `header` is the title bar and the visualizer; `github` the GitHub view.
 * Any other session is `other`, and its requests have an unknown source.
 * @typedef {'app' | 'tabs' | 'header' | 'github' | 'other'} SessionName
 */
/**
 * What tells who sent a request: the page (`webContentsId`). A request with no page, such as a
 * service worker's, only has the origin Chromium gives as its initiator. A page's script cannot
 * set either.
 * @typedef {{ webContentsId?: number | null, initiatorOrigin?: string }} OwnerHint
 */
/**
 * What the core is asked: a connection to a destination, or a link handed to another app by its
 * scheme.
 * @typedef {{ kind: 'connection', source: Source, destination: Destination } | { kind: 'handoff', source: Source }} CoreQuestion
 */

const APP = Object.freeze({ kind: /** @type {const} */ ('app') });
// The order of the outbound check among a session's request handlers: first, so a denied request
// reaches no other handler (request-hooks.js).
const ORDER = -100;
// Sent with the pages of a tab whose mode denies what it does not know: Chromium then opens no
// WebRTC connection for the page or any frame a script makes in it. The pattern lets every other
// address through, since the request filter decides those and must see a denied one to record it.
// It covers WebTransport's addresses too, which look like any other https one.
const NO_WEBRTC = '("*://*:*/*"); redirects=allow; webrtc=block';

/**
 * The ways out that Electron's part of Worktabs covers, and those it does not. Electron's own
 * requests are decided before they are sent, so they enforce. Chromium resolves names itself,
 * so the decisions on those paths are `unresolved` (docs/outbound.md#matching). What does not
 * go through Electron is listed with level `none`; the later stages cover workloads (#373-#377).
 * Verified on Windows; elsewhere the Electron paths are `unverified` until tested there.
 * @param {NodeJS.Platform} [platform]
 * @returns {Capability[]}
 */
function electronPaths(platform = process.platform) {
  const state = platform === 'win32' ? 'active' : 'unverified';
  return [
    // The side bar and dialog pages, and the main process's net.fetch: update checks, downloads
    // of code-server and extensions, Open VSX, and Worktabs' own updates.
    { path: 'electron-app', environment: 'app', level: 'enforce', state },
    // The tabs' workbench pages, their webviews and the hidden update probe, in the browser. The
    // code-server behind them runs outside Electron (`workloads`).
    { path: 'electron-tabs', environment: 'app', level: 'enforce', state },
    // What those pages can send past the request filter: WebRTC in Monitor and Standard, and
    // WebTransport in every mode, since a worker can open it (docs/outbound.md#electron).
    { path: 'tab-page-peers', environment: 'app', level: 'none', state: 'active' },
    // The title bar, Dashboard and the visualizers.
    { path: 'electron-header', environment: 'app', level: 'enforce', state },
    { path: 'electron-github', environment: 'app', level: 'enforce', state },
    // Links handed to the system browser. What the browser then connects to is outside Worktabs.
    { path: 'external-links', environment: 'app', level: 'enforce', state, handoff: 'target-visible' },
    // Node's own HTTP in the main process: calls to the helper extension and code-server's
    // readiness checks, all to this machine.
    { path: 'app-node', environment: 'app', level: 'none', state: 'active' },
    // Commands the app runs: git, gh (GitHub's pull requests, checks and release checks), ssh,
    // wsl.exe, and claude -p for branch names.
    { path: 'app-commands', environment: 'app', level: 'none', state: 'active' },
    // code-server, extension hosts, agents, terminals and their child processes (#373 to #377).
    { path: 'workloads', environment: 'tabs', level: 'none', state: 'active' },
  ];
}

/**
 * The mode in effect on each of these paths.
 * @param {import('./policy').Mode} mode
 * @param {NodeJS.Platform} [platform]
 */
function electronCoverage(mode, platform) {
  return coverageReport(mode, electronPaths(platform));
}

/**
 * This machine's addresses, read again at most every 30 seconds: IP literals in URLs are judged
 * against them (an own address is internal).
 * @param {() => ReturnType<typeof os.networkInterfaces>} [interfaces]
 */
function hostAddressReader(interfaces = os.networkInterfaces) {
  let addresses = /** @type {string[]} */ ([]);
  let at = -Infinity;
  return () => {
    if (Date.now() - at > 30000) {
      try {
        addresses = Object.values(interfaces()).flat().filter(Boolean).map(item => /** @type {os.NetworkInterfaceInfo} */ (item).address.replace(/%.*$/, ''));
      } catch {}
      at = Date.now();
    }
    return addresses;
  };
}

/**
 * The local services of a request in the tabs' sessions: the requesting owner's own code-server
 * while it runs. A tab gets its port on 127.0.0.1 and localhost, and its webviews' sites on that
 * port; the update probe (the only app source there) gets its own. A stopped tab's old port is
 * none, since another server may listen there now. `ports` is the port last connected for each
 * folder ('' for the probe), so a tab that restarted on another port has only the new one.
 *
 * A request without a page may go back to the running code-server its initiator's origin is on, and
 * nowhere else: a webview's service worker is itself loaded that way. It never leaves this machine,
 * so nobody has to say which tab the worker serves.
 * @param {{ source: Source, initiatorOrigin?: string, destination: Destination, tabs: Iterable<{ folder: string, server?: string }>,
 *   ports: Map<string, number>, probe: boolean, webviewHost: string }} state
 * @returns {LocalService[]}
 */
function workbenchServices({ source, initiatorOrigin, destination, tabs, ports, probe, webviewHost }) {
  /** @type {Map<string, number>} */
  const running = new Map();
  for (const tab of tabs) {
    const port = ports.get(tab.folder);
    if (port && (tab.server === 'starting' || tab.server === 'running')) running.set(tab.folder, port);
  }
  const probePort = probe ? ports.get('') : undefined;
  let port;
  if (source.kind === 'workload') port = running.get(source.worktree || '');
  else if (source.kind === 'app') port = probePort;
  else {
    const from = localPort(initiatorOrigin, webviewHost);
    if (from && (from === probePort || [...running.values()].includes(from))) port = from;
  }
  if (!port) return [];
  const hosts = ['127.0.0.1', 'localhost', ...(destination.host.endsWith(webviewHost) ? [destination.host] : [])];
  return hosts.map(host => ({ host, port }));
}

/**
 * The port of an origin a code-server serves its workbench or webviews from, or null.
 * @param {string | undefined} origin
 * @param {string} webviewHost
 */
function localPort(origin, webviewHost) {
  try {
    const url = new URL(String(origin));
    const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname.endsWith(webviewHost);
    return url.protocol === 'http:' && local ? Number(url.port) || null : null;
  } catch {
    return null;
  }
}

/**
 * `ask` has the core decide (core-service.js `decide`). When it rejects, the request is denied: a
 * mode that blocks never lets a request go unchecked.
 * @param {{
 *   rules: () => { policy: import('./policy').Policy | null },
 *   activity: ReturnType<typeof import('./activity').createActivity>,
 *   ask: (question: CoreQuestion) => Promise<Decision>,
 *   sourceOf: (name: SessionName, request: OwnerHint) => Source | Source[],
 *   localServices: (name: SessionName, source: Source, destination: Destination, request: OwnerHint) => LocalService[],
 *   hostAddresses?: () => string[],
 *   log?: (line: string) => void,
 * }} options
 */
function createElectronOutbound({ rules, activity, ask, sourceOf, localServices, hostAddresses = hostAddressReader(), log = () => {} }) {
  /**
   * What the rules say for each source: in Monitor at once, otherwise from the core. The answer
   * comes synchronously when no source needs the core, so Monitor never holds a request.
   * @param {Source[]} sources
   * @param {(policy: import('./policy').Policy, who: Source) => Decision} monitored
   * @param {(who: Source) => CoreQuestion} question
   * @param {(decisions: Decision[]) => Decision} settle
   * @returns {Decision | Promise<Decision>}
   */
  function judge(sources, monitored, question, settle) {
    const { policy } = rules();
    if (!policy) return settle([decision({ action: 'deny', reason: 'policy-unavailable', unresolved: true })]);
    const answers = sources.map(who => {
      if (modeOf(policy, who) === 'monitor') return monitored(policy, who);
      return ask(question(who)).catch(() => {
        const { mode, scope } = modeFor(policy, scopeChain(who));
        return decision({ action: 'deny', reason: 'core-unavailable', mode, scope, unresolved: true });
      });
    });
    const waiting = answers.some(answer => answer instanceof Promise);
    return waiting ? Promise.all(answers).then(settle) : settle(/** @type {Decision[]} */ (answers));
  }

  /**
   * Decides one request and records it. The tabs' own local services (their workbench and
   * webviews) are allowed without asking and not recorded: they are most of a tab's requests and
   * say nothing about where data goes.
   * @param {{ path: string, name: SessionName, source: Source | Source[], url: string, kind?: string | null,
   *   handoff?: 'browser' | 'app' | null, request?: OwnerHint }} asked `source` is a list for a request
   *   nobody can be named for: it goes ahead only if the rules of each would let it
   * @returns {Decision | Promise<Decision>} it may go ahead when the action is `allow`
   */
  function decide({ path, name, source, url, kind = null, handoff = null, request = {} }) {
    const sources = Array.isArray(source) ? source : [source];
    const destination = destinationFromUrl(url);
    if (!destination) {
      // Chromium sent a request the rules cannot read. Only Monitor lets it through.
      const { policy } = rules();
      const allowed = Boolean(policy) && sources.every(who => modeOf(/** @type {import('./policy').Policy} */ (policy), who) === 'monitor');
      log(`outbound: ${allowed ? 'allowed' : 'denied'} a request to an address the rules cannot read`);
      return decision({ action: allowed ? 'allow' : 'deny', reason: 'invalid-request' });
    }
    /** @type {LocalService[]} */
    let services = [];
    // A failure here must not stop a request in Monitor. The rules decide it like any other.
    try {
      services = localServices(name, sources[0], destination, request);
    } catch (error) {
      log(`outbound: ${/** @type {Error} */ (error).message}`);
    }
    if (isLocalService(services, destination)) {
      return decision({ action: 'allow', reason: 'local-service' });
    }
    return judge(sources, (policy, who) => monitorDecision(policy, who, destination, hostAddresses()),
      who => ({ kind: 'connection', source: who, destination }), decisions => {
        const result = decisions.find(item => item.action !== 'allow') || decisions[0];
        // Electron cannot hold a request for the user's answer: one that would ask is denied, and
        // says so. The first source stands for all, since the owner is not known.
        activity.record({ path, source: sources[0], destination, decision: result, handoff, kind });
        return result;
      });
  }

  /**
   * Whether the pages of this owner lose WebRTC: neither the rules nor the record ever see such a
   * connection, so a mode that denies unknown destinations cannot let a page open one. Monitor and
   * Standard leave it, as extensions use it for voice.
   * @param {Source | Source[]} source
   */
  function cutsWebRtc(source) {
    const { policy } = rules();
    return !policy || [source].flat().some(who => ['strict', 'offline'].includes(modeOf(policy, who)));
  }

  /**
   * Applies the rules to a session before its first request. Call it once per session, before
   * any other module adds request handlers, though the order of the handlers does not depend on it.
   * A download is a request too, decided hop by hop here.
   * @param {any} session
   * @param {SessionName | (() => SessionName)} sessionName a function when the session is named
   *   after it is created (Electron's session-created comes before the app can name it)
   */
  function attach(session, sessionName) {
    const nameOf = typeof sessionName === 'function' ? sessionName : () => sessionName;
    const answer = (/** @type {Decision} */ result) => (result.action === 'allow' ? undefined : { cancel: true });
    requestHooks(session).add('beforeRequest', NETWORK_FILTER, details => {
      const name = nameOf();
      const request = { webContentsId: details.webContentsId, initiatorOrigin: details.initiatorOrigin };
      const result = decide({ path: `electron-${name}`, name, source: sourceOf(name, request), url: details.url, kind: details.resourceType, request });
      return result instanceof Promise ? result.then(answer) : answer(result);
    }, { order: ORDER });
    requestHooks(session).add('headersReceived', NETWORK_FILTER, details => {
      if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return undefined;
      const name = nameOf();
      if (!cutsWebRtc(sourceOf(name, { webContentsId: details.webContentsId }))) return undefined;
      return { responseHeaders: withAllowlist(details.responseHeaders, NO_WEBRTC) };
    }, { order: ORDER });
  }

  /**
   * A link another app opens by its scheme. Recorded with the scheme alone: the rest of such a
   * link (an address, a path, a query) is the other app's business and may be private.
   * @param {Source} source
   * @param {string} scheme
   */
  function handOff(source, scheme) {
    return judge([source], (policy, who) => {
      const { mode, scope } = modeFor(policy, scopeChain(who));
      return decision({ action: 'allow', reason: 'monitor', mode, scope, matched: { action: 'allow', reason: 'default-allow', rule: null } });
    }, who => ({ kind: 'handoff', source: who }), ([result]) => {
      activity.record({ path: 'external-links', source, destination: { protocol: scheme, host: null, port: null }, decision: result, handoff: 'app', kind: 'external' });
      return result;
    });
  }

  /**
   * An opener for external links. Every link is decided before it reaches `open`, and a denied one
   * never does. A web link is a handoff to the browser, decided by its destination; so is any
   * other link with a destination the rules can read. Any other scheme (mailto:, vscode:, file:,
   * a custom one) is a handoff to another app, which no rule can allow: Strict and Offline deny it.
   * @param {(url: string) => Promise<void>} open
   * @param {{ unchecked?: () => void }} [options] `unchecked`: a link was denied because the core
   *   could not decide, which the user did not ask for and must be told
   * @returns {(url: string, source?: Source) => Promise<boolean>} whether the link was opened
   */
  function opener(open, { unchecked = () => {} } = {}) {
    return async (url, source = APP) => {
      if (typeof url !== 'string') return false;
      const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1].toLowerCase();
      const web = scheme === 'http' || scheme === 'https';
      // A link without a scheme, or one the rules can read or that cannot be read, is decided as
      // a request: one the rules cannot read goes only in Monitor.
      const result = await (scheme && !web && !destinationFromUrl(url)
        ? handOff(source, scheme)
        : decide({ path: 'external-links', name: 'app', source, url, kind: 'external', handoff: web ? 'browser' : 'app' }));
      if (result.action !== 'allow') {
        if (result.reason === 'core-unavailable') unchecked();
        return false;
      }
      await open(url);
      return true;
    };
  }

  /**
   * An opener for files, decided and recorded as a `file:` link is: Strict and Offline deny it. The
   * path is not made a URL first, as the one of a file in WSL names a host.
   * @param {(file: string) => Promise<string>} open shell.openPath: resolves an error text, or ''
   * @returns {(file: string, source?: Source) => Promise<boolean>} whether the file was opened
   */
  function fileOpener(open) {
    return async (file, source = APP) => {
      const result = await handOff(source, 'file');
      return result.action === 'allow' && !(await open(file));
    };
  }

  return { attach, cutsWebRtc, decide, fileOpener, opener };
}

module.exports = { APP, createElectronOutbound, electronCoverage, electronPaths, hostAddressReader, workbenchServices };
