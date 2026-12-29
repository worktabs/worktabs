const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { createActivity } = require('../src/network/activity');
const { createElectronOutbound, electronCoverage, electronPaths, hostAddressReader, workbenchServices } = require('../src/network/electron-outbound');
const { decision, defaultPolicy, matchRule, modeFor, modeOf, parsePolicy, scopeChain } = require('../src/network/policy');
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
  session.webRequest = Object.fromEntries(['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived']
    .map(name => [name, (_filter, listener) => { listeners[name] = listener; }]));
  const ask = (name, details) => new Promise(resolve => (listeners[name] ? listeners[name](details, resolve) : resolve({})));
  // The headers a page gets once the session's handlers have seen its response.
  const respond = async (details, responseHeaders = {}) => {
    const answer = await ask('onHeadersReceived', { url: 'http://127.0.0.1:5001/', responseHeaders, ...details });
    return answer.responseHeaders || responseHeaders;
  };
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
  return Object.assign(session, { respond, send });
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

// Stands in for the core: just enough of its rules for these tests. The real one decides in
// core-binary.test.js, and its rules are tested in native/core.
function answer(policy, { kind, source, destination }) {
  const { mode, rule, scope } = kind === 'handoff' ? { mode: modeOf(policy, source), rule: null, scope: modeFor(policy, scopeChain(source)).scope } : matchRule(policy, source, destination);
  const say = (action, reason) => decision({ action, reason, mode, rule: rule && rule.id, scope });
  if (rule) return rule.action === 'deny' ? say('deny', 'rule-deny') : say('allow', 'rule-allow');
  if (mode === 'standard') return say('allow', 'default-allow');
  if (mode === 'offline') return say('deny', 'offline');
  if (source.kind === 'unknown') return say('deny', 'unknown-source');
  return kind === 'connection' && source.launch ? say('prompt', 'not-allowed') : say('deny', 'not-allowed');
}

function setup({ policy = defaultPolicy(), sources = {}, services = [], ask = undefined } = {}) {
  const activity = createActivity();
  const state = { policy };
  const asked = [];
  const questions = [];
  const outbound = createElectronOutbound({
    rules: () => state, activity, hostAddresses: () => [],
    ask: async question => {
      questions.push(question);
      return ask ? ask(question) : answer(state.policy, question);
    },
    sourceOf: (name, request) => {
      asked.push([name, request.webContentsId]);
      return typeof sources === 'function' ? sources(request) : sources[request.webContentsId] || { kind: 'unknown' };
    },
    localServices: (...asked) => (typeof services === 'function' ? services(...asked) : services),
  });
  return { outbound, activity, state, asked, questions };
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
  const { outbound, activity, questions } = setup({ policy });
  const session = fakeSession();
  outbound.attach(session, 'app');
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`), 'ok');
  // Monitor needs no core, and answers at once rather than hold the request.
  assert.deepEqual(questions, []);
  assert.ok(!(outbound.decide({ path: 'electron-app', name: 'app', source: { kind: 'app' }, url: 'http://127.0.0.1:1/' }) instanceof Promise));
  activity.clear();
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`), 'ok');
  // A URL the rules cannot read is only let through in Monitor.
  assert.equal(outbound.decide({ path: 'electron-app', name: 'app', source: { kind: 'app' }, url: 'http://[::1/' }).action, 'allow');
  const [event] = activity.recent();
  assert.equal(event.action, 'allow');
  assert.equal(event.reason, 'monitor');
  assert.deepEqual(event.matched, { action: 'deny', reason: 'rule-deny', rule: 'no' });
  assert.equal(activity.recent().length, 1);
});

