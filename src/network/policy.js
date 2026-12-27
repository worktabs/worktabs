// The outbound rules (docs/outbound.md): reading the rules file, the mode and rule that apply to a
// connection, and what Monitor records. In the modes that block, the core decides
// (native/core/src/policy), and what it answers has the shape of `Decision`.
const crypto = require('node:crypto');
const { addressClass, cidrCovers, formatIp, parseCidr, parseIp } = require('./addresses');
const { PROTOCOLS, hostMatches, normalizeHost, parseDestination, parseHostPattern, parsePortRange } = require('./destinations');

const MODES = ['monitor', 'standard', 'strict', 'offline'];
const DEFAULT_MODE = 'monitor';
const VERSION = 1;
const MAX_RULES = 2000;

/** @typedef {import('./destinations').Destination} Destination */
/** @typedef {import('./addresses').Ip} Ip */
/** @typedef {'monitor' | 'standard' | 'strict' | 'offline'} Mode */
/**
 * Where a rule or mode applies. Repositories and worktrees are named as Worktabs stores them
 * (the repository's id and the worktree's folder), and compared exactly.
 * @typedef {{ kind: 'app' } | { kind: 'repository', repository: string } | { kind: 'worktree', folder: string }} Scope
 */
/**
 * @typedef {{
 *   id: string, action: 'allow' | 'deny', scope: Scope,
 *   host: { host: string, subdomains: boolean } | null, cidr: import('./addresses').Cidr | null,
 *   protocols: string[] | null, ports: [number, number][] | null, internal: boolean,
 * }} Rule
 */
/**
 * An upstream proxy the user runs or was given, such as a corporate proxy or a separate app that
 * makes the real connections. Worktabs never sets or rewrites the proxy variables or settings
 * that send traffic to it; declaring it here only tells the rules what a connection to it is.
 * @typedef {{ host: string, port: number }} UpstreamProxy
 */
/**
 * @typedef {{ version: number, mode: Mode, scopes: { scope: Scope, mode: Mode }[], rules: Rule[], proxies: UpstreamProxy[] }} Policy
 */
/**
 * Who opens a connection. `app` is Worktabs itself (its pages, update checks and other jobs
 * that belong to no worktree). `workload` is code-server, an extension, an agent, a terminal or
 * a Worktabs job for one worktree, such as a fetch, with the scope it was started in. `unknown`
 * is anything that cannot be attributed: it gets the app's rules, never a tab's.
 * `launch` names one start of the workload, so an approval cannot outlive it.
 * @typedef {{ kind: 'app' | 'workload' | 'unknown', repository?: string, worktree?: string, launch?: string }} Source
 */
/**
 * @typedef {'local-service' | 'rule-allow' | 'rule-deny' | 'default-allow' | 'approval' | 'not-allowed' |
 *   'internal-address' | 'offline' | 'unknown-source' | 'invalid-request' | 'policy-unavailable' | 'monitor' |
 *   'upstream-proxy' | 'proxy-target-unknown' | 'core-unavailable' | 'bypass'} Reason
 */
/**
 * What to do with the connection. In Monitor, `action` is always `allow` and `matched` says
 * what the rules alone would have done, for the history. `addresses` are those of the request
 * that may be connected to (the others were denied); `unresolved` says the request had none,
 * so rules on ranges and internal addresses could not be applied. `via` is `upstream-proxy`
 * when the connection goes to a declared upstream proxy: another app makes the real connection.
 * @typedef {{
 *   action: 'allow' | 'deny' | 'prompt', reason: Reason, mode: Mode | null, rule: string | null,
 *   scope: string | null, addresses: string[], unresolved: boolean, approval: string | null,
 *   via: 'upstream-proxy' | null, matched?: { action: 'allow' | 'deny', reason: Reason, rule: string | null },
 * }} Decision
 */
/** @typedef {{ protocol?: string, host: string, port: number }} LocalService */

/** @param {Scope} scope */
function scopeKey(scope) {
  if (scope.kind === 'repository') return `repository:${scope.repository}`;
  if (scope.kind === 'worktree') return `worktree:${scope.folder}`;
  return 'app';
}

