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
  viewers[0].ready('url');
  assert.deepEqual(events.at(-1), ['web', 'url']);
  await graph.command({ type: 'stop' });
  assert.ok(viewers[0].stopped);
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

test('the standalone bridges start on loopback and exit on EOF', { timeout: 15000 }, async (t) => {
  const dir = tempDir(t);
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'watcher.js'), 'exports.Watcher = class { start() { return this; } };');
  fs.writeFileSync(path.join(src, 'server.js'), `
    exports.startServer = async ({ project, preferredPort }) => {
      if (project !== require('path').dirname(__dirname) || preferredPort !== 0) throw Error();
      setInterval(() => {}, 10000);
      return { port: 4321 };
    };
    exports.createServer = (_, options) => {
      if (!options.privacy || options.hours !== 24) throw Error();
      return require('http').createServer();
    };
  `);
  for (const tool of ['office', 'rungraph']) {
    let viewer;
    let url;
    const failed = await new Promise((resolve) => {
      viewer = startWeb({ nodeExe: process.execPath }, dir, tool, dir, (address) => {
        url = address;
        viewer.stop();
      }, resolve);
    });
    assert.equal(failed, false);
    if (tool === 'office') assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?view=office/);
    else assert.equal(url, 'http://127.0.0.1:4321/');
  }
});
