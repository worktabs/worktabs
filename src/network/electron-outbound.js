// The outbound rules applied to what Electron sends: the requests of every session (pages, tabs,
// webviews, WebSocket handshakes, each redirect hop, downloads, and the main process's net.fetch,
// which update checks and downloads use), and the links Worktabs hands to the system browser.
// A denied request is cancelled before Chromium sends anything. See docs/outbound.md#electron.
// Testable without Electron: sessions, the opener and the app's lookups are passed in.
const os = require('node:os');
const { coverageReport } = require('./coverage');
const { destinationFromUrl } = require('./destinations');
const { evaluate, evaluateHandoff, modeOf } = require('./policy');
const { NETWORK_FILTER, requestHooks } = require('./request-hooks');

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
 * What tells who sent a request: the page (`webContentsId`), or for a request with no page, such
 * as a service worker's, the origin Chromium gives as its initiator. A page's script cannot set
 * either.
 * @typedef {{ webContentsId?: number | null, initiatorOrigin?: string, url?: string }} OwnerHint
 */

const APP = Object.freeze({ kind: /** @type {const} */ ('app') });
// The order of the outbound check among a session's request handlers: first, so a denied request
// reaches no other handler (request-hooks.js).
const ORDER = -100;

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
 * port; the update probe (the only app source there) gets its own. An unknown source gets none:
 * a service worker cannot say which tab it serves. A stopped tab's old port is none either, since
 * another server may listen there now. `ports` is the port last connected for each folder ('' for
 * the probe), so a tab that restarted on another port has only the new one.
 * @param {{ source: Source, destination: Destination, tabs: Iterable<{ folder: string, server?: string }>,
 *   ports: Map<string, number>, probe: boolean, webviewHost: string }} state
 * @returns {LocalService[]}
 */
function workbenchServices({ source, destination, tabs, ports, probe, webviewHost }) {
  let port;
  if (source.kind === 'workload') {
    for (const tab of tabs) {
      if (tab.folder === source.worktree && (tab.server === 'starting' || tab.server === 'running')) port = ports.get(tab.folder);
    }
  } else if (source.kind === 'app' && probe) {
    port = ports.get('');
  }
  if (!port) return [];
  const hosts = ['127.0.0.1', 'localhost', ...(destination.host.endsWith(webviewHost) ? [destination.host] : [])];
  return hosts.map(host => ({ host, port }));
}

/**
 * Which tab each page belongs to, for as long as the page lives. A tab leaves the open tabs as it
 * closes, but its page stays a moment to save its state (closeTabPage), and its script still runs:
 * it keeps its tab's scope until it is destroyed. After that, a service worker of its webviews may
 * outlive it, so the closed tab's source stays among the candidates a request nobody can be named
 * for must pass, for the rest of the run: one per worktree.
 *
 * Each webview site (`<uuid>.localhost:<port>`) belongs to the tab whose page first loaded it. VS
 * Code makes its uuids up and keeps them in the storage of its own origin, which is cleared when a
 * port goes to another tab (TabPorts), so a tab on a reused port gets new sites. A service worker
 * left on an old site keeps the scope of the worktree it came from, not the port's new tab's.
 * @template T
 * @param {{ sourceOf: (owner: T, contentsId: number) => Source }} options
 */
function createPageOwners({ sourceOf }) {
  /** @type {Map<number, T>} */
  const pages = new Map();
  /** @type {Map<string, Source>} */
  const closed = new Map();
  /** @type {Map<string, Source>} */
  const sites = new Map();
  return {
    /**
     * @param {number} contentsId
     * @param {T} owner
     * @param {{ once: (event: 'destroyed', listener: () => void) => unknown }} contents
     */
    add(contentsId, owner, contents) {
      pages.set(contentsId, owner);
      contents.once('destroyed', () => {
        pages.delete(contentsId);
        const source = sourceOf(owner, contentsId);
        closed.set(source.worktree || `#${contentsId}`, source);
      });
    },
    /** @param {number} contentsId */
    ownerOf: contentsId => pages.get(contentsId),
    /**
     * The first page to load a site names its owner; a later page cannot take it over.
     * @param {string} origin
     * @param {Source} source
     */
    bind(origin, source) {
      if (!sites.has(origin)) sites.set(origin, source);
    },
    /** @param {string | undefined} origin */
    siteOwner: origin => (origin ? sites.get(origin) : undefined),
    /**
     * The sites seen on a port, whose storage goes with the port's.
     * @param {number} port
     */
    sitesOn: port => [...sites.keys()].filter(origin => Number(new URL(origin).port) === port),
    /**
     * The unknown source, then the open tabs', the closing pages' and the closed tabs' sources.
     * @param {T[]} open
     * @param {(owner: T) => Source} openSource
     * @returns {Source[]}
     */
    candidates(open, openSource) {
      const closing = [...pages].filter(([, owner]) => !open.includes(owner)).map(([id, owner]) => sourceOf(owner, id));
      return [{ kind: 'unknown' }, ...open.map(openSource), ...closing, ...closed.values()];
    },
  };
}