/**
 * The scopes that apply to a source, most specific first. Only a workload has a repository and
 * a worktree: an unknown source must never borrow the scope of the tab in front.
 * @param {Source} source
 * @returns {Scope[]}
 */
function scopeChain(source) {
  /** @type {Scope[]} */
  const chain = [];
  if (source.kind === 'workload') {
    if (source.worktree) chain.push({ kind: 'worktree', folder: source.worktree });
    if (source.repository) chain.push({ kind: 'repository', repository: source.repository });
  }
  chain.push({ kind: 'app' });
  return chain;
}

/** The policy of a user who has no rules file: Monitor, which blocks nothing. */
function defaultPolicy() {
  return /** @type {Policy} */ ({ version: VERSION, mode: DEFAULT_MODE, scopes: [], rules: [], proxies: [] });
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value */
const nonEmpty = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);

/**
 * The scope named by `repository` or `worktree` on an entry, or the app's when neither is.
 * @param {Record<string, unknown>} entry
 * @param {string} at
 * @param {{ path: string, message: string }[]} errors
 * @returns {Scope | null}
 */
function entryScope(entry, at, errors) {
  if (entry.repository !== undefined && entry.worktree !== undefined) {
    errors.push({ path: at, message: 'Use either repository or worktree, not both.' });
    return null;
  }
  for (const key of ['repository', 'worktree']) {
    if (entry[key] !== undefined && !nonEmpty(entry[key])) {
      errors.push({ path: `${at}.${key}`, message: `${key} must be a non-empty string.` });
      return null;
    }
  }
  if (entry.repository !== undefined) return { kind: 'repository', repository: /** @type {string} */ (entry.repository) };
  if (entry.worktree !== undefined) return { kind: 'worktree', folder: /** @type {string} */ (entry.worktree) };
  return { kind: 'app' };
}

/**
 * @param {Record<string, unknown>} entry
 * @param {string[]} keys
 * @param {string} at
 * @param {{ path: string, message: string }[]} errors
 */
function unknownKeys(entry, keys, at, errors) {
  for (const key of Object.keys(entry)) if (!keys.includes(key)) errors.push({ path: at ? `${at}.${key}` : key, message: 'Unknown field.' });
}

/**
 * @param {unknown} value
 * @param {string} at
 * @param {{ path: string, message: string }[]} errors
 * @returns {Rule | null}
 */
function parseRule(value, at, errors) {
  if (!isObject(value)) {
    errors.push({ path: at, message: 'A rule must be an object.' });
    return null;
  }
  const before = errors.length;
  unknownKeys(value, ['id', 'action', 'host', 'cidr', 'protocols', 'ports', 'internal', 'repository', 'worktree', 'note'], at, errors);
  if (!nonEmpty(value.id) || /** @type {string} */ (value.id).length > 128) errors.push({ path: `${at}.id`, message: 'id must be a non-empty string of at most 128 characters.' });
  if (value.action !== 'allow' && value.action !== 'deny') errors.push({ path: `${at}.action`, message: 'action must be "allow" or "deny".' });
  if ((value.host === undefined) === (value.cidr === undefined)) errors.push({ path: at, message: 'A rule needs either host or cidr.' });
  const host = value.host === undefined ? null : parseHostPattern(value.host);
  if (value.host !== undefined && !host) errors.push({ path: `${at}.host`, message: 'host must be a host name, *.name or an IP address.' });
  const cidr = value.cidr === undefined ? null : parseCidr(value.cidr);
  if (value.cidr !== undefined && !cidr) errors.push({ path: `${at}.cidr`, message: 'cidr must be an address or address/prefix with no host bits set.' });
  let protocols = null;
  if (value.protocols !== undefined) {
    if (!Array.isArray(value.protocols) || !value.protocols.length || !value.protocols.every(p => PROTOCOLS.includes(p))) {
      errors.push({ path: `${at}.protocols`, message: `protocols must be a non-empty list of ${PROTOCOLS.join(', ')}.` });
    } else protocols = [...value.protocols];
  }
  let ports = null;
  if (value.ports !== undefined) {
    const ranges = Array.isArray(value.ports) && value.ports.length ? value.ports.map(parsePortRange) : [null];
    if (ranges.some(range => !range)) errors.push({ path: `${at}.ports`, message: 'ports must be a non-empty list of ports (1-65535) or "from-to" ranges.' });
    else ports = ranges;
  }
  if (value.internal !== undefined && typeof value.internal !== 'boolean') errors.push({ path: `${at}.internal`, message: 'internal must be true or false.' });
  // A rule on a range or an address already says which addresses it means, internal or not.
  if (value.internal === true && (value.action !== 'allow' || !host || parseIp(host.host))) {
    errors.push({ path: `${at}.internal`, message: 'internal is only for allow rules on host names.' });
  }
  if (value.note !== undefined && !(typeof value.note === 'string' && value.note.length <= 500)) errors.push({ path: `${at}.note`, message: 'note must be a string of at most 500 characters.' });
  const scope = entryScope(value, at, errors);
  if (errors.length > before) return null;
  return {
    id: /** @type {string} */ (value.id), action: /** @type {'allow' | 'deny'} */ (value.action), scope,
    host, cidr, protocols, ports, internal: value.internal === true,
  };
}

