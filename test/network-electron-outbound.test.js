const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { createActivity } = require('../src/network/activity');
const { createElectronOutbound, electronCoverage, electronPaths, hostAddressReader, createPageOwners, webviewSite, workbenchOwner, workbenchServices } = require('../src/network/electron-outbound');
const { defaultPolicy, parsePolicy } = require('../src/network/policy');
const { requestHooks } = require('../src/network/request-hooks');
const { createWebviewSites } = require('../src/tabs/webview-sites');
const { WEBVIEW_PATH } = require('../src/tabs/tab-preload');

/** @param {object} value */
const policyOf = value => {
  const { policy, errors } = parsePolicy(JSON.stringify({ version: 1, ...value }));
  assert.deepEqual(errors, []);
  return policy;
};

// A session that sends a request as Chromium does: onBeforeRequest, then onBeforeSendHeaders,
// and only then the network. A redirect is a new request for its target, through the same steps.
function fakeSession() {
  const session = new EventEmitter();
  /** @type {Record<string, Function>} */
  const listeners = {};
  session.webRequest = Object.fromEntries(['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived', 'onCompleted', 'onErrorOccurred']
    .map(name => [name, (_filter, listener) => { listeners[name] = listener; }]));
  const ask = (name, details) => new Promise(resolve => (listeners[name] ? listeners[name](details, resolve) : resolve({})));
  /**
   * @param {string} url
   * @param {{ webContentsId?: number, initiatorOrigin?: string, resourceType?: string }} [details]
   * @returns {Promise<string>}
   */
  async function send(url, details = {}) {
    const request = { url, webContentsId: details.webContentsId, initiatorOrigin: details.initiatorOrigin,
      resourceType: details.resourceType || 'xhr', requestHeaders: {} };
    if ((await ask('onBeforeRequest', request)).cancel) return 'blocked';
    const headers = await ask('onBeforeSendHeaders', request);
    if (headers.cancel) return 'blocked';
    const target = new URL(url);
    return new Promise((resolve, reject) => {
      // Every name connects to this machine: the servers are local.
      http.get({ host: '127.0.0.1', port: target.port, path: target.pathname, headers: { host: target.host, ...(headers.requestHeaders || {}) } }, res => {
        res.resume();
        if (res.statusCode === 302) resolve(send(new URL(res.headers.location, url).href, details));
        else resolve('ok');
      }).on('error', reject);
    });
  }
  return Object.assign(session, { send });
}

async function server(t) {
  const hits = [];
  const instance = http.createServer((req, res) => {
    hits.push(`${req.headers.host}${req.url}${req.headers.cookie ? ` cookie=${req.headers.cookie}` : ''}`);
    if (req.url.startsWith('/redirect-to/')) {
      res.writeHead(302, { Location: decodeURIComponent(req.url.slice('/redirect-to/'.length)) });
      return res.end();
    }
    res.end('ok');
  });
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => instance.close());
  return { port: /** @type {import('node:net').AddressInfo} */ (instance.address()).port, hits };
}

function setup({ policy = defaultPolicy(), sources = {}, services = [] } = {}) {
  const activity = createActivity();
  const state = { policy };
  const asked = [];
  const outbound = createElectronOutbound({
    rules: () => state, activity, hostAddresses: () => [],
    sourceOf: (name, request) => {
      asked.push([name, request.webContentsId]);
      return typeof sources === 'function' ? sources(request) : sources[request.webContentsId] || { kind: 'unknown' };
    },
    localServices: (name, source, destination) => (typeof services === 'function' ? services(name, source, destination) : services),
  });
  return { outbound, activity, state, asked };
}

