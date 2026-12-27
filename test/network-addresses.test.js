const assert = require('node:assert/strict');
const test = require('node:test');
const { addressClass, cidrCovers, embeddedIpv4, formatIp, parseCidr, parseIp } = require('../src/network/addresses');
const { destinationFromUrl, normalizeHost, parseDestination, parseHostPattern, parsePortRange } = require('../src/network/destinations');

const cls = (text, host) => addressClass(parseIp(text), host);

test('parseIp reads IPv4 and IPv6 literals, with brackets and zones, and nothing else', () => {
  assert.deepEqual(parseIp('192.0.2.1'), { family: 4, bytes: [192, 0, 2, 1] });
  assert.equal(formatIp(parseIp('[2001:DB8:0:0::1]')), '2001:db8::1');
  assert.equal(formatIp(parseIp('fe80::1%eth0')), 'fe80::1');
  assert.equal(formatIp(parseIp('::ffff:10.1.2.3')), '::ffff:a01:203');
  assert.equal(formatIp(parseIp('1:2:3:4:5:6:7.8.9.10')), '1:2:3:4:5:6:708:90a');
  assert.equal(formatIp(parseIp('1::')), '1::');
  for (const bad of ['example.com', '1.2.3', '1.2.3.4%x', '::g', '', null, 5]) assert.equal(parseIp(bad), null, String(bad));
});

test('parseCidr takes a prefix or one address, and reports host bits as invalid', () => {
  assert.equal(parseCidr('10.0.0.0/8').prefix, 8);
  assert.equal(parseCidr('2001:db8::/32').prefix, 32);
  assert.equal(parseCidr('192.0.2.7').prefix, 32);
  assert.equal(parseCidr('::1').prefix, 128);
  for (const bad of ['10.0.0.1/8', '10.0.0.0/33', '::/129', '10.0.0.0/', '10.0.0.0/x', 'example.com/8', 7]) assert.equal(parseCidr(bad), null, String(bad));
});

test('addressClass names the internal IPv4 ranges and leaves public addresses public', () => {
  const expected = {
    '127.0.0.1': 'loopback', '10.1.2.3': 'private', '172.16.0.1': 'private', '172.31.255.255': 'private', '192.168.0.1': 'private',
    '100.64.0.1': 'shared', '100.127.255.254': 'shared', '169.254.1.1': 'link-local', '224.0.0.1': 'multicast',
    '255.255.255.255': 'broadcast', '0.0.0.0': 'unspecified', '0.1.2.3': 'reserved', '192.0.0.8': 'reserved',
    '192.0.2.1': 'reserved', '198.51.100.1': 'reserved', '203.0.113.1': 'reserved', '198.18.0.1': 'reserved',
    '198.19.255.255': 'reserved', '192.88.99.1': 'reserved', '240.0.0.1': 'reserved',
    '100.63.255.255': 'public', '100.128.0.0': 'public', '172.32.0.1': 'public', '8.8.8.8': 'public', '198.20.0.1': 'public',
  };
  for (const [address, name] of Object.entries(expected)) assert.equal(cls(address), name, address);
});

test('addressClass names the internal IPv6 ranges, and judges embedded IPv4 as IPv4', () => {
  const expected = {
    '::': 'unspecified', '::1': 'loopback', 'fe80::1': 'link-local', 'fd00::1': 'unique-local', 'fc00::1': 'unique-local',
    'ff02::1': 'multicast', '2001:4860:4860::8888': 'public',
    '::ffff:127.0.0.1': 'loopback', '::ffff:10.0.0.1': 'private', '::10.0.0.1': 'private', '64:ff9b::192.168.1.1': 'private',
    '2002:c0a8:0101::1': 'private', '2002:0808:0808::1': 'public', '::ffff:8.8.8.8': 'public', '::2': 'reserved',
  };
  for (const [address, name] of Object.entries(expected)) assert.equal(cls(address), name, address);
  assert.equal(embeddedIpv4(parseIp('::1')), null);
  assert.equal(embeddedIpv4(parseIp('10.0.0.1')), null);
  assert.equal(embeddedIpv4(parseIp('2001:db8::1')), null);
});

