'use strict';

// The service with the real core (native/core), built by `cargo build` (CI builds it before the
// tests). Skipped when no build is there.

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const { createActivity } = require('../src/network/activity');
const { createCoreService } = require('../src/network/core-service');
const { createElectronOutbound } = require('../src/network/electron-outbound');
const { parsePolicy } = require('../src/network/policy');

const name = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';
const target = path.join(__dirname, '..', 'native', 'core', 'target');
// The newest build: an older one of the other profile may speak another protocol.
const exe = process.env.WORKTABS_CORE_EXE || [path.join(target, 'release', name), path.join(target, 'debug', name)]
  .filter((file) => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

/** Echoes what it gets. */
async function echoServer(t) {
  const server = net.createServer((socket) => socket.pipe(socket));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => server.close());
  return /** @type {net.AddressInfo} */ (server.address()).port;
}

/**
 * A CONNECT through the scope's proxy URL, as a proxy-aware tool sends it, and one echo.
 * @param {string} proxyUrl
 * @param {number} port
 */
function tunnel(proxyUrl, port) {
  const url = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const auth = Buffer.from(`${url.username}:${url.password}`).toString('base64');
    let data = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.startsWith('HTTP/1.1 200') && data.endsWith('\r\n\r\nping')) {
        socket.end();
        resolve(true);
      } else if (data.includes('\r\n\r\n') && !data.startsWith('HTTP/1.1 200')) {
        socket.destroy();
        reject(new Error(data.split('\r\n')[0]));
      }
    });
    socket.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    socket.once('data', () => socket.write('ping'));
  });
}

/**
 * @param {ReturnType<typeof createActivity>} activity
 * @param {(event: import('../src/network/activity').ActivityEvent) => boolean} match
 */
function recorded(activity, match) {
  const found = activity.recent().find(match);
  if (found) return Promise.resolve(found);
  return new Promise((resolve) => {
    const stop = activity.subscribe((event) => {
      if (!match(event)) return;
      stop();
      resolve(event);
    });
  });
}