const TAB = { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a', launch: 'tab-1:7' };

test('a destination a rule denies receives nothing, a redirect hop to it included', async (t) => {
  const allowed = await server(t);
  const denied = await server(t);
  const policy = policyOf({ mode: 'standard', rules: [{ id: 'no', action: 'deny', host: '127.0.0.1', ports: [denied.port] }] });
  const { outbound, activity } = setup({ policy });
  const session = fakeSession();
  outbound.attach(session, 'app');
  assert.equal(await session.send(`http://127.0.0.1:${allowed.port}/page`), 'ok');
  assert.equal(await session.send(`http://127.0.0.1:${denied.port}/direct`), 'blocked');
  const hop = encodeURIComponent(`http://127.0.0.1:${denied.port}/after`);
  assert.equal(await session.send(`http://127.0.0.1:${allowed.port}/redirect-to/${hop}`), 'blocked');
  assert.equal(await session.send(`ws://127.0.0.1:${denied.port}/socket`, { resourceType: 'webSocket' }), 'blocked');
  assert.deepEqual(denied.hits, []);
  assert.equal(allowed.hits.length, 2);
  const events = activity.recent();
  assert.deepEqual(events.map(event => `${event.action} ${event.reason} ${event.port === denied.port ? 'denied' : 'allowed'} ${event.protocol}`), [
    'allow default-allow allowed http', 'deny rule-deny denied http', 'allow default-allow allowed http', 'deny rule-deny denied http', 'deny rule-deny denied ws',
  ]);
  assert.ok(events.every(event => event.path === 'electron-app' && event.rule !== undefined));
  // No path or query of the request is kept.
  assert.ok(!JSON.stringify(events).includes('/direct') && !JSON.stringify(events).includes('redirect-to'));
});

test('Monitor lets everything through and records what the rules would have done', async (t) => {
  const target = await server(t);
  const policy = policyOf({ mode: 'monitor', rules: [{ id: 'no', action: 'deny', host: '127.0.0.1' }] });
  const { outbound, activity } = setup({ policy });
  const session = fakeSession();
  outbound.attach(session, 'app');
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`), 'ok');
  // A URL the rules cannot read is only let through in Monitor.
  assert.equal(outbound.decide({ path: 'electron-app', name: 'app', source: { kind: 'app' }, url: 'http://[::1/' }), true);
  const [event] = activity.recent();
  assert.equal(event.action, 'allow');
  assert.equal(event.reason, 'monitor');
  assert.deepEqual(event.matched, { action: 'deny', reason: 'rule-deny', rule: 'no' });
  assert.equal(activity.recent().length, 1);
});

test('the default policy changes nothing for existing users', async (t) => {
  const target = await server(t);
  const { outbound } = setup();
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`), 'ok');
  assert.equal(await outbound.opener(async () => {})('https://example.com/'), true);
});