/**
 * The origin of a webview site (`<uuid>.localhost:<port>`) a URL is on, or null.
 * @param {string | undefined} url
 * @param {string} webviewHost
 */
function webviewSite(url, webviewHost) {
  try {
    const site = new URL(String(url));
    return site.protocol === 'http:' && site.hostname.endsWith(webviewHost) && site.port ? site.origin : null;
  } catch {
    return null;
  }
}

/**
 * The owner of a request without a page in the tabs' sessions, from the origin Chromium gives as
 * its initiator: a service worker runs on its code-server's origin (127.0.0.1 or localhost) and
 * port. The tab whose code-server runs on that port, `probe` for the update probe's, or null when
 * no running code-server has that port. Never a webview's site (<uuid>.localhost): only the page
 * that loaded one names its owner (createPageOwners), as a worker left there by another tab that
 * had the port would otherwise take the port's new tab's scope.
 * @template {{ folder: string, server?: string }} T
 * @param {{ origin: string | undefined, tabs: Iterable<T>, ports: Map<string, number>, probe: boolean }} state
 * @returns {T | 'probe' | null}
 */
function workbenchOwner({ origin, tabs, ports, probe }) {
  let url;
  try {
    url = new URL(String(origin));
  } catch {
    return null;
  }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  const port = Number(url.port);
  if (url.protocol !== 'http:' || !local || !port) return null;
  for (const tab of tabs) {
    if ((tab.server === 'starting' || tab.server === 'running') && ports.get(tab.folder) === port) return tab;
  }
  return probe && ports.get('') === port ? 'probe' : null;
}

/**
 * @param {{
 *   rules: () => { policy: import('./policy').Policy | null },
 *   activity: ReturnType<typeof import('./activity').createActivity>,
 *   sourceOf: (name: SessionName, request: OwnerHint) => Source | Source[],
 *   localServices: (name: SessionName, source: Source, destination: Destination) => LocalService[],
 *   hostAddresses?: () => string[],
 *   log?: (line: string) => void,
 * }} options
 */
