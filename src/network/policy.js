// The outbound rules: reading the rules file, and deciding one connection (docs/outbound.md).
// Nothing here connects, resolves or blocks: the enforcement layers ask, and act on the answer.
const crypto = require('node:crypto');
const { addressClass, cidrCovers, formatIp, isHostAddress, parseCidr, parseIp } = require('./addresses');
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
 * One connection to decide. `addresses` are the addresses the caller resolved and will connect
 * to; leave them out when the caller cannot know them before connecting (Chromium resolves by
 * itself), and the decision says so. A redirect is a new request for its new destination.
 * When `destination` is a declared upstream proxy, `target` is where the proxy is asked to
 * connect, if the caller sees it before the request reaches the proxy (a CONNECT line or an
 * absolute URL). Leave it out when the caller sees only the connection to the proxy.
 * @typedef {{ source: Source, destination: Destination, addresses?: string[], target?: Destination }} Request
 */
/**
 * @typedef {'local-service' | 'rule-allow' | 'rule-deny' | 'default-allow' | 'approval' | 'not-allowed' |
 *   'internal-address' | 'offline' | 'unknown-source' | 'invalid-request' | 'policy-unavailable' | 'monitor' |
 *   'upstream-proxy' | 'proxy-target-unknown'} Reason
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
/**
 * @typedef {{
 *   localServices?: LocalService[], hostAddresses?: string[], approvals?: Approvals, now?: number,
 * }} Context
 */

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
 * One-time approvals. Each is for one operation: one destination (protocol, host and port) from
 * one scope in one launch, until it expires. The first connection that uses it consumes it, a
 * different scope or launch never matches it, and a new launch of the same workload needs a new
 * approval. Only Worktabs' own UI grants them: nothing a workload sends can create one.
 */
class Approvals {
  constructor() {
    /** @type {Map<string, { key: string, launch: string, expiresAt: number }>} */
    this.grants = new Map();
    this.next = 1;
  }

  /**
   * @param {Source} source
   * @param {Destination} destination
   */
  static key(source, destination) {
    const scope = scopeKey(scopeChain(source)[0]);
    return JSON.stringify([source.kind, scope, source.launch, destination.protocol, destination.host, destination.port]);
  }

  /**
   * @param {{ source: Source, destination: Destination, expiresAt: number }} grant
   * @returns {string | null} its id, or null for a source that cannot be approved
   */
  grant({ source, destination, expiresAt }) {
    if (!approvable(source)) return null;
    const id = `approval-${this.next++}`;
    this.grants.set(id, { key: Approvals.key(source, destination), launch: source.launch, expiresAt });
    return id;
  }

