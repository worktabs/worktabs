// Where a connection goes: host names in one spelling, and the protocols and ports rules name
// (docs/outbound.md#matching).
const { formatIp, inCidr, parseCidr, parseIp } = require('./addresses');

const PROTOCOLS = ['http', 'https', 'ws', 'wss', 'tcp', 'udp'];
/** @type {Record<string, number>} */
const DEFAULT_PORTS = { http: 80, https: 443, ws: 80, wss: 443 };

/** @typedef {{ protocol: string, host: string, port: number }} Destination */

/**
 * A host in the one spelling rules and history use: lower case, without a trailing dot, IDN as
 * punycode, IPv4 in dotted decimal and IPv6 without brackets in its canonical form. The WHATWG
 * URL parser does this as Chromium does, so `127.1` and `0x7f.0.0.1` cannot pass for names.
 * Null for anything that is not a host (a path, credentials, a port, spaces).
 * @param {unknown} text
 */
function normalizeHost(text) {
  if (typeof text !== 'string' || !text || text.length > 255 || /[\s/?#@\\]/.test(text)) return null;
  if (text.includes(':')) {
    const ip = parseIp(text);
    return ip && ip.family === 6 ? formatIp(ip) : null;
  }
  let host;
  try {
    host = new URL(`http://${text}/`).hostname;
  } catch {
    return null;
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.startsWith('[')) return null;
  const ip = parseIp(host);
  return ip ? formatIp(ip) : host;
}

// Not the addresses that only carry a loopback one inside (6to4, NAT64): those are sent to a gateway.
const LOOPBACK = ['127.0.0.0/8', '::1', '::ffff:127.0.0.0/104'].map((text) => /** @type {import('./addresses').Cidr} */ (parseCidr(text)));

/**
 * Whether a host is this computer by its own name or address (RFC 6761 keeps `localhost` and the
 * names under it for that). A name that only resolves to a loopback address is not: who holds the
 * name can point it elsewhere at any time.
 * @param {string} host
 */
function isLoopbackHost(host) {
  const name = normalizeHost(host);
  if (!name) return false;
  const ip = parseIp(name);
  return ip ? LOOPBACK.some((range) => inCidr(range, ip)) : name === 'localhost' || name.endsWith('.localhost');
}

/**
 * @param {unknown} port
 * @returns {port is number}
 */
const validPort = port => Number.isInteger(port) && /** @type {number} */ (port) >= 1 && /** @type {number} */ (port) <= 65535;

/**
 * A destination from its parts, with the protocol's default port when none is given. Null when
 * a part is not valid.
 * @param {{ protocol?: unknown, host?: unknown, port?: unknown }} parts
 * @returns {Destination | null}
 */
function parseDestination({ protocol, host, port }) {
  const name = typeof protocol === 'string' ? protocol.toLowerCase() : '';
  const normalized = normalizeHost(host);
  const number = port === undefined ? DEFAULT_PORTS[name] : port;
  if (!PROTOCOLS.includes(name) || !normalized || !validPort(number)) return null;
  return { protocol: name, host: normalized, port: number };
}

/**
 * The destination of a URL. Its path, query and credentials are left out: rules do not look at
 * them, and the history must not keep them (#372). Null for schemes the rules do not cover.
 * @param {string} url
 */
function destinationFromUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.slice(0, -1);
  return parseDestination({ protocol, host: parsed.hostname.replace(/^\[|\]$/g, ''), port: parsed.port ? Number(parsed.port) : undefined });
}

/**
 * A host pattern of a rule: an exact name, `*.example.com` for the names under it (not the
 * name itself), or an IP literal. Null when it is none of these.
 * @param {unknown} text
 * @returns {{ host: string, subdomains: boolean } | null}
 */
function parseHostPattern(text) {
  if (typeof text !== 'string') return null;
  const subdomains = text.startsWith('*.');
  const host = normalizeHost(subdomains ? text.slice(2) : text);
  if (!host || (subdomains && parseIp(host))) return null;
  return { host, subdomains };
}

/**
 * @param {{ host: string, subdomains: boolean }} pattern
 * @param {string} host a normalized host
 */
function hostMatches(pattern, host) {
  return pattern.subdomains ? host.endsWith(`.${pattern.host}`) : host === pattern.host;
}

/**
 * A port list entry: a port, or a `from-to` range.
 * @param {unknown} entry
 * @returns {[number, number] | null}
 */
function parsePortRange(entry) {
  if (validPort(entry)) return [entry, entry];
  const match = typeof entry === 'string' && /^(\d{1,5})-(\d{1,5})$/.exec(entry);
  if (!match) return null;
  const from = Number(match[1]), to = Number(match[2]);
  return validPort(from) && validPort(to) && from <= to ? [from, to] : null;
}

module.exports = { DEFAULT_PORTS, PROTOCOLS, destinationFromUrl, hostMatches, isLoopbackHost, normalizeHost, parseDestination, parseHostPattern, parsePortRange };
