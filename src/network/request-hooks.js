// One webRequest listener per event per session, shared by every module that needs it. Electron
// keeps one listener of each event per session, and a second registration silently replaces the
// first: the outbound check, the webview cookies (webview-sites.js) and the visualizer's own
// restrictions (visualizer.js) would undo one another. Everything that handles these events
// registers here instead, and never calls session.webRequest.on* itself.
// Testable without Electron: it takes the session.

// The schemes whose requests leave through the network stack. Other schemes (file:, data:,
// devtools:) never reach a server, and no handler here asks for them.
const NETWORK_FILTER = Object.freeze({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] });

const EVENTS = /** @type {const} */ ({
  beforeRequest: 'onBeforeRequest',
  beforeSendHeaders: 'onBeforeSendHeaders',
  headersReceived: 'onHeadersReceived',
});

/** @typedef {keyof typeof EVENTS} HookEvent */
/**
 * What a handler answers: `cancel` stops the request (the first cancel wins and later handlers
 * are not asked). beforeRequest can redirect if no check cancels. The headers replace those
 * the next handler and Electron get. Nothing, or an empty object, leaves the request as it is.
 * @typedef {{ cancel?: boolean, redirectURL?: string, requestHeaders?: Record<string, string | string[]>, responseHeaders?: Record<string, string[]> }} HookResult
 */
/**
 * @typedef {{ url: string, requestHeaders?: Record<string, string | string[]>, responseHeaders?: Record<string, string[]>,
 *   [key: string]: any }} HookDetails
 */
/**
 * @typedef {{ patterns: RegExp[], order: number, seq: number,
 *   handler: (details: HookDetails) => HookResult | void | Promise<HookResult | void> }} Entry
 */

/**
 * A URL pattern as webRequest filters write them (Chrome's match patterns): `<scheme>://<host><path>`.
 * `*` as the scheme is any network scheme, `*` as the host any host, `*.example.com` the name and
 * the names under it. A host without a port matches every port. `*` in the path matches anything.
 * @param {string} pattern
 * @returns {RegExp}
 */
function patternRegExp(pattern) {
  const match = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)$/i.exec(pattern);
  if (!match) throw new Error(`Invalid URL pattern: ${pattern}`);
  const [, scheme, host, rest] = match;
  const escape = (/** @type {string} */ text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const schemes = scheme === '*' ? '(?:https?|wss?)' : escape(scheme.toLowerCase());
  let hosts;
  if (host === '*') hosts = '[^/]*';
  else {
    const [, name, port] = /^(.*?)(?::(\d+|\*))?$/.exec(host) || [];
    const names = name.startsWith('*.') ? `(?:[^/:]*\\.)?${escape(name.slice(2).toLowerCase())}` : escape(name.toLowerCase());
    hosts = names + (port && port !== '*' ? `:${port}` : '(?::\\d+)?');
  }
  const paths = rest.split('*').map(escape).join('.*');
  return new RegExp(`^${schemes}://${hosts}${paths}$`, 'i');
}

/**
 * Response headers with `Connection-Allowlist` set to `value`, in place of the page's own:
 * Chromium reads only the first, and ignores a broken one.
 * @param {Record<string, string[]> | undefined} headers
 * @param {string} value
 */
function withAllowlist(headers, value) {
  const kept = Object.entries(headers || {}).filter(([key]) => key.toLowerCase() !== 'connection-allowlist');
  return { ...Object.fromEntries(kept), 'Connection-Allowlist': [value] };
}

/** @type {WeakMap<object, ReturnType<typeof createHooks>>} */
const bySession = new WeakMap();

/**
 * @param {{ webRequest: Record<string, Function> }} session
 */
function createHooks(session) {
  /** @type {Record<HookEvent, Entry[]>} */
  const entries = { beforeRequest: [], beforeSendHeaders: [], headersReceived: [] };
  let seq = 0;

  /**
   * Runs the handlers in order and answers once. Synchronous handlers answer synchronously, so a
   * request is not held for a turn of the event loop when none of them waits. A handler that
   * throws or rejects cancels the request: a check that failed has not allowed it.
   * @param {HookEvent} event
   * @param {HookDetails} details
   * @param {(result: HookResult) => void} callback
   */
  function run(event, details, callback) {
    const list = entries[event].filter(entry => entry.patterns.some(pattern => pattern.test(details.url)));
    const key = event === 'headersReceived' ? 'responseHeaders' : 'requestHeaders';
    /** @type {HookResult} */
    const answer = {};
    let current = { ...details };
    let index = 0;
    const step = () => {
      for (; index < list.length; index++) {
        let result;
        try {
          result = list[index].handler(current);
        } catch {
          return callback({ cancel: true });
        }
        if (result && typeof (/** @type {any} */ (result)).then === 'function') {
          index++;
          /** @type {Promise<HookResult | void>} */ (result).then(value => { if (apply(value)) step(); }, () => callback({ cancel: true }));
          return;
        }
        if (!apply(/** @type {HookResult | void} */ (result))) return;
      }
      callback(answer);
    };
    /** @param {HookResult | void} result */
    const apply = result => {
      if (result && result.cancel) {
        callback({ cancel: true });
        return false;
      }
      if (result && event === 'beforeRequest' && result.redirectURL) answer.redirectURL = result.redirectURL;
      if (result && event !== 'beforeRequest' && result[key]) {
        answer[key] = /** @type {any} */ (result[key]);
        current = { ...current, [key]: result[key] };
      }
      return true;
    };
    step();
  }

  /**
   * Adds a handler. Lower `order` runs first; handlers of the same order run in the order they
   * were added. The outbound check uses a low order, so a denied request reaches no other handler.
   * @param {HookEvent} event
   * @param {{ urls: string[] }} filter
   * @param {Entry['handler']} handler
   * @param {{ order?: number }} [options]
   * @returns {() => void} removes the handler
   */
  function add(event, filter, handler, { order = 0 } = {}) {
    if (!EVENTS[event]) throw new Error(`Unknown webRequest event: ${event}`);
    const list = entries[event];
    if (!list.length) session.webRequest[EVENTS[event]](NETWORK_FILTER, (/** @type {HookDetails} */ details, /** @type {(result: HookResult) => void} */ callback) => run(event, details, callback));
    const entry = { patterns: filter.urls.map(patternRegExp), order, seq: seq++, handler };
    list.push(entry);
    list.sort((a, b) => a.order - b.order || a.seq - b.seq);
    return () => {
      const at = list.indexOf(entry);
      if (at >= 0) list.splice(at, 1);
    };
  }

  return { add };
}

/**
 * The shared hooks of a session, created on first use.
 * @param {any} session
 */
function requestHooks(session) {
  let hooks = bySession.get(session);
  if (!hooks) {
    hooks = createHooks(session);
    bySession.set(session, hooks);
  }
  return hooks;
}

module.exports = { NETWORK_FILTER, patternRegExp, requestHooks, withAllowlist };