/**
 * Reads the rules file. Every problem is reported with where it is, and a file with any problem
 * gives no policy: applying part of it could allow what a dropped deny rule was there to stop.
 * @param {string} text
 * @returns {{ policy: Policy | null, errors: { path: string, message: string }[] }}
 */
function parsePolicy(text) {
  /** @type {{ path: string, message: string }[]} */
  const errors = [];
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { policy: null, errors: [{ path: '', message: `Not valid JSON: ${error.message}` }] };
  }
  if (!isObject(value)) return { policy: null, errors: [{ path: '', message: 'The rules file must be an object.' }] };
  unknownKeys(value, ['version', 'mode', 'scopes', 'rules', 'proxies'], '', errors);
  if (value.version !== VERSION) errors.push({ path: 'version', message: `version must be ${VERSION}.` });
  const mode = value.mode === undefined ? DEFAULT_MODE : value.mode;
  if (!MODES.includes(/** @type {string} */ (mode))) errors.push({ path: 'mode', message: `mode must be one of ${MODES.join(', ')}.` });
  /** @type {{ scope: Scope, mode: Mode }[]} */
  const scopes = [];
  const scopeList = value.scopes === undefined ? [] : value.scopes;
  if (!Array.isArray(scopeList)) errors.push({ path: 'scopes', message: 'scopes must be a list.' });
  else scopeList.forEach((entry, i) => {
    const at = `scopes[${i}]`;
    if (!isObject(entry)) return errors.push({ path: at, message: 'A scope must be an object.' });
    unknownKeys(entry, ['repository', 'worktree', 'mode'], at, errors);
    if (!MODES.includes(/** @type {string} */ (entry.mode))) errors.push({ path: `${at}.mode`, message: `mode must be one of ${MODES.join(', ')}.` });
    const scope = entryScope(entry, at, errors);
    if (scope && scope.kind === 'app') errors.push({ path: at, message: 'A scope needs repository or worktree; set the app\'s mode with mode.' });
    else if (scope && scopes.some(other => scopeKey(other.scope) === scopeKey(scope))) errors.push({ path: at, message: 'This scope is listed twice.' });
    else if (scope) scopes.push({ scope, mode: /** @type {Mode} */ (entry.mode) });
  });
  /** @type {Rule[]} */
  const rules = [];
  const ruleList = value.rules === undefined ? [] : value.rules;
  if (!Array.isArray(ruleList) || ruleList.length > MAX_RULES) errors.push({ path: 'rules', message: `rules must be a list of at most ${MAX_RULES}.` });
  else ruleList.forEach((entry, i) => {
    const rule = parseRule(entry, `rules[${i}]`, errors);
    if (rule && rules.some(other => other.id === rule.id)) errors.push({ path: `rules[${i}].id`, message: 'Another rule has this id.' });
    else if (rule) rules.push(rule);
  });
  /** @type {UpstreamProxy[]} */
  const proxies = [];
  const proxyList = value.proxies === undefined ? [] : value.proxies;
  if (!Array.isArray(proxyList)) errors.push({ path: 'proxies', message: 'proxies must be a list.' });
  else proxyList.forEach((entry, i) => {
    const at = `proxies[${i}]`;
    if (!isObject(entry)) return errors.push({ path: at, message: 'A proxy must be an object.' });
    unknownKeys(entry, ['host', 'port'], at, errors);
    const proxy = parseDestination({ protocol: 'tcp', host: entry.host, port: entry.port });
    if (!proxy) errors.push({ path: at, message: 'A proxy needs a host and a port (1-65535).' });
    else if (proxies.some(other => other.host === proxy.host && other.port === proxy.port)) errors.push({ path: at, message: 'This proxy is listed twice.' });
    else proxies.push({ host: proxy.host, port: proxy.port });
  });
  if (errors.length) return { policy: null, errors };
  return { policy: { version: VERSION, mode: /** @type {Mode} */ (mode), scopes, rules, proxies }, errors };
}

