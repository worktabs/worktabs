// Checks the outbound rules in a real Electron, with the real core deciding, against two local
// servers: one allowed and one a rule denies. Run with `npx electron scripts/outbound-check.js`
// after `npm run build:core`. It passes when the denied server receives nothing (a page's fetch, a
// redirect hop, a WebSocket handshake, a download, the main process's net.fetch, a webview's
// service worker) while the allowed one keeps working, a webview's service worker still loads in a
// Strict tab, a page's WebRTC reaches its server in Standard and not in Strict, whichever frame
// opens it, the webview cookie is still added, a denied external link never reaches the opener,
// and nothing goes out once the core cannot run. Prints the results as JSON and
// exits with 1 on any failure. See docs/development.md#tests.
const http = require('node:http');
const path = require('node:path');
const { createServer } = require('node:net');
const { app, BrowserWindow, ipcMain, net, session } = require('electron');
const { createActivity } = require('../src/network/activity');
const { createCoreService } = require('../src/network/core-service');
const { createElectronOutbound, workbenchServices } = require('../src/network/electron-outbound');
const { parsePolicy } = require('../src/network/policy');
const { createWebviewSites } = require('../src/tabs/webview-sites');
const { WEBVIEW_PATH } = require('../src/tabs/tab-preload');

// A page that opens a WebRTC connection to a TURN server from a frame of its own: one it leaves
// empty, one it loads, or one it loads and writes a page into, as VS Code does with an extension's.
// Answers what the written page found, or whether the connection was tried.
const FRAMES = `
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function frame(kind) {
    const node = document.createElement('iframe');
    if (kind !== 'empty') node.src = '/site';
    document.body.append(node);
    await wait(500);
    if (kind === 'written') {
      node.contentDocument.open();
      node.contentDocument.write('<script>window.found = typeof RTCPeerConnection + "/" + typeof WebTransport<' + '/script>');
      node.contentDocument.close();
      return node.contentWindow.found;
    }
    return node.contentWindow;
  }
  async function connect(kind, port) {
    const from = kind === 'page' ? window : await frame(kind);
    if (!from.RTCPeerConnection) return 'removed';
    const peer = new from.RTCPeerConnection({ iceServers: [{ urls: 'turn:127.0.0.1:' + port + '?transport=tcp', username: 'a', credential: 'b' }] });
    peer.createDataChannel('data');
    await peer.setLocalDescription(await peer.createOffer());
    await wait(1000);
    return 'tried';
  }`;

/** @type {string[]} */
const allowedHits = [];
/** @type {string[]} */
const deniedHits = [];
let allowedPort = 0;
let deniedPort = 0;

const allowed = http.createServer((req, res) => {
  allowedHits.push(`${req.headers.host}${req.url} cookie=${req.headers.cookie || ''}`);
  if (req.url === '/redirect') {
    res.writeHead(302, { Location: `http://127.0.0.1:${deniedPort}/after-redirect` });
    return res.end();
  }
  if (req.url === '/worker.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end(`self.addEventListener('install', () => self.skipWaiting());
      self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
      self.addEventListener('message', event => event.waitUntil(Promise.all(event.data.map(url => fetch(url, { mode: 'no-cors' }).then(() => 'sent', () => 'blocked')))
        .then(results => event.source.postMessage(results))));`);
  }
  if (req.url === '/frames') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<script>${FRAMES}</script>`);
  }
  if (req.url === '/site') {
    res.setHeader('content-type', 'text/html');
    return res.end('<title>site</title>');
  }
  res.end('ok');
});
const denied = http.createServer((req, res) => {
  deniedHits.push(`${req.headers.host}${req.url}`);
  res.end('should not be reached');
});
denied.on('upgrade', (req, socket) => {
  deniedHits.push(`upgrade ${req.url}`);
  socket.destroy();
});

