const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { createVisualizer } = require('../src/window/visualizer');
const pins = require('../src/harness/visualizers.json');
const { downloadPrompt, install, prepareWeb, startWeb, viewerRuntime } = require('../src/harness/visualizer-tools');

test('the web viewer only launches named tools for the current worktree', async () => {
  const events = [];
  const viewers = [];
  const tab = { id: 'a' };
  const graph = createVisualizer({
    prepareWeb: async () => ({ dir: '/tools' }),
    startWeb: (owner, { tool, dir }, ready, exit) => {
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
  let intercept, before, received;
  graph.attach({ id: 4, session: { webRequest: { onBeforeRequest: (filter, fn) => {
    assert.ok(filter.urls.includes('ws://*/*') && filter.urls.includes('wss://*/*'));
    // The shared hooks answer through the callback, as Electron expects (request-hooks.js).
    before = target => {
      let answer;
      fn({ url: target, webContentsId: 4 }, (result) => { answer = result; });
      return Boolean(answer.cancel);
    };
  }, onBeforeSendHeaders: (_, fn) => { intercept = fn; }, onHeadersReceived: (_, fn) => { received = fn; } } } });
  const url = 'http://127.0.0.1:4321/';
  const headers = (target = url, id = 4) => {
    let answer;
    intercept({ webContentsId: id, url: target, requestHeaders: {} }, (result) => { answer = result; });
    return answer;
  };
  const response = (target = url, id = 4, responseHeaders = {}) => {
    let answer;
    received({ webContentsId: id, url: target, responseHeaders }, (result) => { answer = result; });
    return answer;
  };
  assert.ok(headers().cancel);
  assert.ok(response().cancel);
  // The open viewer is the header's one local service for the outbound rules.
  assert.equal(graph.localService(), null);
  viewers[0].ready(url, 'secret');
  assert.deepEqual(graph.localService(), { protocol: 'http', host: '127.0.0.1', port: 4321 });
  assert.deepEqual(events.at(-1), ['web', url]);
  assert.equal(before(url), false);
  for (const scheme of ['ws:', 'wss:', 'https:']) assert.equal(before(url.replace('http:', scheme)), true);
  assert.equal(headers(url + 'api').requestHeaders['X-Worktabs-Visualizer'], 'secret');
  assert.ok(headers('http://127.0.0.1:4322/').cancel);
  assert.ok(headers(url, 5).cancel);
  // Every response holds the page, its frames and its workers to the viewer's own server, whatever
  // the viewer says itself (#635).
  assert.deepEqual(response(url + 'worker.js', 4, { 'connection-allowlist': ['("*://*:*/*"); webrtc=allow'], 'content-type': ['text/javascript'] }), {
    responseHeaders: { 'content-type': ['text/javascript'], 'Connection-Allowlist': ['("http://127.0.0.1:4321/*"); redirects=block; webrtc=block'] },
  });
  assert.ok(response('http://127.0.0.1:4322/').cancel);
  assert.ok(response(url, 5).cancel);
  await graph.command({ type: 'stop' });
  assert.ok(viewers[0].stopped);
  assert.ok(headers().cancel);
  assert.ok(response().cancel);
  await open('office');
  viewers[0].exit(true);
  viewers[0].ready('stale');
  assert.equal(events.at(-1)[0], 'opening');
  viewers[1].ready(url, 'office');
  assert.equal(headers().requestHeaders['X-Worktabs-Visualizer'], 'office');
  await open('office');
  assert.equal(viewers.length, 2);
  await graph.command({ type: 'stop' });
  assert.ok(headers().cancel);
  assert.ok(viewers[1].stopped);
  await open('office');
  viewers[1].ready(url, 'stale');
  viewers[1].exit(true);
  assert.ok(headers().cancel);
  viewers[2].ready(url, 'reopened');
  assert.equal(headers().requestHeaders['X-Worktabs-Visualizer'], 'reopened');
  viewers[2].exit(true);
  assert.match(events.at(-1)[1], /server stopped/);
});

test('Team keeps the same room across worktrees, rejects stale scopes and discards old callbacks', async () => {
  const events = [];
  const viewers = [];
  let sources = ['Windows'];
  const graph = createVisualizer({
    teamSources: () => sources,
    prepareWeb: async () => ({}),
    startWeb: (_, opts, ready, exit, report) => {
      const viewer = { ...opts, report, stop: () => { viewer.stopped = true; } };
      viewers.push(viewer);
      ready('http://127.0.0.1:4321/', 'key');
      return viewer;
    },
    send: (...args) => events.push(args),
  });
  const open = (scopeId) => graph.command({ type: 'web', tool: 'office', scopeId });
  const ubuntu = { repo: 'ubuntu' };
  graph.sync({ repo: 'win' }, true);
  await open(JSON.stringify(sources));
  sources = ['Windows', 'WSL · Ubuntu'];
  graph.sync(ubuntu, false);
  graph.sync(ubuntu, true);
  assert.equal(viewers[0].stopped, undefined);
  assert.deepEqual(viewers[0].sources, ['Windows']);
  await graph.command({ type: 'stop' });
  assert.ok(viewers[0].stopped);
  await open(JSON.stringify(['Windows']));
  assert.equal(viewers.length, 1);
  assert.match(events.at(-1)[1], /environment list changed/);
  await open(JSON.stringify(sources));
  assert.deepEqual(viewers[1].sources, sources);
  viewers[1].report(['WSL · Ubuntu']);
  viewers[0].report([]);
  assert.deepEqual(events.at(-1), ['team-scope', { sources, unavailable: ['WSL · Ubuntu'] }]);
  graph.sync(null, false);
  assert.ok(viewers[1].stopped);
  graph.sync(ubuntu, true);
  await graph.command({ type: 'web', tool: 'rungraph' });
  graph.sync({ repo: 'win' }, true);
  assert.ok(viewers[2].stopped);
  await open(JSON.stringify(sources));
  graph.sync({ repo: 'dev', folder: 'ssh://dev/path' }, true);
  assert.ok(viewers[3].stopped);
  await open(JSON.stringify(sources));
  assert.equal(viewers.length, 4);
  assert.match(events.at(-1)[1], /unavailable over SSH/);
});

test('only the active download card can grant consent to read history for the listed environments', async () => {
  const cards = [];
  const starts = [];
  const graph = createVisualizer({
    prepareWeb: async (_, tool, ask) => (await ask(downloadPrompt(tool))).response === 0 ? { dir: '/tools' } : null,
    startWeb: (_, options) => { starts.push(options); return { stop() {} }; },
    send: (type, data) => { if (type === 'download') cards.push(data); },
  });
  const tab = { id: 'a' };
  graph.sync(tab, true);
  const first = graph.command({ type: 'web', tool: 'rungraph' });
  assert.equal(cards[0].project, 'rungraph');
  await graph.command({ type: 'stop' });
  await first;
  const second = graph.command({ type: 'web', tool: 'office' });
  assert.equal(cards[1].project, 'office');
  assert.match(cards[1].scope, /conversation history across all projects/);
  const accept = (id) => graph.command({ type: 'download', id });
  await accept(cards[0].id);
  assert.deepEqual(starts, []);
  await accept(cards[1].id);
  await second;
  await accept(cards[1].id);
  assert.deepEqual(starts, [{ tool: 'office', dir: '/tools' }]);
});

test('leaving during a cache probe or a download prompt cancels consent', async () => {
  const cards = [];
  const graph = createVisualizer({
    prepareWeb: async (_, tool, ask) => {
      await Promise.resolve();
      return (await ask(downloadPrompt(tool))).response === 0 ? { dir: '/tools' } : null;
    },
    startWeb: assert.fail,
    send: (type, data) => { if (type === 'download') cards.push(data); },
  });
  const tab = { id: 'a' };
  graph.sync(tab, true);
  const first = graph.command({ type: 'web', tool: 'office' });
  graph.sync(tab, false);
  await first;
  assert.deepEqual(cards, []);
  graph.sync(tab, true);
  const second = graph.command({ type: 'web', tool: 'rungraph' });
  await Promise.resolve();
  assert.equal(cards[0].project, 'rungraph');
  graph.sync({ id: 'b' }, true);
  await graph.command({ type: 'download', id: cards[0].id });
  await second;
});

test('returning during installation rechecks the cache after the previous launch finishes', async () => {
  const events = [];
  const install = Promise.withResolvers();
  const graph = createVisualizer({
    prepareWeb: async (tab) => { events.push(tab.id); await install.promise; return { dir: '/tools' }; },
    startWeb: (tab) => { events.push('start ' + tab.id); return { stop() {} }; },
    send() {},
  });
  const open = () => graph.command({ type: 'web', tool: 'rungraph' });
  graph.sync({ id: 'a' }, true);
  const first = open();
  graph.sync({ id: 'b' }, true);
  const second = open();
  assert.deepEqual(events, ['a']);
  install.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['a', 'b', 'start b']);
});

test('each download identifies the third-party tool and links to the exact source revision', () => {
  const { toolUrl } = require('../src/tool-credits');
  for (const [id, pin] of Object.entries(pins)) {
    const prompt = downloadPrompt(id);
    assert.equal(prompt.project, id);
    assert.equal(prompt.version, pin.version);
    assert.equal(prompt.commit, pin.commit);
    assert.match(prompt.scope, /transcripts|history/);
    assert.match(prompt.detail, /outgoing connections/);
    assert.match(prompt.detail, /do not fully isolate/);
    assert.match(prompt.detail, /reviewed version.*SHA-256/);
    assert.match(pin.commit, /^[0-9a-f]{40}$/);
    assert.equal(toolUrl(id, 'source'), toolUrl(id, 'repo') + '/tree/' + pin.commit);
  }
  assert.equal(toolUrl('server', 'source'), null);
  assert.equal(toolUrl('__proto__', 'source'), null);
});

test('install checks the archive before extraction and publishes only a complete directory', async (t) => {
  const dir = tempDir(t);
  const asset = { name: 'rungraph', entry: 'server.js', url: 'https://example.org/tool.tgz', hash: 'wrong' };
  const hash = require('node:crypto').createHash('sha256').update('fixture').digest('hex');
  let extracts = 0;
  const net = {
    download: async (url, file, update) => {
      assert.equal(url, asset.url);
      update(1, 1);
      fs.writeFileSync(file, 'fixture');
    },
    extract: async (_, dest) => {
      extracts++;
      fs.mkdirSync(path.join(dest, asset.name));
      if (extracts > 1) fs.writeFileSync(path.join(dest, asset.name, asset.entry), 'script');
    },
  };
  await assert.rejects(install(dir, asset, net), /checksum/);
  assert.equal(extracts, 0);
  await assert.rejects(install(dir, { ...asset, hash }, net), /ENOENT/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await install(dir, { ...asset, hash }, net);
  assert.deepEqual(fs.readdirSync(dir), [asset.name]);
  assert.equal(fs.readFileSync(path.join(dir, asset.name, asset.entry), 'utf8'), 'script');
});

test('web downloads require consent, reject an invalid archive and reuse cached tools', async (t) => {
  const dir = tempDir(t);
  const manager = { codeServerDir: '/server', nodeExe: process.execPath };
  const prepare = (tool, ask) => prepareWeb(dir, manager, tool, ask, {
    download: async (url, file) => {
      assert.match(url, /^https:\/\/(registry.npmjs.org|codeload.github.com)\//);
      fs.writeFileSync(file, 'corrupt');
    },
    extract: assert.fail,
  });
  for (const tool of ['office', 'rungraph']) {
    assert.equal(await prepare(tool, async ({ scope, detail }) => {
      if (tool === 'office') {
        assert.match(scope, /conversation history across all projects/);
        assert.match(detail, /Claude Code and Codex logs/);
      }
      return { response: 1 };
    }), null);
    await assert.rejects(prepare(tool, async () => ({ response: 0 })), /checksum/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'visualizers')), []);
  }
  const cached = path.join(dir, 'visualizers', 'rungraph-' + pins.rungraph.version);
  fs.mkdirSync(path.join(cached, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cached, 'src/server.js'), '');
  assert.equal((await prepare('rungraph', assert.fail)).dir, cached);
});

test('viewer log roots come from the target distribution and reject wildcard grants', async () => {
  const runtime = await viewerRuntime({ home: '/home/test', nodeExe: '/server/node', wsl: {
    exec: async (node, args, options) => {
      assert.equal(node, '/server/node');
      assert.equal(args[0], '-p');
      assert.ok(options.shellEnv);
      return JSON.stringify(['/data/claude', '/data/codex', false]);
    },
  } });
  assert.deepEqual(runtime, { claude: '/data/claude', codex: '/data/codex', needsNetworkFlag: false });
  const manager = { wsl: {} };
  const options = { tool: 'office', dir: '/tools/office', logs: { ...runtime, codex: '/data/*' } };
  assert.throws(() => startWeb(manager, '/project', options, assert.fail, assert.fail, assert.fail), /restrict/);
});

test('viewer fixtures can only read granted files and serve on loopback', async t => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  const logs = { claude: path.join(outside, 'custom claude'), codex: path.join(outside, 'custom codex'),
    needsNetworkFlag: process.allowedNodeEnvironmentFlags.has('--allow-net') };
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  for (const folder of [path.join(logs.claude, 'projects'), path.join(logs.codex, 'sessions')]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'log'), 'allowed');
  }
  const other = path.join(outside, 'unrelated');
  fs.writeFileSync(other, 'unchanged');
  fs.writeFileSync(path.join(src, 'watcher.js'), 'exports.Watcher = class { start() { return this; } };');
  fs.writeFileSync(path.join(src, 'server.js'), `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const other = ${JSON.stringify(other)};
    const env = process.env;
    assert.equal(fs.readFileSync(path.join(env.CODEX_HOME, 'sessions', 'log'), 'utf8'), 'allowed');
    assert.equal(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'log'), 'utf8'), 'allowed');
    const denied = { code: 'ERR_ACCESS_DENIED' };
    assert.throws(() => fs.readFileSync(other), denied);
    assert.throws(() => fs.writeFileSync(__dirname + '/new', 'blocked'), denied);
    assert.throws(() => require('node:child_process').spawn(process.execPath, ['-v']), denied);
    assert.throws(() => new (require('node:worker_threads').Worker)('', { eval: true }), denied);
    const network = /network access denied/;
    assert.throws(() => require('node:net').connect(1, '127.0.0.1'), network);
    assert.throws(() => require('node:tls').connect(1, '127.0.0.1'), network);
    assert.throws(() => require('node:dgram').createSocket('udp4'), network);
    assert.throws(() => require('node:dns').lookup('test.invalid', () => {}), network);
    assert.throws(() => new (require('node:dns').promises.Resolver)().resolve4('test.invalid'), network);
    assert.throws(() => require('node:net').createServer().listen(0, '0.0.0.0'), network);
    assert.equal(typeof WebSocket, 'undefined');
    exports.createServer = () => require('node:http').createServer(async (_, res) => {
      await assert.rejects(fetch('http://127.0.0.1:1'), network);
      res.end('checked');
    });
  `);
  const ready = Promise.withResolvers();
  const viewer = startWeb({ nodeExe: process.execPath }, outside, { tool: 'office', dir, logs },
    (url, token) => ready.resolve({ url, token }), () => ready.reject(new Error('Restricted fixture failed')));
  try {
    const { url, token } = await ready.promise;
    const response = await fetch(url, { headers: { 'X-Worktabs-Visualizer': token } });
    assert.match(response.headers.get('Content-Security-Policy'), /connect-src 'self' blob:/);
    assert.equal(await response.text(), 'checked');
  } finally {
    viewer.stop();
  }
});