/** @param {string} text */
const digest = text => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Reads the rules file against the digest of the last version Worktabs wrote or the user
 * confirmed. Workloads run as the same user and can write the file, so a change Worktabs did not
 * make must not take effect until the user confirms it in Worktabs (`changed`). A missing file
 * is the default policy only when no file was ever trusted: deleting a trusted file is a change.
 * @param {string | null} text the file, or null when there is none
 * @param {string | null} trusted the digest of the trusted version, or null when there is none
 * @returns {{ status: 'default' | 'trusted' | 'changed' | 'invalid', policy: Policy | null, digest: string | null,
 *   errors: { path: string, message: string }[] }}
 */
function loadPolicy(text, trusted) {
  if (text === null) {
    return { status: trusted ? 'changed' : 'default', policy: trusted ? null : defaultPolicy(), digest: null, errors: [] };
  }
  const { policy, errors } = parsePolicy(text);
  const sum = digest(text);
  if (!policy) return { status: 'invalid', policy: null, digest: sum, errors };
  return { status: sum === trusted ? 'trusted' : 'changed', policy: sum === trusted ? policy : null, digest: sum, errors };
}

/**
 * @param {Policy} policy
 * @param {Scope[]} chain
 * @returns {{ mode: Mode, scope: string }}
 */
function modeFor(policy, chain) {
  for (const scope of chain) {
    const entry = policy.scopes.find(other => scopeKey(other.scope) === scopeKey(scope));
    if (entry) return { mode: entry.mode, scope: scopeKey(scope) };
  }
  return { mode: policy.mode, scope: 'app' };
}

/**
 * The mode that applies to a source: its worktree's, else its repository's, else the app's.
 * @param {Policy} policy
 * @param {Source} source
 * @returns {Mode}
 */
function modeOf(policy, source) {
  return modeFor(policy, scopeChain(source)).mode;
}

/**
 * @param {Rule} rule
 * @param {Destination} destination
 * @param {Ip | null} address
 */
function ruleMatches(rule, destination, address) {
  if (rule.protocols && !rule.protocols.includes(destination.protocol)) return false;
  if (rule.ports && !rule.ports.some(([from, to]) => destination.port >= from && destination.port <= to)) return false;
  if (rule.host) return hostMatches(rule.host, destination.host);
  return Boolean(address && cidrCovers(rule.cidr, address));
}

/**
 * The rule that decides, most specific scope first. Within one scope a deny wins over an allow,
 * so adding an allow never undoes a deny beside it. In Strict and Offline, a name rule allows
 * only public addresses unless it says `internal`, so a name cannot be pointed at an internal
 * address to pass. Standard (and Monitor, which records Standard's result) allows by default, so
 * there the rule keeps its place in the scope order instead.
 * @param {Policy} policy
 * @param {Scope[]} chain
 * @param {Destination} destination
 * @param {Ip | null} address
 * @param {boolean} internal true only in Strict and Offline, for an internal address
 */
