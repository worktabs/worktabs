const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { createVisualizer } = require('../src/window/visualizer');
const { prepareWeb, startWeb } = require('../src/harness/visualizer-tools');

test('the web viewer only launches named tools for the current worktree', async () => {
  const events = [];
  const viewers = [];
  const tab = { id: 'a' };
  const graph = createVisualizer({
    conversations: () => [],
    prepareWeb: async () => '/tools',
    startWeb: (owner, tool, dir, ready, exit) => {
      const viewer = { owner, tool, dir, ready, exit, stop: () => { viewer.stopped = true; } };
      viewers.push(viewer);
      return viewer;
    },
    send: (...args) => events.push(args),
  });
  const open = (tool) => graph.command({ type: 'web', tool });
  graph.sync(tab, true);
  await open('http://example.org');
  await open('__proto__');
  const pending = open('office');
  graph.sync({ id: 'b' }, true);
  await pending;
  assert.equal(viewers.length, 0);
  await open('rungraph');
  await open('office');
  assert.equal(viewers.length, 1);
  assert.equal(viewers[0].owner.id, 'b');
  let intercept;
  graph.attach({ id: 4, session: { webRequest: { onBeforeSendHeaders: (_, fn) => { intercept = fn; } } } });
  const url = 'http://127.0.0.1:4321/';
  const headers = (target = url, id = 4) => intercept({ webContentsId: id, url: target, requestHeaders: {} }, (res) => res);
  assert.ok(headers().cancel);
  viewers[0].ready(url, 'secret');
  assert.deepEqual(events.at(-1), ['web', url]);
  assert.equal(headers(url + 'api').requestHeaders['X-Worktabs-Visualizer'], 'secret');
  assert.ok(headers('http://127.0.0.1:4322/').cancel);
  assert.ok(headers(url, 5).cancel);
  await graph.command({ type: 'stop' });
  assert.ok(viewers[0].stopped);
  assert.ok(headers().cancel);
  await open('office');
  viewers[0].exit(true);
  viewers[0].ready('stale');
  assert.equal(events.at(-1)[0], 'opening');
  viewers[1].exit(true);
  assert.match(events.at(-1)[1], /server stopped/);
});

test('web downloads require consent, reject an invalid archive and reuse cached tools', async (t) => {
  const dir = tempDir(t);
  const manager = { codeServerDir: '/server' };
  const prepare = (tool, ask) => prepareWeb(dir, manager, tool, ask, {
    download: async (url, file) => {
      assert.match(url, /^https:\/\/(registry.npmjs.org|codeload.github.com)\//);
      fs.writeFileSync(file, 'corrupt');
    },
    extract: assert.fail,
  });
  for (const tool of ['office', 'rungraph']) {
    assert.equal(await prepare(tool, async () => ({ response: 1 })), null);
    await assert.rejects(prepare(tool, async () => ({ response: 0 })), /checksum/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'visualizers')), []);
  }
  const cached = path.join(dir, 'visualizers', 'rungraph-0.8.1');
  fs.mkdirSync(path.join(cached, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cached, 'src/server.js'), '');
  assert.equal(await prepare('rungraph', assert.fail), cached);
});

test('both web servers authenticate requests before serving data and exit on EOF', { timeout: 15000 }, async (t) => {
  const dir = tempDir(t);
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'watcher.js'), 'exports.Watcher = class { start() { return this; } };');
  fs.writeFileSync(path.join(src, 'scanner.js'), `
    export const ADAPTERS = [{
      async detect() {
        const root = process.cwd();
        return [
          { project: root.toLowerCase(), projectFromCwd: true },
          { project: root.toUpperCase(), projectFromCwd: true },
          { project: root + '/src', projectFromCwd: true },
          { project: root + '-other', projectFromCwd: true },
          { project: root + '/../other', projectFromCwd: true },
          { project: root, projectFromCwd: false },
          { project: 'unknown', projectFromCwd: false },
        ];
      },
      matchesProject(run, root) { return run.project === root; },
    }];
  `);
  const rungraph = `
    import { createServer } from 'node:http';
    export async function startServer({ project, preferredPort }) {
      if (preferredPort !== 0) throw Error();
      if (process.platform === 'win32') {
        const { ADAPTERS } = await import('./scanner.js');
        const runs = await ADAPTERS[0].detect();
        const root = process.cwd();
        const expected = [root.toLowerCase(), root.toUpperCase(), root + '/src', root];
        if (project !== undefined || JSON.stringify(runs.map(r => r.project)) !== JSON.stringify(expected)) throw Error();
      } else if (project !== process.cwd()) throw Error();
      const app = createServer((req, res) => res.end('rungraph'));
      await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
      return { port: app.address().port };
    }
  `;
  const office = `
    exports.createServer = (_, options) => {
      if (!options.privacy || options.hours !== 24) throw Error();
      return require('http').createServer((req, res) => res.end('office'));
    };
  `;
  let previous;
  for (const tool of ['office', 'rungraph']) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: tool === 'office' ? 'commonjs' : 'module' }));
    fs.writeFileSync(path.join(src, 'server.js'), tool === 'office' ? office : rungraph);
    const closed = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const viewer = startWeb({ nodeExe: process.execPath }, process.cwd(), tool, dir,
      (url, token) => ready.resolve({ url, token }), (failed) => {
        ready.reject(new Error('Server closed before it was ready'));
        closed.resolve(failed);
      });
    try {
      const { url, token } = await ready.promise;
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.ok(!url.includes(token));
      const request = (headers = {}, method = 'GET') => new Promise((resolve, reject) => {
        const req = require('node:http').request(url, { method, headers, agent: false }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      const auth = { 'X-Worktabs-Visualizer': token };
      const origin = new URL(url).origin;
      assert.equal(await request(), 403);
      assert.equal(await request({ 'X-Worktabs-Visualizer': previous || 'invalid' }), 403);
      assert.equal(await request({ ...auth, Host: 'localhost' }), 403);
      assert.equal(await request({ ...auth, Origin: 'null' }), 403);
      assert.equal(await request(auth, 'POST'), 403);
      assert.equal(await request(auth), 200);
      assert.equal(await request({ ...auth, Origin: origin }, 'POST'), 200);
      previous = token;
    } finally {
      viewer.stop();
    }
    assert.equal(await closed.promise, false);
  }
});