test('both web servers authenticate requests before serving data and exit on EOF', { timeout: 15000 }, async (t) => {
  const dir = tempDir(t);
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'watcher.js'), `
    exports.Watcher = class extends require('node:events').EventEmitter {
      start() { return this; }
      sessions() { return [{ agent: 'codex', id: 'sample', mtime: Date.now(), prompt: 'example' }]; }
      transcript(key) { return key === 'codex:sample' ? ['history'] : null; }
    };
  `);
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
    exports.snapshot = (watcher, options) => {
      if (options.privacy !== false) throw Error();
      return { sessions: watcher.sessions().map(s => ({ ...s, key: s.agent + ':' + s.id })), summary: {} };
    };
    exports.createServer = (_, options) => {
      if (options.privacy !== false || options.hours !== 24) throw Error();
      return require('http').createServer((req, res) => res.end('office'));
    };
  `;
  let previous;
  for (const options of [{ tool: 'office', local: { name: 'Test' } }, { tool: 'rungraph' }]) {
    const { tool } = options;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: tool === 'office' ? 'commonjs' : 'module' }));
    fs.writeFileSync(path.join(src, 'server.js'), tool === 'office' ? office : rungraph);
    const closed = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const viewer = startWeb({ nodeExe: process.execPath }, process.cwd(), { ...options, dir, logs: { claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), needsNetworkFlag: process.allowedNodeEnvironmentFlags.has('--allow-net') } },
      (url, token) => ready.resolve({ url, token }), (failed) => {
        ready.reject(new Error('Server closed before it was ready'));
        closed.resolve(failed);
      });
    try {
      const { url, token } = await ready.promise;
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.ok(!url.includes(token));
      const request = (headers = {}, method = 'GET', target = url) => new Promise((resolve, reject) => {
        const req = require('node:http').request(target, { method, headers, agent: false }, (res) => {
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
      if (tool === 'office') {
        const transcript = origin + '/api/transcript?key=codex:0:sample';
        assert.equal(await request({}, 'GET', transcript), 403);
        assert.equal(await request({ ...auth, Origin: 'null' }, 'GET', transcript), 403);
        const response = await fetch(transcript, { headers: auth });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { messages: ['history'] });
        assert.equal(await request(auth, 'GET', transcript + '-missing'), 404);
      }
      previous = token;
    } finally {
      viewer.stop();
    }
    assert.equal(await closed.promise, false);
  }
});

test('the Dashboard gets the active tab\'s token usage, again after a read and after a tab switch', async () => {
  const events = [];
  const asked = [];
  let counted = true;
  let reading = true;
  const graph = createVisualizer({
    prepareWeb: async () => null, startWeb: () => null, send: (...args) => events.push(args),
    usage: {
      refresh: async () => counted,
      data: async (tab) => {
        asked.push(tab.id);
        if (tab.id === 'bad') throw new Error('broken');
        return { tab: tab.id, reading };
      },
    },
  });
  await graph.command({ type: 'usage' });
  assert.deepEqual(events, [], 'hidden');
  graph.sync({ id: 'a' }, true);
  await graph.command({ type: 'usage' });
  assert.deepEqual(events.map(([type, data]) => [type, data.tab]), [['usage', 'a'], ['usage', 'a']]);
  counted = false;
  reading = false;
  events.length = 0;
  await graph.command({ type: 'usage' });
  assert.equal(events.length, 1);
  // The scopes follow the active tab once the page has shown usage.
  graph.sync({ id: 'b' }, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.at(-1), ['usage', { tab: 'b', reading: false }]);
  graph.sync({ id: 'bad' }, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.at(-1), ['usage', { error: 'broken' }]);
  // Hidden: no more usage until the page asks again.
  graph.sync({ id: 'b' }, false);
  graph.sync({ id: 'c' }, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!asked.includes('c'));
});

test('Dashboard scopes live Git tabs and leaves the active editor in charge of the viewer', async () => {
  const active = { id: 'active', repo: path.resolve('local', 'app'), folder: path.resolve('local', 'active'), branch: 'main' };
  const other = { id: 'other', repo: path.resolve('remote', 'app'), folder: path.resolve('remote', 'other'), branch: 'main' };
  const sibling = { ...other, id: 'sibling', folder: path.resolve('remote', 'sibling'), branch: 'feature' };
  let open = [active, other, sibling, { id: 'notes', folder: path.resolve('notes') }];
  const scopes = [];
  const activity = [];
  const usage = [];
  const starts = [];
  const revealed = [];
  const graph = createVisualizer({
    tabs: () => open,
    revealSession: (...args) => revealed.push(args),
    prepareWeb: async () => ({}),
    startWeb: (tab) => { starts.push(tab.id); return { stop() {} }; },
    usage: { data: async (tab) => tab.id, refresh: async () => false },
    send(type, data) {
      if (type === 'dashboard-scope') scopes.push(data);
      if (type === 'overview') activity.push(data);
      if (type === 'usage') usage.push(data);
    },
  });
  const cards = (tab) => open.map(({ id, repo }) => ({
    tabId: id, sessionId: id,
    card: { key: id, current: id === tab.id, sameRepo: repo === tab.repo, available: true, saved: true },
  }));
  const choose = (mode, tabId) => graph.command({ type: 'dashboard-scope', mode, tabId });
  const marked = (flag) => activity.at(-1).filter((card) => card[flag]).map((card) => card.key);

  graph.sync(active, true, cards);
  await choose('repo');
  assert.equal(scopes.at(-1).selectedId, active.id);
  assert.deepEqual(scopes.at(-1).options, [
    { id: active.id, name: `app (${active.repo})` },
    { id: other.id, name: `app (${other.repo})` },
  ]);
  await choose('repo', other.id);
  assert.deepEqual(marked('sameRepo'), [other.id, sibling.id]);
  await graph.command({ type: 'usage' });
  assert.equal(usage.at(-1), other.id);
  await graph.command({ type: 'reveal', key: other.id });
  assert.deepEqual(revealed, [[other.id, other.id]]);
  await graph.command({ type: 'web', tool: 'rungraph' });
  assert.deepEqual(starts, [active.id]);
  await graph.command({ type: 'stop' });

  await choose('worktree');
  assert.equal(scopes.at(-1).selectedId, active.id);
  const names = scopes.at(-1).options.map((option) => option.name);
  assert.equal(new Set(names).size, 3, 'identically named worktrees have distinct labels');
  await choose('worktree', sibling.id);
  assert.deepEqual(marked('current'), [sibling.id]);
  await choose('worktree', 'notes');
  assert.equal(scopes.at(-1).selectedId, sibling.id, 'a non-Git tab cannot be selected');
  await choose('all');
  await choose('worktree');
  assert.equal(scopes.at(-1).selectedId, sibling.id, 'each scope remembers its choice');

  await choose('repo');
  open = open.filter((tab) => tab !== other);
  graph.sync(active, true, cards);
  assert.equal(scopes.at(-1).selectedId, sibling.id, 'another open worktree keeps the repository available');
  open = open.filter((tab) => tab !== sibling);
  graph.sync(active, true, cards);
  await choose('worktree', sibling.id);
  assert.equal(scopes.at(-1).selectedId, active.id);
  await choose('worktree');
  assert.deepEqual(marked('current'), [active.id]);
});

test('late Dashboard results cannot replace a newer scope even after switching back', async () => {
  const active = { id: 'active', folder: path.resolve('active'), repo: path.resolve('active') };
  const other = { id: 'other', folder: path.resolve('other'), repo: path.resolve('other') };
  const firstUsage = Promise.withResolvers();
  const firstStalled = Promise.withResolvers();
  let deferred = true;
  const events = [];
  const graph = createVisualizer({
    tabs: () => [active, other],
    prepareWeb: assert.fail,
    startWeb: assert.fail,
    send: (...args) => events.push(args),
    usage: {
      data: async (tab) => deferred ? firstUsage.promise : tab.id,
      refresh: async () => false,
    },
    stalled: { data: async (_, tab) => deferred ? firstStalled.promise : tab.id, command: async () => {} },
  });
  graph.sync(active, true);
  const usage = graph.command({ type: 'usage' });
  const stalled = graph.command({ type: 'stalled' });
  deferred = false;
  await graph.command({ type: 'dashboard-scope', mode: 'worktree', tabId: other.id });
  await graph.command({ type: 'dashboard-scope', mode: 'worktree', tabId: active.id });
  firstUsage.resolve('old usage');
  firstStalled.reject(new Error('old stalled error'));
  await Promise.all([usage, stalled]);
  assert.deepEqual(events.filter(([type]) => type === 'usage' || type === 'stalled'),
    [['usage', other.id], ['stalled', other.id], ['usage', active.id], ['stalled', active.id]]);
});

test('the PR view asks GitHub again and opens a PR it shows', async () => {
  const events = [];
  const calls = [];
  const graph = createVisualizer({
    prepareWeb: async () => null, startWeb: () => null, send: (...args) => events.push(args),
    usage: {
      refresh: async () => false,
      data: async (tab) => ({ tab: tab.id }),
      refreshPulls: async () => { calls.push('refresh'); return true; },
      openPull: (key) => calls.push(`open ${key}`),
    },
  });
  await graph.command({ type: 'usage-pulls' });
  assert.deepEqual(calls, [], 'hidden');
  graph.sync({ id: 'a' }, true);
  await graph.command({ type: 'usage-pulls' });
  assert.deepEqual(calls, ['refresh']);
  assert.deepEqual(events.at(-1), ['usage', { tab: 'a' }]);
  await graph.command({ type: 'usage-pull', key: '/work/app#12' });
  await graph.command({ type: 'usage-pull', key: 12 });
  assert.deepEqual(calls, ['refresh', 'open /work/app#12']);
});