  /**
   * The id of an unexpired approval for this request, without consuming it.
   * @param {Source} source
   * @param {Destination} destination
   * @param {number} now
   */
  find(source, destination, now) {
    if (!approvable(source)) return null;
    const key = Approvals.key(source, destination);
    for (const [id, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(id);
      else if (grant.key === key) return id;
    }
    return null;
  }

  /** @param {string} id */
  consume(id) {
    return this.grants.delete(id);
  }

  /**
   * Called when a launch ends, so its approvals cannot pass to whatever runs next.
   * @param {string} launch
   */
  revokeLaunch(launch) {
    for (const [id, grant] of this.grants) if (grant.launch === launch) this.grants.delete(id);
  }
}

/**
 * Only a known source with a launch can be asked about: the approval must bind to it.
 * @param {Source} source
 */
function approvable(source) {
  return (source.kind === 'workload' || source.kind === 'app') && typeof source.launch === 'string' && source.launch.length > 0;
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
 * @param {LocalService[]} services
 * @param {Destination} destination
 * @param {(Ip | null)[]} addresses
 * @param {string[]} hostAddresses
 */
function isLocalService(services, destination, addresses, hostAddresses) {
  return services.some(service => (!service.protocol || service.protocol === destination.protocol) &&
    service.port === destination.port && normalizeHost(service.host) === destination.host) &&
    // A local service by name must still resolve to this machine. Without addresses that is known
    // only for localhost and the names under it, which always mean loopback (RFC 6761, and
    // Chromium resolves them so without asking DNS).
    addresses.every(address => address ? addressClass(address) === 'loopback' || isHostAddress(address, hostAddresses) :
      destination.host === 'localhost' || destination.host.endsWith('.localhost'));
}

/**
 * @param {Partial<Decision> & { action: Decision['action'], reason: Reason }} fields
 * @returns {Decision}
 */
function decision(fields) {
  return { mode: null, rule: null, scope: null, addresses: [], unresolved: false, approval: null, via: null, ...fields };
}

/**
 * Decides one connection. Each address the caller will connect to is judged by itself, and only
 * the allowed ones are returned, so a caller that connects to them uses the addresses that were
 * judged and a second lookup cannot swap in another (DNS rebinding).
 *
 * The local services the tab needs are allowed in every mode, ahead of any rule, and only as the
 * exact endpoints given: there is no exception for local networks as a whole.
 * @param {Policy | null} policy null when no policy can be applied (an invalid or untrusted file)
 * @param {Request} request
 * @param {Context} [context]
 * @returns {Decision}
 */
function evaluate(policy, request, context = {}) {
  const { localServices = [], hostAddresses = [], approvals, now = Date.now() } = context;
  const destination = request && request.destination && parseDestination(request.destination);
  const source = request && request.source;
  if (!destination || !source || !['app', 'workload', 'unknown'].includes(source.kind)) return decision({ action: 'deny', reason: 'invalid-request' });
  const literal = parseIp(destination.host);
  const given = literal ? [literal] : (request.addresses || []).map(parseIp);
  if (given.some(address => !address)) return decision({ action: 'deny', reason: 'invalid-request' });
  /** @type {(Ip | null)[]} */
  const addresses = given.length ? given : [null];
  const unresolved = addresses[0] === null;
  const all = given.map(formatIp);
  if (isLocalService(localServices, destination, addresses, hostAddresses)) {
    return decision({ action: 'allow', reason: 'local-service', addresses: all, unresolved });
  }
  if (!policy) return decision({ action: 'deny', reason: 'policy-unavailable', unresolved });
  const chain = scopeChain(source);
  const { mode, scope: modeScope } = modeFor(policy, chain);
  if (policy.proxies.some(proxy => proxy.host === destination.host && proxy.port === destination.port)) {
    return throughProxy(policy, request, context, { mode, chain, destination, addresses, all });
  }
  if (request.target !== undefined) return decision({ action: 'deny', reason: 'invalid-request' });
  const approval = mode === 'strict' && approvals ? approvals.find(source, destination, now) : null;
  const judged = addresses.map(address => {
    const internal = Boolean(address) && addressClass(address, hostAddresses) !== 'public';
    const match = ruleFor(policy, chain, destination, address, internal && (mode === 'strict' || mode === 'offline'));
    return { address, ...judge(mode === 'monitor' ? 'standard' : mode, match, internal, approval, source) };
  });
  const allowed = judged.filter(item => item.action === 'allow');
  const chosen = allowed[0] || judged.find(item => item.action === 'prompt') || judged[0];
  const result = decision({
    action: chosen.action, reason: chosen.reason, mode, rule: chosen.rule, scope: chosen.scope || modeScope,
    addresses: allowed.filter(item => item.address).map(item => formatIp(item.address)), unresolved,
  });
  if (mode === 'monitor') {
    return { ...result, action: 'allow', reason: 'monitor', addresses: all,
      matched: { action: chosen.action === 'deny' ? 'deny' : 'allow', reason: chosen.reason, rule: chosen.rule } };
  }
  // The approval is used when any address returned depends on it, not only the first.
  if (allowed.some(item => item.reason === 'approval')) {
    approvals.consume(approval);
    result.approval = approval;
  }
  return result;
}

/**
 * A connection to a declared upstream proxy. The proxy's address is not judged as an internal
 * destination, which would stop all traffic through it, and the proxy is not an allow for
 * everything it relays either:
 * - With a target, the rules decide the target as if it were connected to directly. The proxy
 *   resolves it, so its addresses are never known here (`unresolved`).
 * - Without one, only a rule on the proxy endpoint itself decides. Otherwise Monitor and Standard
 *   allow it, Strict denies it (an approval would cover whatever the proxy relays), and Offline
 *   denies it, since the proxy leads out.
 * @param {Policy} policy
 * @param {Request} request
 * @param {Context} context
 * @param {{ mode: Mode, chain: Scope[], destination: Destination, addresses: (Ip | null)[], all: string[] }} hop
 * @returns {Decision}
 */
function throughProxy(policy, request, context, { mode, chain, destination, addresses, all }) {
  const via = /** @type {'upstream-proxy'} */ ('upstream-proxy');
  const unresolved = addresses[0] === null;
  // Each address of the proxy is judged by itself, as for any destination, and only the allowed
  // ones are returned. A rule on the proxy endpoint applies to every hop to it.
  const hops = addresses.map(address => {
    const match = ruleFor(policy, chain, destination, address, false);
    return { address, match, rule: match ? match.rule.id : null, scope: match ? match.scope : null };
  });
  /** @param {typeof hops} items */
  const formatted = items => items.filter(item => item.address).map(item => formatIp(item.address));
  if (request.target !== undefined) {
    const target = request.target && parseDestination(request.target);
    if (!target) return decision({ action: 'deny', reason: 'invalid-request', via });
    const open = hops.filter(item => !item.match || item.match.rule.action !== 'deny');
    if (!open.length) {
      const denied = { mode, rule: hops[0].rule, scope: hops[0].scope, via, unresolved };
      if (mode !== 'monitor') return decision({ ...denied, action: 'deny', reason: 'rule-deny' });
      return decision({ ...denied, action: 'allow', reason: 'monitor', addresses: all, unresolved: true,
        matched: { action: 'deny', reason: 'rule-deny', rule: hops[0].rule } });
    }
    // The target is decided by itself: not as a local service (it is the proxy's machine that
    // would connect to it), and not as another proxy hop.
    const inner = evaluate({ ...policy, proxies: [] }, { source: request.source, destination: target }, { ...context, localServices: [] });
    const addressesOut = inner.action !== 'allow' ? [] : mode === 'monitor' ? all : formatted(open);
    return { ...inner, addresses: addressesOut, unresolved: true, via };
  }
  const judged = hops.map(item => {
    /** @type {{ action: 'allow' | 'deny', reason: Reason }} */
    let result;
    if (item.match && item.match.rule.action === 'deny') result = { action: 'deny', reason: 'rule-deny' };
    else if (mode === 'offline') result = { action: 'deny', reason: 'offline' };
    else if (item.match) result = { action: 'allow', reason: 'rule-allow' };
    else if (mode === 'strict') result = { action: 'deny', reason: 'proxy-target-unknown' };
    else result = { action: 'allow', reason: 'upstream-proxy' };
    return { ...item, ...result };
  });
  const allowed = judged.filter(item => item.action === 'allow');
  const chosen = allowed[0] || judged[0];
  const base = { mode, rule: chosen.rule, scope: chosen.scope, via, unresolved };
  if (mode === 'monitor') {
    return decision({ ...base, action: 'allow', reason: 'monitor', addresses: all, matched: { action: chosen.action, reason: chosen.reason, rule: chosen.rule } });
  }
  return decision({ ...base, action: chosen.action, reason: chosen.reason, addresses: formatted(allowed) });
}

/**
 * @param {Mode} mode not monitor
 * @param {{ rule: Rule, scope: string } | null} match
 * @param {boolean} internal
 * @param {string | null} approval
 * @param {Source} source
 * @returns {{ action: Decision['action'], reason: Reason, rule: string | null, scope: string | null }}
 */
function judge(mode, match, internal, approval, source) {
  const rule = match ? match.rule.id : null, scope = match ? match.scope : null;
  if (match && match.rule.action === 'deny') return { action: 'deny', reason: 'rule-deny', rule, scope };
  if (mode === 'offline') {
    // Offline keeps traffic on this machine and the local network: an allow rule still opens an
    // internal address, never a public one.
    return match && internal ? { action: 'allow', reason: 'rule-allow', rule, scope } : { action: 'deny', reason: 'offline', rule: null, scope: null };
  }
  if (match) return { action: 'allow', reason: 'rule-allow', rule, scope };
  if (mode === 'standard') return { action: 'allow', reason: 'default-allow', rule: null, scope: null };
  // An approval is for the name the user saw. Internal addresses need a rule that names them.
  if (internal) return { action: 'deny', reason: 'internal-address', rule: null, scope: null };
  if (approval) return { action: 'allow', reason: 'approval', rule: null, scope: null };
  if (source.kind === 'unknown') return { action: 'deny', reason: 'unknown-source', rule: null, scope: null };
  return approvable(source) ? { action: 'prompt', reason: 'not-allowed', rule: null, scope: null } : { action: 'deny', reason: 'not-allowed', rule: null, scope: null };
}

/**
 * A link handed to another app by its scheme (mailto:, vscode:, file:, a custom one), which names
 * no destination the rules can match: no rule can allow it. Standard lets it go and Monitor
 * records it; Strict and Offline deny it, as they deny what no rule allows.
 * @param {Policy | null} policy null when no policy can be applied
 * @param {Source} source
 * @returns {Decision}
 */
function evaluateHandoff(policy, source) {
  if (!source || !['app', 'workload', 'unknown'].includes(source.kind)) return decision({ action: 'deny', reason: 'invalid-request' });
  if (!policy) return decision({ action: 'deny', reason: 'policy-unavailable' });
  const { mode, scope } = modeFor(policy, scopeChain(source));
  if (mode === 'monitor') {
    return decision({ action: 'allow', reason: 'monitor', mode, scope, matched: { action: 'allow', reason: 'default-allow', rule: null } });
  }
  if (mode === 'standard') return decision({ action: 'allow', reason: 'default-allow', mode, scope });
  const reason = mode === 'offline' ? 'offline' : source.kind === 'unknown' ? 'unknown-source' : 'not-allowed';
  return decision({ action: 'deny', reason, mode, scope });
}

/**
 * The open connections to close after the policy changed. Each is decided again with the new
 * policy, without approvals, and closed when it is now denied. One that no rule allows any more
 * but was opened with an approval stays: the approval was for that operation, until it ends.
 * @param {Policy | null} policy
 * @param {{ id: string, request: Request, approval?: boolean }[]} connections
 * @param {Omit<Context, 'approvals'>} [context]
 */
function connectionsToClose(policy, connections, context = {}) {
  return connections.filter(({ request, approval }) => {
    const { action } = evaluate(policy, request, { ...context, approvals: undefined });
    return action === 'deny' || (action === 'prompt' && !approval);
  }).map(connection => connection.id);
}

module.exports = {
  Approvals, DEFAULT_MODE, MODES, approvable, connectionsToClose, defaultPolicy, evaluate, evaluateHandoff, loadPolicy, modeOf, parsePolicy, scopeChain, scopeKey,
};
