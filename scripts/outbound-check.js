// Checks the outbound rules in a real Electron against two local servers: one allowed and one a
// rule denies. Run with `npx electron scripts/outbound-check.js`. It passes when the denied
// server receives nothing (a page's fetch, a redirect hop, a WebSocket handshake, a download, the
// main process's net.fetch) while the allowed one keeps working, the webview cookie is still
// added, and a denied external link never reaches the opener. Prints the results as JSON and
// exits with 1 on any failure. See docs/development.md#tests.
const http = require('node:http');
const { app, BrowserWindow, net, session } = require('electron');
const { createActivity } = require('../src/network/activity');
const { createElectronOutbound } = require('../src/network/electron-outbound');
const { parsePolicy } = require('../src/network/policy');
const { createWebviewSites } = require('../src/tabs/webview-sites');
const { WEBVIEW_PATH } = require('../src/tabs/tab-preload');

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
  const { policy } = parsePolicy(JSON.stringify({
    version: 1, mode: 'standard',
    rules: [{ id: 'denied-server', action: 'deny', host: '127.0.0.1', ports: [deniedPort] }],
  }));
  const activity = createActivity();
  const outbound = createElectronOutbound({
    rules: () => ({ policy }), activity, sourceOf: () => ({ kind: 'app' }), localServices: () => [],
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

  const events = activity.recent();
  const results = {
    page, netFetch, links, opened, deniedHits, allowedHits,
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
    deniedHits.length > 0 && 'the denied server received requests',
    events.some(event => /[?#]|\/(fetch|net|link|download)/.test(JSON.stringify(event))) && 'an event kept a path',
  ].filter(Boolean);
  console.log(JSON.stringify({ ...results, failures }, null, 2));
  app.exit(failures.length ? 1 : 0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