test('in Strict a tab reaches its own code-server and webviews, and nothing else asks or passes', async (t) => {
  const own = await server(t);
  const other = await server(t);
  const services = (name, source, destination) => (name === 'tabs' && source.worktree === TAB.worktree
    ? ['127.0.0.1', ...(destination.host.endsWith('.localhost') ? [destination.host] : [])].map(host => ({ host, port: own.port }))
    : []);
  const { outbound, activity, asked } = setup({ policy: policyOf({ mode: 'strict' }), sources: { 7: TAB }, services });
  const session = fakeSession();
  outbound.attach(session, () => 'tabs');
  assert.equal(await session.send(`http://127.0.0.1:${own.port}/workbench`, { webContentsId: 7 }), 'ok');
  assert.equal(await session.send(`http://abc.localhost:${own.port}${WEBVIEW_PATH}/index.html`, { webContentsId: 7 }), 'ok');
  // Another tab's code-server is not this tab's local service.
  assert.equal(await session.send(`http://127.0.0.1:${other.port}/`, { webContentsId: 7 }), 'blocked');
  // A new public destination would ask; there is no place to ask yet (#372), so it is denied.
  assert.equal(await session.send(`http://registry.example:${other.port}/`, { webContentsId: 7 }), 'blocked');
  // A request nobody owns (a service worker) is unknown: it never gets the tab's services.
  assert.equal(await session.send(`http://127.0.0.1:${own.port}/sw`), 'blocked');
  assert.deepEqual(other.hits, []);
  assert.equal(own.hits.length, 2);
  assert.deepEqual(asked.map(([, id]) => id), [7, 7, 7, 7, undefined]);
  assert.ok(asked.every(([name]) => name === 'tabs'));
  // The tab's own traffic is not recorded; the denials are.
  const events = activity.recent();
  assert.deepEqual(events.map(event => [event.source.kind, event.reason, event.prompt, event.action]), [
    ['workload', 'internal-address', null, 'deny'], ['workload', 'not-allowed', 'unavailable', 'deny'], ['unknown', 'internal-address', null, 'deny'],
  ]);
  assert.deepEqual(events[0].source, { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a' });
});

test('a request without a page keeps the scope of the code-server that started it, or must pass every candidate', async (t) => {
  const own = await server(t);
  const outside = await server(t);
  const origin = `http://127.0.0.1:${own.port}`;
  // The app is Monitor; the tab's worktree is Strict. A service worker must not escape into the app's Monitor.
  const policy = policyOf({ mode: 'monitor', scopes: [{ worktree: TAB.worktree, mode: 'strict' }] });
  const sources = request => (request.webContentsId === 7 || request.initiatorOrigin === origin ? TAB : [{ kind: 'unknown' }, { kind: 'app' }, TAB]);
  const services = (name, source) => (source.worktree === TAB.worktree ? [{ host: '127.0.0.1', port: own.port }] : []);
  const { outbound, activity } = setup({ policy, sources, services });
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  assert.equal(await session.send(`http://127.0.0.1:${own.port}/sw`, { initiatorOrigin: origin }), 'ok');
  assert.equal(await session.send(`http://127.0.0.1:${outside.port}/sw`, { initiatorOrigin: origin }), 'blocked');
  // Nobody can be named: the request goes out only if the app and every tab would let it.
  assert.equal(await session.send(`http://127.0.0.1:${outside.port}/nobody`), 'blocked');
  assert.equal(outbound.decide({ path: 'electron-tabs', name: 'tabs', source: [{ kind: 'unknown' }, TAB], url: 'http://[::1/' }), false);
  assert.equal(outbound.decide({ path: 'electron-tabs', name: 'tabs', source: [{ kind: 'unknown' }, { kind: 'app' }], url: 'http://[::1/' }), true);
  assert.deepEqual(outside.hits, []);
  const events = activity.recent();
  assert.deepEqual(events.map(event => [event.source.kind, event.reason, event.action]), [
    ['workload', 'internal-address', 'deny'], ['unknown', 'internal-address', 'deny'],
  ]);
  // Every candidate allowed: recorded once, as unknown.
  const { outbound: open, activity: seen } = setup({ policy: policyOf({ mode: 'standard' }), sources: () => [{ kind: 'unknown' }, TAB] });
  const second = fakeSession();
  open.attach(second, 'tabs');
  assert.equal(await second.send(`http://registry.example:${outside.port}/`), 'ok');
  assert.deepEqual(seen.recent().map(event => [event.source.kind, event.action]), [['unknown', 'allow']]);
});

test("a request without a page belongs to the running code-server on its initiator's port", () => {
  const ports = new Map([['C:/repo-a', 5001], ['C:/repo-b', 5002], ['', 5009]]);
  const tabs = [{ folder: 'C:/repo-a', server: 'running' }, { folder: 'C:/repo-b', server: 'stopped' }];
  const owner = (origin, probe = true) => workbenchOwner({ origin, tabs, ports, probe });
  assert.equal(owner('http://127.0.0.1:5001'), tabs[0]);
  assert.equal(owner('http://localhost:5001'), tabs[0]);
  // A webview's site is named only by the page that loaded it, never by its port.
  assert.equal(owner('http://abc.localhost:5001'), null);
  assert.equal(owner('http://127.0.0.1:5009'), 'probe');
  assert.equal(owner('http://127.0.0.1:5009', false), null);
  // A stopped tab's old port, another host or scheme, no port, or no origin at all name nobody.
  for (const origin of ['http://127.0.0.1:5002', 'http://example.com:5001', 'https://127.0.0.1:5001', 'http://127.0.0.1', 'null', undefined]) {
    assert.equal(owner(origin), null, String(origin));
  }
});

test("a closing tab's page keeps its scope until it is destroyed, and a closed tab stays a candidate", () => {
  const sourceOf = (tab, id) => ({ kind: /** @type {const} */ ('workload'), worktree: tab.folder, launch: `${tab.id}:${id}` });
  const owners = createPageOwners({ sourceOf });
  const a = { id: 'a', folder: 'C:/repo-a' };
  const b = { id: 'b', folder: 'C:/repo-b' };
  const pageA = new EventEmitter();
  const pageB = new EventEmitter();
  owners.add(1, a, pageA);
  owners.add(2, b, pageB);
  const open = tab => sourceOf(tab, 0);
  assert.equal(owners.ownerOf(1), a);
  assert.deepEqual(owners.candidates([a, b], open).map(source => source.worktree || source.kind), ['unknown', 'C:/repo-a', 'C:/repo-b']);
  // Tab a has left the open tabs, but its page has not gone yet: it is still a's.
  assert.equal(owners.ownerOf(1), a);
  assert.deepEqual(owners.candidates([b], open).map(source => source.launch || source.kind), ['unknown', 'b:0', 'a:1']);
  pageA.emit('destroyed');
  assert.equal(owners.ownerOf(1), undefined);
  // A service worker of a's webviews may outlive its page, so a's rules still apply to the unattributed.
  assert.deepEqual(owners.candidates([b], open).map(source => source.launch || source.kind), ['unknown', 'b:0', 'a:1']);
  // Reopened and closed again, the worktree is listed once, as its last page.
  const pageA2 = new EventEmitter();
  owners.add(3, a, pageA2);
  pageA2.emit('destroyed');
  assert.deepEqual(owners.candidates([b], open).map(source => source.launch || source.kind), ['unknown', 'b:0', 'a:3']);
  const nobody = createPageOwners({ sourceOf: () => ({ kind: /** @type {const} */ ('unknown') }) });
  const page = new EventEmitter();
  nobody.add(9, a, page);
  page.emit('destroyed');
  assert.equal(nobody.candidates([], open).length, 2);
});

test("a webview site keeps the worktree whose page loaded it first, after its port goes to another tab", () => {
  const owners = createPageOwners({ sourceOf: (tab, id) => ({ kind: /** @type {const} */ ('workload'), worktree: tab.folder, launch: `${tab.id}:${id}` }) });
  const offline = { kind: /** @type {const} */ ('workload'), worktree: 'C:/repo-a' };
  const open = { kind: /** @type {const} */ ('workload'), worktree: 'C:/repo-b' };
  owners.bind('http://abc.localhost:5001', offline);
  // The port's new tab loads a page on the same site: the site stays with the worktree it came from.
  owners.bind('http://abc.localhost:5001', open);
  owners.bind('http://def.localhost:5002', open);
  assert.equal(owners.siteOwner('http://abc.localhost:5001'), offline);
  assert.equal(owners.siteOwner('http://xyz.localhost:5001'), undefined);
  assert.equal(owners.siteOwner(undefined), undefined);
  // Released with its port, the site's storage (its service workers) goes too.
  assert.deepEqual(owners.sitesOn(5001), ['http://abc.localhost:5001']);
  assert.deepEqual(owners.sitesOn(5003), []);
  assert.equal(webviewSite(`http://abc.localhost:5001${WEBVIEW_PATH}/index.html?id=1`, '.localhost'), 'http://abc.localhost:5001');
  for (const url of ['http://127.0.0.1:5001/', 'http://localhost:5001/', 'https://abc.localhost:5001/', 'http://abc.localhost/', 'http://[::1/', undefined]) {
    assert.equal(webviewSite(url, '.localhost'), null, String(url));
  }
});

test('with no policy it may apply, only the local services go out', async (t) => {
  const own = await server(t);
  const { outbound, activity } = setup({ policy: null, sources: { 1: TAB }, services: [{ host: '127.0.0.1', port: 0 }] });
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  assert.equal(await session.send(`http://127.0.0.1:${own.port}/`, { webContentsId: 1 }), 'blocked');
  assert.equal(activity.recent()[0].reason, 'policy-unavailable');
  const { outbound: withService } = setup({ policy: null, sources: { 1: TAB }, services: [{ host: '127.0.0.1', port: own.port }] });
  const second = fakeSession();
  withService.attach(second, 'tabs');
  assert.equal(await second.send(`http://127.0.0.1:${own.port}/`, { webContentsId: 1 }), 'ok');
});

test('a failed check denies, except in Monitor', () => {
  const failing = (policy) => createElectronOutbound({
    rules: () => ({ policy }), activity: createActivity(), sourceOf: () => ({ kind: 'app' }), hostAddresses: () => [],
    localServices: () => { throw new Error('broken'); }, log: () => {},
  });
  const request = { path: 'electron-app', name: /** @type {const} */ ('app'), source: { kind: /** @type {const} */ ('app') }, url: 'https://example.com/' };
  assert.equal(failing(policyOf({ mode: 'standard' })).decide(request), false);
  assert.equal(failing(defaultPolicy()).decide(request), true);
  assert.equal(failing(policyOf({ mode: 'standard' })).decide({ ...request, url: 'http://[::1/' }), false);
});

test('the outbound check runs before the webview cookie and the visualizer restrictions, and keeps them', async (t) => {
  const own = await server(t);
  const denied = await server(t);
  const policy = policyOf({ mode: 'standard', rules: [{ id: 'no', action: 'deny', host: '*.localhost', ports: [denied.port] }] });
  const { outbound } = setup({ policy });
  const session = fakeSession();
  // Added after the other handlers, it still runs first.
  const sites = createWebviewSites();
  sites.connect(own.port, { name: 'c', value: 'v' });
  sites.connect(denied.port, { name: 'c', value: 'v' });
  sites.attach(/** @type {any} */ (session));
  requestHooks(session).add('beforeRequest', { urls: ['http://*/*'] }, details => (details.url.includes('/foreign') ? { cancel: true } : undefined));
  outbound.attach(session, 'tabs');
  assert.equal(await session.send(`http://abc.localhost:${own.port}${WEBVIEW_PATH}/index.html`), 'ok');
  assert.equal(await session.send(`http://abc.localhost:${denied.port}${WEBVIEW_PATH}/index.html`), 'blocked');
  // Allowed by the rules, still stopped by the restriction already there.
  assert.equal(await session.send(`http://127.0.0.1:${own.port}/foreign`), 'blocked');
  assert.deepEqual(own.hits, [`abc.localhost:${own.port}${WEBVIEW_PATH}/index.html cookie=c=v`]);
  assert.deepEqual(denied.hits, []);
});

test('a download whose URLs are denied is cancelled', () => {
  const policy = policyOf({ mode: 'standard', rules: [{ id: 'no', action: 'deny', host: 'blocked.example' }] });
  const { outbound, activity, asked } = setup({ policy, sources: { 3: TAB } });
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  const download = (chain) => {
    const item = { cancelled: false, getURLChain: () => chain, cancel() { this.cancelled = true; } };
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    session.emit('will-download', event, item, { id: 3 });
    return [event.prevented, item.cancelled];
  };
  assert.deepEqual(download(['https://ok.example/file']), [false, false]);
  assert.deepEqual(download(['https://ok.example/file', 'https://blocked.example/file']), [true, true]);
  // Allowed downloads were recorded as requests already; only the denial is recorded again.
  assert.deepEqual(activity.recent().map(event => [event.host, event.kind]), [['blocked.example', 'download']]);
  assert.deepEqual(asked.at(-1), ['tabs', 3]);
  const legacy = { getURL: () => 'https://blocked.example/x', cancel() { this.cancelled = true; }, cancelled: false };
  session.emit('will-download', { preventDefault() {} }, legacy, null);
  assert.equal(legacy.cancelled, true);
});

test('a denied external link never reaches the opener; an allowed one is a handoff to the browser', async () => {
  const policy = policyOf({ mode: 'standard', rules: [{ id: 'paste', action: 'deny', host: '*.paste.example' }] });
  const { outbound, activity } = setup({ policy });
  const opened = [];
  const open = outbound.opener(async url => { opened.push(url); });
  assert.equal(await open('https://a.paste.example/x?secret=1'), false);
  assert.equal(await open('https://github.com/worktabs/worktabs', /** @type {any} */ (TAB)), true);
  assert.equal(await open(/** @type {any} */ (null)), false);
  assert.equal(await open('https://[bad/'), false);
  assert.deepEqual(opened, ['https://github.com/worktabs/worktabs']);
  const events = activity.recent();
  assert.deepEqual(events.map(event => [event.path, event.action, event.handoff, event.host, event.source.kind]), [
    ['external-links', 'deny', 'browser', 'a.paste.example', 'app'],
    ['external-links', 'allow', 'browser', 'github.com', 'workload'],
  ]);
  assert.ok(!JSON.stringify(events).includes('secret'));
});

test('a link another app opens is checked too, and recorded by its scheme alone', async () => {
  const links = ['mailto:someone@example.com?subject=secret', 'vscode://file/C:/secret/a.js', 'file:///C:/secret/report.html', 'X-Custom+App:open?token=secret'];
  const run = async (policy, source = undefined) => {
    const { outbound, activity } = setup({ policy });
    const opened = [];
    const open = outbound.opener(async url => { opened.push(url); });
    const results = [];
    for (const url of links) results.push(await open(url, source));
    return { results, opened, events: activity.recent() };
  };
  // Standard lets them go, as a handoff to another app with nothing but the scheme.
  const standard = await run(policyOf({ mode: 'standard' }));
  assert.deepEqual(standard.results, [true, true, true, true]);
  assert.deepEqual(standard.opened, links);
  assert.deepEqual(standard.events.map(event => [event.protocol, event.host, event.port, event.handoff, event.action, event.reason]), [
    ['mailto', null, null, 'app', 'allow', 'default-allow'], ['vscode', null, null, 'app', 'allow', 'default-allow'],
    ['file', null, null, 'app', 'allow', 'default-allow'], ['x-custom+app', null, null, 'app', 'allow', 'default-allow'],
  ]);
  assert.ok(!JSON.stringify(standard.events).includes('secret') && !JSON.stringify(standard.events).includes('example.com'));
  // Monitor opens them and records what Standard would do.
  const monitor = await run(defaultPolicy());
  assert.deepEqual(monitor.results, [true, true, true, true]);
  assert.deepEqual(monitor.events[0].matched, { action: 'allow', reason: 'default-allow', rule: null });
  // No rule can allow a scheme: Strict and Offline deny them, and nothing reaches the opener.
  const strict = await run(policyOf({ mode: 'strict', rules: [{ id: 'gh', action: 'allow', host: 'github.com' }] }), /** @type {any} */ (TAB));
  assert.deepEqual(strict.results, [false, false, false, false]);
  assert.deepEqual(strict.opened, []);
  assert.deepEqual(strict.events.map(event => [event.action, event.reason, event.scope, event.source.kind]), Array(4).fill(['deny', 'not-allowed', 'app', 'workload']));
  const offline = await run(policyOf({ mode: 'standard', scopes: [{ worktree: TAB.worktree, mode: 'offline' }] }), /** @type {any} */ (TAB));
  assert.deepEqual(offline.opened, []);
  assert.deepEqual(new Set(offline.events.map(event => `${event.reason} ${event.scope}`)), new Set([`offline worktree:${TAB.worktree}`]));
  assert.deepEqual((await run(policyOf({ mode: 'strict' }), { kind: 'unknown' })).events[0].reason, 'unknown-source');
  // With no policy to apply, nothing goes.
  assert.deepEqual((await run(null)).opened, []);
  // A link the rules can read is decided by its destination, as a handoff to another app.
  const { outbound, activity } = setup({ policy: policyOf({ mode: 'strict', rules: [{ id: 'ws', action: 'allow', host: 'socket.example' }] }) });
  const open = outbound.opener(async () => {});
  assert.equal(await open('wss://socket.example/feed'), true);
  assert.equal(await open('wss://other.example/feed'), false);
  assert.deepEqual(activity.recent().map(event => [event.host, event.handoff, event.action]), [['socket.example', 'app', 'allow'], ['other.example', 'app', 'deny']]);
  // A link with no scheme cannot be read: only Monitor lets it go.
  assert.equal(await outbound.opener(async () => {})('no scheme at all'), false);
  assert.equal(await setup().outbound.opener(async () => {})('no scheme at all'), true);
});

test('the coverage report names what Electron covers and what it does not', () => {
  const windows = electronCoverage('strict', 'win32');
  const byPath = Object.fromEntries(windows.paths.map(item => [item.path, item]));
  for (const name of ['electron-app', 'electron-tabs', 'electron-header', 'electron-github']) {
    assert.equal(byPath[name].effective, 'strict');
    assert.equal(byPath[name].reason, 'covered');
  }
  assert.equal(byPath['external-links'].reason, 'handoff');
  for (const name of ['app-node', 'app-commands', 'workloads']) assert.equal(byPath[name].effective, 'unavailable');
  assert.equal(windows.complete, false);
  // Not tested beyond Windows yet: shown, never claimed as verified.
  const linux = electronCoverage('monitor', 'linux');
  assert.equal(linux.paths.find(item => item.path === 'electron-tabs').reason, 'unverified');
  assert.ok(electronPaths().every(item => typeof item.path === 'string'));
});

test("this machine's addresses are read again only now and then", () => {
  let reads = 0;
  const read = hostAddressReader(() => {
    reads++;
    return /** @type {any} */ ({ eth: [{ address: '192.0.2.5' }, { address: 'fe80::1%12' }], none: undefined });
  });
  assert.deepEqual(read(), ['192.0.2.5', 'fe80::1']);
  read();
  assert.equal(reads, 1);
  const broken = hostAddressReader(() => { throw new Error('no interfaces'); });
  assert.deepEqual(broken(), []);
});

test("a tab's local services are its own running code-server, and an unknown source gets none", () => {
  const ports = new Map([['C:/repo-a', 5001], ['C:/repo-b', 5002], ['', 5009]]);
  const tabs = [{ folder: 'C:/repo-a', server: 'running' }, { folder: 'C:/repo-b', server: 'stopped' }];
  const at = (host, port = 5001) => ({ protocol: 'http', host, port });
  const services = (source, destination = at('127.0.0.1'), probe = false) =>
    workbenchServices({ source: /** @type {any} */ (source), destination, tabs, ports, probe, webviewHost: '.localhost' });
  assert.deepEqual(services(TAB), [{ host: '127.0.0.1', port: 5001 }, { host: 'localhost', port: 5001 }]);
  assert.deepEqual(services(TAB, at('abc.localhost')).map(item => item.host), ['127.0.0.1', 'localhost', 'abc.localhost']);
  // A stopped tab's old port may belong to another server now.
  assert.deepEqual(services({ ...TAB, worktree: 'C:/repo-b' }), []);
  assert.deepEqual(services({ ...TAB, worktree: 'C:/elsewhere' }), []);
  // A tab that restarted on another port has only the new one.
  ports.set('C:/repo-a', 5003);
  assert.deepEqual(services(TAB).map(item => item.port), [5003, 5003]);
  // An unknown source cannot say which tab it serves, and the probe has only its own.
  assert.deepEqual(services({ kind: 'unknown' }), []);
  assert.deepEqual(services({ kind: 'app' }), []);
  assert.deepEqual(services({ kind: 'app' }, at('127.0.0.1'), true).map(item => item.port), [5009, 5009]);
  ports.delete('');
  assert.deepEqual(services({ kind: 'app' }, at('127.0.0.1'), true), []);
});
