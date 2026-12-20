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

const name = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';
const target = path.join(__dirname, '..', 'native', 'core', 'target');
const exe = [process.env.WORKTABS_CORE_EXE, path.join(target, 'release', name), path.join(target, 'debug', name)]
  .find((file) => file && fs.existsSync(file));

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
    exe: /** @type {string} */ (exe), enabled: () => true, activity, platform: 'win32',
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
