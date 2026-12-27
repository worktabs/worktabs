// IP addresses and CIDR ranges for the outbound rules (docs/outbound.md), and which addresses
// are internal. Ported from the destination filter of wslproxy (netfilter.rs, cidr.rs).
const net = require('node:net');

/** @typedef {{ family: 4 | 6, bytes: number[] }} Ip */
/** @typedef {{ family: 4 | 6, bytes: number[], prefix: number }} Cidr */
/**
 * What an address is used for. Everything but `public` counts as internal.
 * @typedef {'public' | 'unspecified' | 'loopback' | 'private' | 'shared' | 'link-local' | 'multicast' |
 *   'broadcast' | 'reserved' | 'unique-local' | 'host'} AddressClass
 */

/**
 * Hex groups or dotted IPv4 to 16 bytes. Only called on text net.isIP accepted as IPv6.
 * @param {string} text
 */
function ipv6Bytes(text) {
  let head = text;
  /** @type {number[]} */
  let tail = [];
  if (text.includes('.')) {
    const last = text.lastIndexOf(':');
    tail = text.slice(last + 1).split('.').map(Number);
    head = `${text.slice(0, last + 1)}0:0`;
  }
  /** @param {string} part */
  const groups = part => part ? part.split(':').map(group => parseInt(group, 16)) : [];
  let all;
  if (head.includes('::')) {
    const [left, right] = head.split('::');
    const l = groups(left), r = groups(right);
    all = [...l, ...Array(8 - l.length - r.length).fill(0), ...r];
  } else all = groups(head);
  const bytes = all.flatMap(group => [group >> 8, group & 255]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/**
 * An IPv4 or IPv6 literal, with or without brackets and an IPv6 zone. Null for anything else,
 * including host names: names are matched by rules on names, and only resolved addresses here.
 * @param {unknown} text
 * @returns {Ip | null}
 */
function parseIp(text) {
  if (typeof text !== 'string') return null;
  let value = text;
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  // A zone (fe80::1%eth0) names the interface, not the address. It exists only for IPv6.
  const zone = value.indexOf('%');
  if (zone >= 0 && value.includes(':')) value = value.slice(0, zone);
  const family = net.isIP(value);
  if (family === 4) return { family: 4, bytes: value.split('.').map(Number) };
  if (family === 6) return { family: 6, bytes: ipv6Bytes(value) };
  return null;
}

/**
 * The canonical spelling, so the same address is always written the same way in decisions
 * and history. IPv6 is written as the WHATWG URL parser (and so Chromium) writes it.
 * @param {Ip} ip
 */
function formatIp(ip) {
  if (ip.family === 4) return ip.bytes.join('.');
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((ip.bytes[i] << 8) | ip.bytes[i + 1]).toString(16));
  return new URL(`http://[${groups.join(':')}]/`).hostname.slice(1, -1);
}

/**
 * `address/prefix`, or one address. Null when the host bits are not zero: `10.0.0.1/8` is
 * more likely a typo than a deliberate `10.0.0.0/8`, and the rules file reports it.
 * @param {unknown} text
 * @returns {Cidr | null}
 */
function parseCidr(text) {
  if (typeof text !== 'string') return null;
  const slash = text.indexOf('/');
  const ip = parseIp(slash < 0 ? text : text.slice(0, slash));
  if (!ip || (slash >= 0 && !/^\d{1,3}$/.test(text.slice(slash + 1)))) return null;
  const bits = ip.family === 4 ? 32 : 128;
  const prefix = slash < 0 ? bits : Number(text.slice(slash + 1));
  if (prefix > bits) return null;
  const cidr = { family: ip.family, bytes: ip.bytes, prefix };
  return masked(cidr, ip).every((byte, i) => byte === ip.bytes[i]) ? cidr : null;
}

/**
 * The bytes of `ip` with the bits after the prefix of `cidr` cleared.
 * @param {Cidr} cidr
 * @param {Ip} ip
 */
function masked(cidr, ip) {
  return ip.bytes.map((byte, i) => {
    const keep = Math.max(0, Math.min(8, cidr.prefix - i * 8));
    return byte & ((0xff << (8 - keep)) & 0xff);
  });
}

/**
 * @param {Cidr} cidr
 * @param {Ip} ip
 */
function inCidr(cidr, ip) {
  return cidr.family === ip.family && masked(cidr, ip).every((byte, i) => byte === cidr.bytes[i]);
}

/** @param {string} text */
const cidr = text => /** @type {Cidr} */ (parseCidr(text));

const MAPPED = cidr('::ffff:0:0/96');
const COMPATIBLE = cidr('::/96');
const NAT64 = cidr('64:ff9b::/96');
const SIX_TO_FOUR = cidr('2002::/16');

/**
 * The IPv4 address inside an IPv4-mapped, IPv4-compatible, well-known NAT64 or 6to4 address.
 * These reach an IPv4 host, so the IPv4 rules must apply to them as well, in both directions:
 * `::ffff:10.0.0.1` is as internal as `10.0.0.1`, and a rule for `10.0.0.0/8` covers both.
 * @param {Ip} ip
 * @returns {Ip | null}
 */
function embeddedIpv4(ip) {
  if (ip.family !== 6) return null;
  if (inCidr(MAPPED, ip) || inCidr(NAT64, ip)) return { family: 4, bytes: ip.bytes.slice(12) };
  // :: and ::1 are the IPv6 unspecified and loopback addresses, not IPv4-compatible ones.
  const last = ip.bytes.slice(12);
  if (inCidr(COMPATIBLE, ip) && (last.slice(0, 3).some(Boolean) || last[3] > 1)) return { family: 4, bytes: last };
  if (inCidr(SIX_TO_FOUR, ip)) return { family: 4, bytes: ip.bytes.slice(2, 6) };
  return null;
}

/**
 * Checked in order, so the narrower class wins (255.255.255.255 is `broadcast`, not `reserved`).
 * @type {[AddressClass, Cidr][]}
 */
const RANGES = /** @type {[AddressClass, string][]} */ ([
  ['unspecified', '0.0.0.0/32'],
  ['broadcast', '255.255.255.255/32'],
  ['loopback', '127.0.0.0/8'],
  ['private', '10.0.0.0/8'],
  ['private', '172.16.0.0/12'],
  ['private', '192.168.0.0/16'],
  ['shared', '100.64.0.0/10'], // Carrier-grade NAT (RFC 6598)
  ['link-local', '169.254.0.0/16'],
  ['multicast', '224.0.0.0/4'],
  // Special-purpose ranges (RFC 6890, not all of it): "this network", IETF protocol assignments,
  // the three documentation ranges, benchmarking, the deprecated 6to4 relay and future use.
  ['reserved', '0.0.0.0/8'],
  ['reserved', '192.0.0.0/24'],
  ['reserved', '192.0.2.0/24'],
  ['reserved', '198.51.100.0/24'],
  ['reserved', '203.0.113.0/24'],
  ['reserved', '198.18.0.0/15'],
  ['reserved', '192.88.99.0/24'],
  ['reserved', '240.0.0.0/4'],
  ['unspecified', '::/128'],
  ['loopback', '::1/128'],
  ['link-local', 'fe80::/10'],
  ['unique-local', 'fc00::/7'],
  ['multicast', 'ff00::/8'],
]).map(([name, text]) => [name, cidr(text)]);

/**
 * What `ip` is used for. `hostAddresses` are this machine's own addresses: a public address
 * of the machine itself still reaches its local services, so it is internal too.
 * @param {Ip} ip
 * @param {Iterable<string>} [hostAddresses]
 * @returns {AddressClass}
 */
function addressClass(ip, hostAddresses = []) {
  const range = RANGES.find(([, cidr]) => inCidr(cidr, ip));
  if (range) return range[0];
  const inner = embeddedIpv4(ip);
  if (inner) {
    const innerClass = addressClass(inner, hostAddresses);
    if (innerClass !== 'public') return innerClass;
  }
  return isHostAddress(ip, hostAddresses) ? 'host' : 'public';
}

/**
 * Whether `ip` is one of this machine's own addresses, whatever its range: the machine's
 * private address is both `private` and its own.
 * @param {Ip} ip
 * @param {Iterable<string>} hostAddresses
 */
function isHostAddress(ip, hostAddresses) {
  const own = new Set([...hostAddresses].map(parseIp).filter(Boolean).map(formatIp));
  return own.has(formatIp(ip));
}

/**
 * Whether a rule's range covers `ip`, applying the same IPv4 range to an embedded IPv4 address.
 * @param {Cidr} cidr
 * @param {Ip} ip
 */
function cidrCovers(cidr, ip) {
  const inner = embeddedIpv4(ip);
  return inCidr(cidr, ip) || Boolean(inner && inCidr(cidr, inner));
}

module.exports = { addressClass, cidrCovers, embeddedIpv4, formatIp, inCidr, isHostAddress, parseCidr, parseIp };