/** @param {http.Server} server */
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(/** @type {import('node:net').AddressInfo} */ (server.address()).port)));
const sleep = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  allowedPort = await listen(allowed);
  deniedPort = await listen(denied);
  const text = JSON.stringify({
    version: 1, mode: 'standard', scopes: [{ worktree: '/strict', mode: 'strict' }],
    rules: [{ id: 'denied-server', action: 'deny', host: '127.0.0.1', ports: [deniedPort] }],
  });
  const { policy } = parsePolicy(text);
  const activity = createActivity();
  const name = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';
  let exe = path.join(__dirname, '..', 'native', 'core', 'target', 'release', name);
  const core = () => createCoreService({ exe, enabled: () => false, blocks: () => true, rulesText: () => text });
  let service = core();
  const outbound = createElectronOutbound({
    rules: () => ({ policy }), activity, ask: question => service.decide(question), sourceOf: () => ({ kind: 'app' }), localServices: () => [],
  });
  // The sources and local services main.js gives a tab: its page is Strict, a pageless request anyone's.
  /** @type {import('../src/network/policy').Source} */
  const strictTab = { kind: 'workload', worktree: '/strict', launch: 'tab:1' };
  /** @type {string[]} */
  const pageless = [];
  const strict = createElectronOutbound({
    rules: () => ({ policy }), activity: createActivity(), ask: question => service.decide(question),
    sourceOf: (_name, request) => (typeof request.webContentsId === 'number' ? strictTab : [{ kind: 'unknown' }, strictTab]),
    localServices: (_name, source, destination, { initiatorOrigin }) => {
      if (source.kind === 'unknown') pageless.push(`${initiatorOrigin} -> ${destination.host}:${destination.port}`);
      return workbenchServices({ source, initiatorOrigin, destination, tabs: [{ folder: '/strict', server: 'running' }], ports: new Map([['/strict', allowedPort]]), probe: false, webviewHost: '.localhost' });
    },
  });
  const ses = session.fromPartition('outbound-check');
  outbound.attach(ses, 'tabs');
  outbound.attach(session.defaultSession, 'app');
  // The webview cookie handler shares the session's listeners and must keep working.
  const sites = createWebviewSites();
  sites.connect(allowedPort, { name: 'check', value: 'cookie' });
  sites.attach(ses);
  /** @type {string[]} */
  const opened = [];
  const open = outbound.opener(async url => { opened.push(url); });

  const win = new BrowserWindow({ show: false, webPreferences: { partition: 'outbound-check' } });
  await win.loadURL(`http://127.0.0.1:${allowedPort}/page`);
  const page = await win.webContents.executeJavaScript(`(async () => {
    const text = async (url, options) => { try { return await (await fetch(url, options)).text(); } catch (error) { return 'blocked'; } };
    return {
      allowed: await text('/allowed'),
      denied: await text('http://127.0.0.1:${deniedPort}/fetch'),
      redirect: await text('/redirect'),
      // Another site without CORS headers: the page cannot read the answer, so only the server's
      // log shows whether it arrived with the cookie.
      webview: await text('http://check.localhost:${allowedPort}${WEBVIEW_PATH}/index.html', { mode: 'no-cors' }),
      socket: await new Promise((resolve) => {
        const socket = new WebSocket('ws://127.0.0.1:${deniedPort}/socket');
        socket.onopen = () => resolve('open');
        socket.onerror = () => resolve('blocked');
        setTimeout(() => resolve('timeout'), 3000);
      }),
    };
  })()`);
  win.webContents.downloadURL(`http://127.0.0.1:${deniedPort}/download`);
  /** @param {string} url */
  const main = async url => { try { return await (await net.fetch(url)).text(); } catch { return 'blocked'; } };
  const netFetch = { allowed: await main(`http://127.0.0.1:${allowedPort}/net`), denied: await main(`http://127.0.0.1:${deniedPort}/net`) };
  const links = { denied: await open(`http://127.0.0.1:${deniedPort}/link`), allowed: await open(`http://127.0.0.1:${allowedPort}/link`) };
  await sleep(1000);

  // A webview's site in a Strict tab: its worker loads, reaches its own server and nothing else.
  strict.attach(session.fromPartition('outbound-check-strict'), 'tabs');
  const tab = new BrowserWindow({ show: false, webPreferences: { partition: 'outbound-check-strict' } });
  await tab.loadURL(`http://check.localhost:${allowedPort}/site`);
  const worker = await tab.webContents.executeJavaScript(`(async () => {
    await navigator.serviceWorker.register('/worker.js');
    const { active } = await navigator.serviceWorker.ready;
    const answer = new Promise(resolve => { navigator.serviceWorker.onmessage = event => resolve(event.data); setTimeout(() => resolve('timeout'), 5000); });
    active.postMessage(['/from-worker', 'http://127.0.0.1:${deniedPort}/from-worker', 'http://127.0.0.2:${deniedPort}/elsewhere']);
    return answer;
  })()`).catch(error => String(error));

  // WebRTC from the frames of a tab's page. Chromium may end a page that tries it in Strict.
  let peers = 0;
  const turn = createServer(socket => { peers++; socket.on('error', () => {}); });
  const turnPort = await new Promise(resolve => turn.listen(0, '127.0.0.1', () => resolve(/** @type {import('node:net').AddressInfo} */ (turn.address()).port)));
  ipcMain.on('outbound:cuts-webrtc', event => { event.returnValue = event.sender.session === session.fromPartition('outbound-check-strict'); });
  /** @type {Record<string, any>} */
  const webrtc = {};
  for (const [mode, partition] of [['standard', 'outbound-check'], ['strict', 'outbound-check-strict']]) {
    for (const kind of ['page', 'empty', 'loaded', 'written']) {
      const preload = kind === 'written' ? { preload: path.join(__dirname, '..', 'src', 'tabs', 'tab-preload.js'), nodeIntegrationInSubFrames: true } : {};
      const view = new BrowserWindow({ show: false, webPreferences: { partition, ...preload } });
      // The written page's frame is made inside a webview's own frame, where the preload runs.
      await view.loadURL(`http://127.0.0.1:${allowedPort}/${kind === 'written' ? 'site' : 'frames'}`);
      peers = 0;
      const script = kind === 'written'
        ? `new Promise(resolve => { const host = document.createElement('iframe'); host.onload = () => host.contentWindow.eval("frame('written')").then(resolve); host.src = '/frames'; document.body.append(host); })`
        : `connect('${kind}', ${turnPort})`;
      const answer = await Promise.race([view.webContents.executeJavaScript(script).catch(() => 'page ended'), sleep(3000).then(() => 'no answer')]);
      webrtc[`${mode} ${kind}`] = kind === 'written' ? answer : { answer, reached: peers };
      view.destroy();
    }
  }
  turn.close();

  // Without a core, a mode that blocks lets nothing out.
  service.stop();
  exe += '.missing';
  service = core();
  const before = allowedHits.length;
  const down = { net: await main(`http://127.0.0.1:${allowedPort}/down`), link: await open(`http://127.0.0.1:${allowedPort}/down`), reached: 0 };
  down.reached = allowedHits.length - before;
  service.stop();

  const events = activity.recent();
  const results = {
    page, netFetch, links, worker, pageless, webrtc, down, opened, deniedHits, allowedHits,
    recorded: events.map(event => `${event.path} ${event.action} ${event.reason} ${event.host}:${event.port} ${event.kind || ''}`),
  };
  const failures = [
    page.allowed !== 'ok' && 'the allowed fetch failed',
    page.denied !== 'blocked' && 'the denied fetch was not blocked',
    page.redirect !== 'blocked' && 'the redirect to the denied server was not blocked',
    page.socket !== 'blocked' && 'the WebSocket to the denied server was not blocked',
    page.webview === 'blocked' && 'the webview request failed',
    !allowedHits.some(hit => hit.includes(WEBVIEW_PATH) && hit.includes('cookie=check=cookie')) && 'the webview request had no cookie',
    netFetch.allowed !== 'ok' && 'the allowed net.fetch failed',
    netFetch.denied !== 'blocked' && 'the denied net.fetch was not blocked',
    (links.denied || !links.allowed || opened.length !== 1) && 'the external links were not decided',
    JSON.stringify(worker) !== '["sent","blocked","blocked"]' && 'the service worker of a Strict tab was not held to its own server',
    ['page', 'empty', 'loaded'].some(kind => webrtc[`strict ${kind}`].reached > 0) && 'WebRTC of a Strict page reached its server',
    // The same pages in Standard, so that a check that cannot see a connection fails.
    ['page', 'empty', 'loaded'].some(kind => webrtc[`standard ${kind}`].reached === 0) && 'WebRTC of a Standard page did not reach its server',
    (webrtc['strict written'] !== 'undefined/undefined' || webrtc['standard written'] !== 'function/function') && 'the page written into a webview did not lose WebRTC in Strict only',
    (down.net !== 'blocked' || down.link || down.reached > 0) && 'something went out without the core',
    deniedHits.length > 0 && 'the denied server received requests',
    events.some(event => /[?#]|\/(fetch|net|link|download|down)/.test(JSON.stringify(event))) && 'an event kept a path',
  ].filter(Boolean);
  console.log(JSON.stringify({ ...results, failures }, null, 2));
  app.exit(failures.length ? 1 : 0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
