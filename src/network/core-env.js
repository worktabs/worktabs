// @ts-check
'use strict';

// The proxy variables a local tab gets when outbound recording is on (docs/outbound.md#the-core),
// and the user's own proxy read from the variables the tab would otherwise have had.
// Testable without Electron.

const fs = require('fs');
const path = require('path');

const PROXY_NAMES = ['http_proxy', 'https_proxy', 'all_proxy'];

/**
 * The loopback address the core listens on. Codex's Windows sandbox opens its firewall for the
 * ports of proxy variables that name 127.0.0.1 or localhost. That would give the commands it
 * runs with networking off a way out through the core, and Codex would ask for administrator
 * rights whenever the port changes: at each start, and between tabs. It leaves every other
 * loopback address blocked for those commands. macOS has only 127.0.0.1 without extra setup.
 * @param {string} platform
 */
function proxyAddress(platform) {
  return platform === 'win32' ? '127.0.0.2' : '127.0.0.1';
}

/**
 * The user's own proxy:
 * - `none`: the tab connects directly today.
 * - `http`: one plain http:// proxy for everything, which the core can chain through, with a
 *   Basic login if its URL has one.
 * - `unsupported`: a proxy the core cannot chain through. The tab then starts without the core's
 *   variables, as it always did, and coverage says why (`reason`).
 * @typedef {{ kind: 'none' } | { kind: 'http', url: string } | { kind: 'unsupported', reason: UpstreamProblem }} Upstream
 * @typedef {'upstream-socks' | 'upstream-https' | 'upstream-pac' | 'upstream-mixed' | 'upstream-invalid' | 'upstream-auth'} UpstreamProblem
 */

/**
 * The values of a variable in any spelling of its name: the environment of a process may have
 * `HTTPS_PROXY` and `https_proxy` both, and tools differ in which they read.
 * @param {Record<string, string | undefined>} env
 * @param {string} name lower case
 */
function variants(env, name) {
  return Object.keys(env).filter((key) => key.toLowerCase() === name);
}

/**
 * @param {string} value
 * @returns {Upstream}
 */
function classify(value) {
  // curl takes a proxy without a scheme as http://.
  const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    return { kind: 'unsupported', reason: 'upstream-invalid' };
  }
  if (/^socks/.test(url.protocol)) return { kind: 'unsupported', reason: 'upstream-socks' };
  if (url.protocol === 'https:') return { kind: 'unsupported', reason: 'upstream-https' };
  if (url.protocol !== 'http:' || !url.hostname || url.search || url.hash) return { kind: 'unsupported', reason: 'upstream-invalid' };
  // A proxy auto-config file is a script that picks proxies per URL, which the core cannot run.
  if (url.pathname !== '/' && url.pathname !== '') {
    return { kind: 'unsupported', reason: /\.(pac|dat)$/i.test(url.pathname) ? 'upstream-pac' : 'upstream-invalid' };
  }
  return { kind: 'http', url: `${url.protocol}//${url.username || url.password ? `${url.username}:${url.password}@` : ''}${url.host}` };
}

/**
 * The user's own proxy, from the variables a tab would get without the core.
 * @param {Record<string, string | undefined>} env
 * @returns {Upstream}
 */
function readUpstream(env) {
  const values = new Set();
  for (const name of PROXY_NAMES) {
    for (const key of variants(env, name)) {
      const value = (env[key] || '').trim();
      if (value) values.add(value);
    }
  }
  if (!values.size) return { kind: 'none' };
  const found = [...values].map(classify);
  const problem = found.find((item) => item.kind === 'unsupported');
  if (problem) return problem;
  const urls = new Set(found.map((item) => item.kind === 'http' ? item.url : ''));
  // Different proxies for http and https (or ALL_PROXY): the core has one upstream per scope.
  if (urls.size > 1) return { kind: 'unsupported', reason: 'upstream-mixed' };
  return found[0];
}

/**
 * The upstream without its login, for logs and the coverage report.
 * @param {string} url
 */
function upstreamLabel(url) {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * The variables for one scope. The token rides in the URL as the proxy credential. Loopback
 * stays direct, so the tab's code-server, hooks, local MCP and the services it starts on this
 * machine never go through the proxy, and so do the user's own NO_PROXY entries, as before.
 * Each spelling the base environment already has is replaced too, so no old value is left for
 * a tool that reads another spelling.
 * @param {{ address: string, port: number, token: string, base: Record<string, string | undefined>, local?: string[], nodeEnvProxy?: boolean }} options
 * @returns {Record<string, string>}
 */
function proxyEnv({ address, port, token, base, local = [], nodeEnvProxy = false }) {
  const http = `http://wt:${token}@${address}:${port}`;
  const socks = `socks5h://wt:${token}@${address}:${port}`;
  const own = variants(base, 'no_proxy').flatMap((key) => (base[key] || '').split(',')).map((s) => s.trim()).filter(Boolean);
  const noProxy = [...new Set(['localhost', '127.0.0.1', '::1', ...local, ...own])].join(',');
  /** @type {Record<string, string>} */
  const values = { http_proxy: http, https_proxy: http, all_proxy: socks, no_proxy: noProxy };
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(values)) {
    for (const key of [name, name.toUpperCase(), ...variants(base, name)]) env[key] = value;
  }
  if (nodeEnvProxy) env.NODE_USE_ENV_PROXY = '1';
  return env;
}

/** @type {Map<string, boolean>} */
const envProxySupport = new Map();

/**
 * Whether the Node that code-server brings follows the proxy variables in `fetch` and
 * `http.request` when NODE_USE_ENV_PROXY=1 is set: Node 24 and later. Read from code-server's
 * package.json (`engines.node`), which names the major version of the Node it ships. Unknown is
 * false: the flag is left out rather than set for a Node that may treat it otherwise.
 * @param {string | undefined} codeServerDir
 * @param {(file: string) => string} [read]
 */
function supportsEnvProxy(codeServerDir, read = (file) => fs.readFileSync(file, 'utf8')) {
  if (!codeServerDir) return false;
  const cached = envProxySupport.get(codeServerDir);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    const engine = String(JSON.parse(read(path.join(codeServerDir, 'package.json')))?.engines?.node ?? '');
    const major = Number(/^\D*(\d+)/.exec(engine)?.[1]);
    supported = major >= 24;
  } catch {}
  envProxySupport.set(codeServerDir, supported);
  return supported;
}

module.exports = { proxyAddress, proxyEnv, readUpstream, supportsEnvProxy, upstreamLabel };