test('addressClass treats the machine\'s own addresses as internal, in either family', () => {
  assert.equal(cls('203.0.114.5', ['203.0.114.5', 'not an address']), 'host');
  assert.equal(cls('::ffff:203.0.114.5', ['203.0.114.5']), 'host');
  assert.equal(cls('2001:DB9::5', ['2001:db9:0::5']), 'host');
  assert.equal(cls('203.0.114.6', ['203.0.114.5']), 'public');
});

test('cidrCovers applies an IPv4 range to embedded IPv4 too', () => {
  const range = parseCidr('10.0.0.0/8');
  assert.ok(cidrCovers(range, parseIp('10.9.9.9')));
  assert.ok(cidrCovers(range, parseIp('::ffff:10.9.9.9')));
  assert.ok(cidrCovers(range, parseIp('64:ff9b::10.9.9.9')));
  assert.ok(!cidrCovers(range, parseIp('11.0.0.1')));
  assert.ok(cidrCovers(parseCidr('2001:db8::/32'), parseIp('2001:db8:1::1')));
  assert.ok(!cidrCovers(parseCidr('2001:db8::/32'), parseIp('10.0.0.1')));
});

test('normalizeHost writes every host one way, and refuses what is not a host', () => {
  assert.equal(normalizeHost('Example.COM.'), 'example.com');
  assert.equal(normalizeHost('bücher.example'), 'xn--bcher-kva.example');
  assert.equal(normalizeHost('127.1'), '127.0.0.1');
  assert.equal(normalizeHost('0x7f.0.0.1'), '127.0.0.1');
  assert.equal(normalizeHost('2130706433'), '127.0.0.1');
  assert.equal(normalizeHost('[::FFFF:7F00:1]'), '::ffff:7f00:1');
  assert.equal(normalizeHost('2001:db8::1'), '2001:db8::1');
  for (const bad of ['', 'a b', 'user@example.com', 'example.com/path', 'example.com:443', 'a\\b', '1.2.3.4:5', 'a?b', 'x'.repeat(256), null, '.', 'exa%mple.com']) {
    assert.equal(normalizeHost(bad), null, String(bad));
  }
});

test('parseDestination fills in default ports and refuses bad parts', () => {
  assert.deepEqual(parseDestination({ protocol: 'HTTPS', host: 'Example.com' }), { protocol: 'https', host: 'example.com', port: 443 });
  assert.deepEqual(parseDestination({ protocol: 'tcp', host: '::1', port: 22 }), { protocol: 'tcp', host: '::1', port: 22 });
  assert.equal(parseDestination({ protocol: 'tcp', host: 'example.com' }), null);
  assert.equal(parseDestination({ protocol: 'ftp', host: 'example.com', port: 21 }), null);
  assert.equal(parseDestination({ protocol: 'https', host: 'example.com', port: 0 }), null);
  assert.equal(parseDestination({ protocol: 'https', host: 'example.com', port: 70000 }), null);
  assert.equal(parseDestination({ protocol: 7, host: 'example.com' }), null);
});

test('destinationFromUrl keeps the protocol, host and port, never the path or credentials', () => {
  assert.deepEqual(destinationFromUrl('https://user:secret@Registry.npmjs.org/pkg?token=x'), { protocol: 'https', host: 'registry.npmjs.org', port: 443 });
  assert.deepEqual(destinationFromUrl('ws://[::1]:9000/socket'), { protocol: 'ws', host: '::1', port: 9000 });
  assert.deepEqual(destinationFromUrl('http://127.1:8080/'), { protocol: 'http', host: '127.0.0.1', port: 8080 });
  assert.equal(destinationFromUrl('file:///etc/passwd'), null);
  assert.equal(destinationFromUrl('not a url'), null);
});

test('parseHostPattern and parsePortRange read rule fields', () => {
  assert.deepEqual(parseHostPattern('*.Example.com'), { host: 'example.com', subdomains: true });
  assert.deepEqual(parseHostPattern('10.0.0.1'), { host: '10.0.0.1', subdomains: false });
  assert.equal(parseHostPattern('*.10.0.0.1'), null);
  assert.equal(parseHostPattern('*.'), null);
  assert.equal(parseHostPattern(3), null);
  assert.deepEqual(parsePortRange(443), [443, 443]);
  assert.deepEqual(parsePortRange('8000-8100'), [8000, 8100]);
  for (const bad of ['8100-8000', '0-5', '1-70000', 'x', 0, 1.5]) assert.equal(parsePortRange(bad), null, String(bad));
});