function ruleFor(policy, chain, destination, address, internal) {
  for (const scope of chain) {
    const key = scopeKey(scope);
    const matching = policy.rules.filter(rule => scopeKey(rule.scope) === key && ruleMatches(rule, destination, address) &&
      (rule.action === 'deny' || !internal || !rule.host || rule.internal || parseIp(rule.host.host)));
    const rule = matching.find(r => r.action === 'deny') || matching[0];
    if (rule) return { rule, scope: key };
  }
  return null;
}

/**
 * Whether a destination is one of the exact local endpoints given, which are allowed in every
 * mode. The caller has no resolved address, so a name counts only when it always means this
 * machine: localhost and the names under it (RFC 6761), which Chromium resolves without DNS.
 * @param {LocalService[]} services
 * @param {Destination} destination
 */
function isLocalService(services, destination) {
  const address = parseIp(destination.host);
  if (address ? addressClass(address, []) !== 'loopback' : destination.host !== 'localhost' && !destination.host.endsWith('.localhost')) return false;
  return services.some(service => (!service.protocol || service.protocol === destination.protocol) &&
    service.port === destination.port && normalizeHost(service.host) === destination.host);
}

/**
 * @param {Partial<Decision> & { action: Decision['action'], reason: Reason }} fields
 * @returns {Decision}
 */
function decision(fields) {
  return { mode: null, rule: null, scope: null, addresses: [], unresolved: false, approval: null, via: null, ...fields };
}

/**
 * The rule that decides a connection to `destination`, without looking its name up, and the mode
 * it is decided in. Null when no rule does, also where Offline ignores an allow for a destination
 * that is not internal. This is for showing and recording. What may go out in a mode that blocks is
 * the core's decision.
 * @param {Policy} policy
 * @param {Source} source
 * @param {Destination} destination
 * @param {string[]} [hostAddresses]
 * @returns {{ mode: Mode, rule: Rule | null, scope: string | null, proxy: boolean }}
 */
function matchRule(policy, source, destination, hostAddresses = []) {
  const chain = scopeChain(source);
  const { mode, scope } = modeFor(policy, chain);
  const proxy = policy.proxies.some(item => item.host === destination.host && item.port === destination.port);
  const address = parseIp(destination.host);
  // A declared proxy's address is not judged as an internal destination.
  const internal = !proxy && address !== null && addressClass(address, hostAddresses) !== 'public';
  const match = ruleFor(policy, chain, destination, address, internal && (mode === 'strict' || mode === 'offline'));
  if (!match || (mode === 'offline' && match.rule.action === 'allow' && !internal)) return { mode, rule: null, scope: proxy ? null : scope, proxy };
  return { mode, ...match, proxy };
}

/**
 * What Monitor records for a connection: it goes, and `matched` says what the rules would have done
 * in Standard. Monitor blocks nothing, so it does not need the core.
 * @param {Policy} policy
 * @param {Source} source in Monitor
 * @param {Destination} destination
 * @param {string[]} [hostAddresses]
 * @returns {Decision}
 */
function monitorDecision(policy, source, destination, hostAddresses) {
  const { mode, rule, scope, proxy } = matchRule(policy, source, destination, hostAddresses);
  const address = parseIp(destination.host);
  /** @type {Reason} */
  const reason = rule ? (rule.action === 'deny' ? 'rule-deny' : 'rule-allow') : proxy ? 'upstream-proxy' : 'default-allow';
  return decision({
    action: 'allow', reason: 'monitor', mode, rule: rule ? rule.id : null, scope, via: proxy ? 'upstream-proxy' : null,
    addresses: address ? [formatIp(address)] : [], unresolved: !address,
    matched: { action: rule && rule.action === 'deny' ? 'deny' : 'allow', reason, rule: rule ? rule.id : null },
  });
}

module.exports = {
  DEFAULT_MODE, MODES, decision, defaultPolicy, isLocalService, loadPolicy, matchRule, modeFor, modeOf, monitorDecision, parsePolicy, scopeChain, scopeKey,
};