function createElectronOutbound({ rules, activity, sourceOf, localServices, hostAddresses = hostAddressReader(), log = () => {} }) {
  /**
   * Decides one request and records it. The tabs' own local services (their workbench and
   * webviews) are not recorded when allowed: they are most of a tab's requests and say nothing
   * about where data goes.
   * @param {{ path: string, name: SessionName, source: Source | Source[], url: string, kind?: string | null,
   *   handoff?: 'browser' | 'app' | null, quiet?: boolean }} request
   * @returns {boolean} whether it may go ahead
   */
  function decide({ path, name, source, url, kind = null, handoff = null, quiet = false }) {
    const { policy } = rules();
    // Candidates for a request no owner was found for: it goes ahead only if each would let it.
    const sources = Array.isArray(source) ? source : [source];
    const monitor = (/** @type {Source} */ who) => Boolean(policy) && modeOf(/** @type {import('./policy').Policy} */ (policy), who) === 'monitor';
    const destination = destinationFromUrl(url);
    if (!destination) {
      // Chromium sent a request the rules cannot read. Only Monitor lets it through.
      const allowed = sources.every(monitor);
      log(`outbound: ${allowed ? 'allowed' : 'denied'} a request to an address the rules cannot read`);
      return allowed;
    }
    /** @param {Source} who */
    const judge = who => {
      /** @type {Decision} */
      let decision;
      try {
        decision = evaluate(policy, { source: who, destination }, { localServices: localServices(name, who, destination), hostAddresses: hostAddresses() });
      } catch (error) {
        log(`outbound: ${/** @type {Error} */ (error).message}`);
        decision = /** @type {Decision} */ ({ action: monitor(who) ? 'allow' : 'deny', reason: 'invalid-request', mode: null, rule: null, scope: null,
          addresses: [], unresolved: true, approval: null, via: null });
      }
      // A request the rules found malformed is only recorded in Monitor, which blocks nothing.
      if (decision.reason === 'invalid-request' && monitor(who)) decision = { ...decision, action: 'allow' };
      return decision;
    };
    const decisions = sources.map(judge);
    // There is no place to ask yet (#372): a decision that would ask is denied, and says so.
    const denied = decisions.find(decision => decision.action !== 'allow');
    const decision = denied || decisions[0];
    const allowed = !denied;
    if (!(allowed && (quiet || decision.reason === 'local-service'))) {
      // Candidates are recorded as the first of them, the unknown source: the owner is not known.
      activity.record({ path, source: sources[0], destination, decision, action: allowed ? 'allow' : 'deny', handoff, kind });
    }
    return allowed;
  }

  /**
   * Applies the rules to a session before its first request. Call it once per session, before
   * any other module adds request handlers, though the order of the handlers does not depend on it.
   * @param {any} session
   * @param {SessionName | (() => SessionName)} sessionName a function when the session is named
   *   after it is created (Electron's session-created comes before the app can name it)
   */
  function attach(session, sessionName) {
    const nameOf = typeof sessionName === 'function' ? sessionName : () => sessionName;
    requestHooks(session).add('beforeRequest', NETWORK_FILTER, details => {
      const name = nameOf();
      const source = sourceOf(name, { webContentsId: details.webContentsId, initiatorOrigin: details.initiatorOrigin, url: details.url });
      return decide({ path: `electron-${name}`, name, source, url: details.url, kind: details.resourceType }) ? undefined : { cancel: true };
    }, { order: ORDER });
    // A download was decided hop by hop as a request already. Deciding its URLs again catches a
    // policy that changed in between; only a denial is recorded again.
    session.on('will-download', (/** @type {any} */ event, /** @type {any} */ item, /** @type {any} */ contents) => {
      const name = nameOf();
      const path = `electron-${name}`;
      const source = sourceOf(name, { webContentsId: contents && contents.id });
      const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : [item.getURL()];
      if (!chain.every((/** @type {string} */ url) => decide({ path, name, source, url, kind: 'download', quiet: true }))) {
        event.preventDefault();
        item.cancel();
      }
    });
  }

  /**
   * A link another app opens by its scheme. Recorded with the scheme alone: the rest of such a
   * link (an address, a path, a query) is the other app's business and may be private.
   * @param {Source} source
   * @param {string} scheme
   */
  function handOff(source, scheme) {
    const decision = evaluateHandoff(rules().policy, source);
    const allowed = decision.action === 'allow';
    activity.record({ path: 'external-links', source, destination: { protocol: scheme, host: null, port: null }, decision,
      action: allowed ? 'allow' : 'deny', handoff: 'app', kind: 'external' });
    return allowed;
  }

  /**
   * An opener for external links. Every link is decided before it reaches `open`, and a denied one
   * never does. A web link is a handoff to the browser, decided by its destination; so is any
   * other link with a destination the rules can read. Any other scheme (mailto:, vscode:, file:,
   * a custom one) is a handoff to another app, which no rule can allow: Strict and Offline deny it.
   * @param {(url: string) => Promise<void>} open
   * @returns {(url: string, source?: Source) => Promise<boolean>} whether the link was opened
   */
  function opener(open) {
    return async (url, source = APP) => {
      if (typeof url !== 'string') return false;
      const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1].toLowerCase();
      const web = scheme === 'http' || scheme === 'https';
      // A link without a scheme, or one the rules can read or that cannot be read, is decided as
      // a request: one the rules cannot read goes only in Monitor.
      const allowed = scheme && !web && !destinationFromUrl(url)
        ? handOff(source, scheme)
        : decide({ path: 'external-links', name: 'app', source, url, kind: 'external', handoff: web ? 'browser' : 'app' });
      if (!allowed) return false;
      await open(url);
      return true;
    };
  }

  return { attach, decide, opener };
}

module.exports = { APP, createElectronOutbound, electronCoverage, electronPaths, hostAddressReader, createPageOwners, webviewSite, workbenchOwner, workbenchServices };