test('the real core records a tab\'s connection with what the rules decide, and comes back on the same port after it is killed', { skip: !exe && 'native/core is not built' }, async (t) => {
  const echo = await echoServer(t);
  const activity = createActivity();
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  const service = createCoreService({
    exe: /** @type {string} */ (exe), enabled: () => true, activity, platform: process.platform === 'darwin' ? 'darwin' : 'win32',
    rulesText: () => JSON.stringify({ version: 1, mode: 'standard', rules: [{ id: 'no-loopback', action: 'deny', cidr: '127.0.0.0/8' }] }),
    spawn: /** @type {any} */ ((/** @type {any[]} */ ...args) => {
      const child = childProcess.spawn(...args);
      children.push(child);
      return child;
    }),
  });
  t.after(() => service.stop());
  const opened = await service.open({ id: 'tab', source: { kind: 'workload', worktree: 'C:/repo-a' } }, {});
  assert.ok(opened);
  const proxy = opened.env.HTTPS_PROXY;
  await tunnel(proxy, echo);
  const event = await recorded(activity, (e) => e.port === echo);
  assert.deepEqual([event.path, event.host, event.source.worktree, event.outcome?.result, event.outcome?.token], ['core-local', '127.0.0.1', 'C:/repo-a', 'ok', 'valid']);
  // A local tab's scope only records: the rules deny the address, and the connection still went.
  assert.deepEqual([event.action, event.reason, event.mode, event.matched], ['allow', 'monitor', 'standard', { action: 'deny', reason: 'rule-deny', rule: 'no-loopback' }]);

  children[0].kill();
  await new Promise((resolve) => children[0].once('exit', resolve));
  // The tab's proxy URL works again once the core is back, without restarting the tab.
  for (let i = 0; ; i++) {
    try {
      await tunnel(proxy, echo);
      break;
    } catch (error) {
      if (i > 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.equal(children.length, 2);
  assert.equal(service.status().restarts, 1);
  assert.equal(service.status().gaps[0].moved, 0);
  opened.close();
});

test('the real core sees a program of the tab that goes around the proxy', { skip: (!exe && 'native/core is not built') || (process.platform === 'linux' && 'local tabs run on Windows and macOS') }, async (t) => {
  const activity = createActivity();
  const service = createCoreService({ exe: /** @type {string} */ (exe), enabled: () => true, activity });
  t.after(() => service.stop());
  const opened = await service.open({ id: 'tab', source: { kind: 'workload', worktree: 'C:/repo-a' } }, {});
  assert.ok(opened);
  // A UDP socket stays open whatever the network does. The parent plays code-server, in a process
  // group of its own as Worktabs starts it.
  const tool = "require('node:dgram').createSocket('udp4').bind(); setTimeout(() => process.exit(), 2500)";
  const server = childProcess.spawn(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(tool)}], { stdio: 'ignore' })`],
    { stdio: 'ignore', detached: process.platform !== 'win32', env: { ...process.env, ...opened.env } });
  opened.watch(/** @type {number} */ (server.pid));
  const event = await recorded(activity, (e) => e.path === 'core-bypass');
  assert.deepEqual([event.protocol, event.host, event.source.worktree, event.reason], ['udp', null, 'C:/repo-a', 'bypass']);
  assert.match(event.source.process ?? '', /^node/);
  assert.equal(service.coverage('tab').watched, true);
  opened.close();
});

test('the real core decides links and requests in the modes that block, and new rules apply to the next one', { skip: !exe && 'native/core is not built' }, async (t) => {
  let text = '';
  const activity = createActivity();
  const service = createCoreService({ exe: /** @type {string} */ (exe), enabled: () => false, blocks: () => true, rulesText: () => text });
  t.after(() => service.stop());
  const outbound = createElectronOutbound({
    rules: () => ({ policy: parsePolicy(text).policy }), activity, ask: service.decide, sourceOf: () => ({ kind: 'app' }), localServices: () => [], hostAddresses: () => [],
  });
  const apply = (/** @type {object} */ rules) => {
    text = JSON.stringify({ version: 1, ...rules });
    service.rulesChanged();
  };
  /** @type {string[]} */
  const opened = [];
  const open = outbound.opener(async (url) => { opened.push(url); });
  const tab = /** @type {const} */ ({ kind: 'workload', worktree: 'C:/repo-a', repository: 'C:/repo', launch: 'a:1' });
  apply({ mode: 'standard', rules: [{ id: 'paste', action: 'deny', host: '*.paste.example' }], scopes: [{ worktree: 'C:/repo-a', mode: 'strict' }] });
  assert.deepEqual([await open('https://a.paste.example/'), await open('https://github.com/'), await open('mailto:a@example.com')], [false, true, true]);
  assert.deepEqual([await open('https://github.com/', tab), await open('mailto:a@example.com', tab)], [false, false]);
  const page = async (/** @type {string} */ url, /** @type {any} */ source = tab) => {
    const { action, reason } = await outbound.decide({ path: 'electron-tabs', name: 'tabs', source, url });
    return [action, reason];
  };
  assert.deepEqual(await page('http://10.0.0.5/'), ['deny', 'internal-address']);
  assert.deepEqual(await page('https://new.example/'), ['prompt', 'not-allowed']);
  assert.deepEqual(await page('https://new.example/', [{ kind: 'unknown' }, tab]), ['prompt', 'not-allowed']);
  assert.deepEqual(await page('https://new.example/', [{ kind: 'unknown' }]), ['allow', 'default-allow']);
  apply({ mode: 'offline' });
  assert.equal(await open('https://github.com/'), false);
  assert.deepEqual(opened, ['https://github.com/', 'mailto:a@example.com']);
  assert.deepEqual(activity.recent().filter((event) => event.path === 'external-links').map((event) => [event.action, event.reason, event.host]), [
    ['deny', 'rule-deny', 'a.paste.example'], ['allow', 'default-allow', 'github.com'], ['allow', 'default-allow', null],
    ['deny', 'not-allowed', 'github.com'], ['deny', 'not-allowed', null], ['deny', 'offline', 'github.com'],
  ]);
});