test('the default policy changes nothing for existing users', async (t) => {
  const target = await server(t);
  const { outbound, questions } = setup();
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`), 'ok');
  assert.equal(await outbound.opener(async () => {})('https://example.com/'), true);
  assert.deepEqual(questions, []);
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
  // A request nobody owns (a service worker) never gets the tab's services as the tab does.
  assert.equal(await session.send(`http://127.0.0.1:${own.port}/sw`), 'blocked');
  assert.deepEqual(other.hits, []);
  assert.equal(own.hits.length, 2);
  assert.deepEqual(asked.map(([, id]) => id), [7, 7, 7, 7, undefined]);
  assert.ok(asked.every(([name]) => name === 'tabs'));
  // The tab's own traffic is not recorded; the denials are.
  const events = activity.recent();
  assert.deepEqual(events.map(event => [event.source.kind, event.reason, event.prompt, event.action]), [
    ['workload', 'not-allowed', 'unavailable', 'deny'], ['workload', 'not-allowed', 'unavailable', 'deny'], ['unknown', 'unknown-source', null, 'deny'],
  ]);
  assert.deepEqual(events[0].source, { kind: 'workload', repository: 'C:/repo', worktree: 'C:/repo-a' });
});

test('a request without a page must pass the rules of every source it could come from', async (t) => {
  const own = await server(t);
  const outside = await server(t);
  const origin = `http://abc.localhost:${own.port}`;
  const candidates = [{ kind: 'unknown' }, TAB, { ...TAB, worktree: 'C:/repo-b' }];
  const services = (name, source, destination, { initiatorOrigin }) => workbenchServices({ source, initiatorOrigin, destination,
    tabs: [{ folder: TAB.worktree, server: 'running' }], ports: new Map([[TAB.worktree, own.port]]), probe: false, webviewHost: '.localhost' });
  // The app is Monitor and the tab's worktree is Strict: a service worker must not escape into Monitor.
  const policy = policyOf({ mode: 'monitor', scopes: [{ worktree: TAB.worktree, mode: 'strict' }] });
  const { outbound, activity, questions } = setup({ policy, sources: () => candidates, services });
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  // A webview's service worker is loaded without a page, from its own site: that must keep working.
  assert.equal(await session.send(`http://abc.localhost:${own.port}${WEBVIEW_PATH}/service-worker.js`, { initiatorOrigin: origin }), 'ok');
  assert.deepEqual(questions, []);
  assert.equal(await session.send(`http://127.0.0.1:${outside.port}/sw`, { initiatorOrigin: origin }), 'blocked');
  assert.equal(await session.send(`http://127.0.0.1:${outside.port}/nobody`), 'blocked');
  assert.deepEqual(outside.hits, []);
  // Only the source that is not in Monitor needs the core. The denial is recorded as unknown.
  assert.deepEqual(questions.map(question => question.source.worktree), [TAB.worktree, TAB.worktree]);
  assert.deepEqual(activity.recent().map(event => [event.source.kind, event.action, event.scope]), Array(2).fill(['unknown', 'deny', `worktree:${TAB.worktree}`]));
  const unreadable = source => outbound.decide({ path: 'electron-tabs', name: 'tabs', source, url: 'http://[::1/' }).action;
  assert.equal(unreadable([{ kind: 'unknown' }, TAB]), 'deny');
  assert.equal(unreadable([{ kind: 'unknown' }, { kind: 'app' }]), 'allow');
  // Every candidate allowed: recorded once, as unknown.
  const { outbound: open, activity: seen } = setup({ policy: policyOf({ mode: 'standard' }), sources: () => candidates });
  const second = fakeSession();
  open.attach(second, 'tabs');
  assert.equal(await second.send(`http://registry.example:${outside.port}/`), 'ok');
  assert.deepEqual(seen.recent().map(event => [event.source.kind, event.action]), [['unknown', 'allow']]);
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

test('when the core cannot decide, a mode that blocks denies and says why, and Monitor goes on', async (t) => {
  const target = await server(t);
  const down = () => { throw new Error('the core could not start'); };
  const policy = policyOf({ mode: 'standard', scopes: [{ worktree: TAB.worktree, mode: 'monitor' }] });
  const { outbound, activity } = setup({ policy, sources: { 7: TAB }, ask: down });
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`), 'blocked');
  assert.equal(await session.send(`http://127.0.0.1:${target.port}/`, { webContentsId: 7 }), 'ok');
  let told = 0;
  const opened = [];
  const open = outbound.opener(async url => { opened.push(url); }, { unchecked: () => { told++; } });
  assert.equal(await open('https://github.com/'), false);
  assert.equal(await open('mailto:someone@example.com'), false);
  assert.equal(await open('https://github.com/', /** @type {any} */ (TAB)), true);
  assert.deepEqual([told, opened], [2, ['https://github.com/']]);
  assert.deepEqual(activity.recent().map(event => [event.action, event.reason, event.mode]), [
    ['deny', 'core-unavailable', 'standard'], ['allow', 'monitor', 'monitor'],
    ['deny', 'core-unavailable', 'standard'], ['deny', 'core-unavailable', 'standard'], ['allow', 'monitor', 'monitor'],
  ]);
  // A link the rules deny is what the user asked for: nothing to tell.
  const denied = setup({ policy: policyOf({ mode: 'offline' }) });
  assert.equal(await denied.outbound.opener(async () => {}, { unchecked: () => { told++; } })('https://github.com/'), false);
  assert.equal(told, 2);
});

test('an error while finding the local services does not stop a request in Monitor', async () => {
  const broken = () => { throw new Error('broken'); };
  const request = { path: 'electron-app', name: /** @type {const} */ ('app'), source: { kind: /** @type {const} */ ('app') }, url: 'https://example.com/' };
  assert.equal((await setup({ services: broken }).outbound.decide(request)).action, 'allow');
  assert.equal((await setup({ services: broken, policy: policyOf({ mode: 'offline' }) }).outbound.decide(request)).action, 'deny');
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

test('a page gets no WebRTC in Strict and Offline, and keeps it in Monitor and Standard', async () => {
  const page = { resourceType: 'mainFrame', webContentsId: 1 };
  const frame = { resourceType: 'subFrame', webContentsId: 1 };
  const NAME = 'Connection-Allowlist';
  for (const mode of ['monitor', 'standard', 'strict', 'offline']) {
    const { outbound } = setup({ sources: { 1: TAB }, policy: policyOf({ scopes: [{ worktree: TAB.worktree, mode }] }) });
    const session = fakeSession();
    outbound.attach(session, 'tabs');
    const cut = mode === 'strict' || mode === 'offline';
    assert.equal(outbound.cutsWebRtc(/** @type {any} */ (TAB)), cut, mode);
    for (const details of [page, frame]) assert.equal(NAME in await session.respond(details), cut, mode);
    // Only a page carries the policy: a script's or an image's response is left alone.
    assert.deepEqual(await session.respond({ resourceType: 'script', webContentsId: 1 }, { a: ['b'] }), { a: ['b'] });
  }
});

test('a page cannot loosen the WebRTC block with a header of its own, and keeps its others', async () => {
  const { outbound } = setup({ sources: { 1: TAB }, policy: policyOf({ mode: 'strict' }) });
  const session = fakeSession();
  outbound.attach(session, 'tabs');
  const headers = await session.respond({ resourceType: 'subFrame', webContentsId: 1 }, { 'connection-allowlist': ['("*://*:*/*"); webrtc=allow'], 'content-type': ['text/html'] });
  assert.deepEqual(Object.keys(headers).sort(), ['Connection-Allowlist', 'content-type']);
  assert.match(headers['Connection-Allowlist'].join(), /webrtc=block/);
});

test('WebRTC is cut while no policy may apply, and for a page of unknown owner when one owner blocks', () => {
  assert.equal(setup({ policy: null }).outbound.cutsWebRtc({ kind: 'app' }), true);
  const { outbound } = setup({ policy: policyOf({ scopes: [{ worktree: TAB.worktree, mode: 'strict' }] }) });
  assert.equal(outbound.cutsWebRtc([{ kind: 'unknown' }]), false);
  assert.equal(outbound.cutsWebRtc(/** @type {any} */ ([{ kind: 'unknown' }, TAB])), true);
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
  for (const name of ['tab-page-peers', 'app-node', 'app-commands', 'workloads']) assert.equal(byPath[name].effective, 'unavailable');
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

test("a tab's local services are its own running code-server, and a pageless request's the one it came from", () => {
  const ports = new Map([['C:/repo-a', 5001], ['C:/repo-b', 5002], ['', 5009]]);
  const tabs = [{ folder: 'C:/repo-a', server: 'running' }, { folder: 'C:/repo-b', server: 'stopped' }];
  const at = (host, port = 5001) => ({ protocol: 'http', host, port });
  const services = (source, destination = at('127.0.0.1'), probe = false, initiatorOrigin = undefined) =>
    workbenchServices({ source: /** @type {any} */ (source), initiatorOrigin, destination, tabs, ports, probe, webviewHost: '.localhost' });
  assert.deepEqual(services(TAB), [{ host: '127.0.0.1', port: 5001 }, { host: 'localhost', port: 5001 }]);
  assert.deepEqual(services(TAB, at('abc.localhost')).map(item => item.host), ['127.0.0.1', 'localhost', 'abc.localhost']);
  // A stopped tab's old port may belong to another server now.
  assert.deepEqual(services({ ...TAB, worktree: 'C:/repo-b' }), []);
  assert.deepEqual(services({ ...TAB, worktree: 'C:/elsewhere' }), []);
  // Nobody's request may only go back to the running code-server its origin is on.
  const from = (origin, probe = false) => services({ kind: 'unknown' }, at('abc.localhost'), probe, origin).map(item => item.port);
  assert.deepEqual(from('http://abc.localhost:5001'), [5001, 5001, 5001]);
  assert.deepEqual(from('http://127.0.0.1:5001'), [5001, 5001, 5001]);
  assert.deepEqual(from('http://127.0.0.1:5009', true), [5009, 5009, 5009]);
  for (const origin of ['http://abc.localhost:5002', 'http://127.0.0.1:5009', 'http://example.com:5001', 'https://127.0.0.1:5001', 'http://127.0.0.1', 'null', undefined]) {
    assert.deepEqual(from(origin), [], String(origin));
  }
  // A tab that restarted on another port has only the new one, and the probe has only its own.
  ports.set('C:/repo-a', 5003);
  assert.deepEqual(services(TAB).map(item => item.port), [5003, 5003]);
  assert.deepEqual(services({ kind: 'app' }), []);
  assert.deepEqual(services({ kind: 'app' }, at('127.0.0.1'), true).map(item => item.port), [5009, 5009]);
  ports.delete('');
  assert.deepEqual(services({ kind: 'app' }, at('127.0.0.1'), true), []);
});

test('a file is handed to its default app only where a file: link would be, and its path is not recorded', async () => {
  for (const [mode, allowed] of /** @type {const} */ ([['monitor', true], ['standard', true], ['strict', false], ['offline', false]])) {
    const { outbound, activity } = setup({ policy: policyOf({ mode: 'monitor', scopes: [{ worktree: TAB.worktree, mode }] }) });
    const opened = [];
    const open = outbound.fileOpener(async (file) => { opened.push(file); return ''; });
    // The path of a file in WSL names a host, which is not what decides.
    const file = '\\\\wsl.localhost\\Ubuntu\\secret\\report.html';
    assert.equal(await open(file, /** @type {any} */ (TAB)), allowed, mode);
    assert.deepEqual(opened, allowed ? [file] : [], mode);
    const [event] = activity.recent();
    assert.deepEqual([event.action, event.protocol, event.host], [allowed ? 'allow' : 'deny', 'file', null], mode);
    assert.ok(!JSON.stringify(event).includes('secret'), mode);
  }
  const { outbound } = setup({ policy: policyOf({ mode: 'monitor' }) });
  assert.equal(await outbound.fileOpener(async () => 'No application')('/page.html'), false);
});
