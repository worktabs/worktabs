'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { proxyAddress, proxyEnv, readUpstream, supportsEnvProxy, upstreamLabel } = require('../src/network/core-env');

const TOKEN = 'ab'.repeat(24);

test('proxy variables carry the token and keep loopback, local services and the user\'s NO_PROXY direct', () => {
  const env = proxyEnv({ address: '127.0.0.2', port: 4100, token: TOKEN, base: { no_proxy: 'corp.example, localhost', PATH: '/bin' }, local: ['tab.local:9000'] });
  assert.equal(env.HTTPS_PROXY, `http://wt:${TOKEN}@127.0.0.2:4100`);
  assert.equal(env.HTTP_PROXY, env.HTTPS_PROXY);
  assert.equal(env.ALL_PROXY, `socks5h://wt:${TOKEN}@127.0.0.2:4100`);
  assert.equal(env.https_proxy, env.HTTPS_PROXY);
  assert.equal(env.all_proxy, env.ALL_PROXY);
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1,tab.local:9000,corp.example');
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.NODE_USE_ENV_PROXY, undefined);
  assert.equal(env.PATH, undefined, 'only the proxy variables');
});

test('on Windows the proxy is at a loopback address Codex\'s sandbox does not open its firewall for', () => {
  // Codex opens the ports of proxy URLs whose host is one of these, to every loopback address.
  const opened = ['127.0.0.1', 'localhost', '[::1]'];
  assert.ok(!opened.includes(proxyAddress('win32')));
  assert.match(proxyAddress('win32'), /^127\./, 'only this machine can reach it');
  assert.equal(proxyAddress('darwin'), '127.0.0.1', 'the only loopback address macOS has');
});

test('every spelling the tab would have had is replaced, so no old proxy is left behind', () => {
  const env = proxyEnv({ address: '127.0.0.2', port: 1, token: TOKEN, base: { Https_Proxy: 'http://old:1', No_Proxy: 'a.example' }, nodeEnvProxy: true });
  assert.equal(env.Https_Proxy, env.HTTPS_PROXY);
  assert.equal(env.No_Proxy, 'localhost,127.0.0.1,::1,a.example');
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
});

test('the user\'s proxy is chained when it is one plain http:// proxy', () => {
  assert.deepEqual(readUpstream({}), { kind: 'none' });
  assert.deepEqual(readUpstream({ HTTPS_PROXY: ' ' }), { kind: 'none' });
  assert.deepEqual(readUpstream({ HTTPS_PROXY: 'http://127.0.0.1:3128/', http_proxy: 'http://127.0.0.1:3128' }), { kind: 'http', url: 'http://127.0.0.1:3128' });
  // curl reads a proxy without a scheme as http://, and a login rides along still encoded.
  assert.deepEqual(readUpstream({ https_proxy: 'proxy.corp:8080' }), { kind: 'http', url: 'http://proxy.corp:8080' });
  assert.deepEqual(readUpstream({ HTTPS_PROXY: 'http://me:p%40ss@proxy:8080' }), { kind: 'http', url: 'http://me:p%40ss@proxy:8080' });
  assert.equal(upstreamLabel('http://me:p%40ss@proxy:8080'), 'http://proxy:8080');
});

test('proxies the core cannot chain through are reported, not bypassed', () => {
  const reason = (/** @type {Record<string, string>} */ env) => {
    const upstream = readUpstream(env);
    return upstream.kind === 'unsupported' ? upstream.reason : upstream.kind;
  };
  assert.equal(reason({ ALL_PROXY: 'socks5h://127.0.0.1:1080' }), 'upstream-socks');
  assert.equal(reason({ HTTPS_PROXY: 'http://p:1', ALL_PROXY: 'socks5://p:1080' }), 'upstream-socks');
  assert.equal(reason({ HTTPS_PROXY: 'https://proxy:443' }), 'upstream-https');
  assert.equal(reason({ HTTPS_PROXY: 'http://wpad.corp/proxy.pac' }), 'upstream-pac');
  assert.equal(reason({ HTTPS_PROXY: 'http://proxy/some/path' }), 'upstream-invalid');
  assert.equal(reason({ HTTPS_PROXY: 'ftp://proxy:21' }), 'upstream-invalid');
  assert.equal(reason({ HTTPS_PROXY: 'http://[bad' }), 'upstream-invalid');
  assert.equal(reason({ HTTP_PROXY: 'http://a:1', HTTPS_PROXY: 'http://b:1' }), 'upstream-mixed');
});

test('NODE_USE_ENV_PROXY is set only for a code-server that brings Node 24 or later', () => {
  const read = (/** @type {string} */ engine) => () => JSON.stringify({ engines: { node: engine } });
  assert.equal(supportsEnvProxy(path.join('cs', '24'), read('24')), true);
  assert.equal(supportsEnvProxy(path.join('cs', '26'), read('>=26.1')), true);
  assert.equal(supportsEnvProxy(path.join('cs', '22'), read('22')), false);
  assert.equal(supportsEnvProxy(path.join('cs', 'none'), () => { throw new Error('ENOENT'); }), false);
  assert.equal(supportsEnvProxy(undefined), false);
  // Read once per folder.
  assert.equal(supportsEnvProxy(path.join('cs', '24'), () => { throw new Error('read again'); }), true);
});
