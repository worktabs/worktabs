// Checks in a real Electron that a visualizer's page has no way out but its own local server. Run
// with `npx electron scripts/viewer-check.js`. The app's own handlers and preload hold a test page
// that tries WebRTC and WebTransport from the page, from frames its scripts make and from workers.
// It passes when nothing arrives, the page still reaches its own server and the title bar's page
// lives on. The same page without the response header must get out, so that a check that cannot
// see a connection fails. Prints the results as JSON and exits with 1 on any failure.
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const { createServer } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { requestHooks } = require('../src/network/request-hooks');
const { createVisualizer } = require('../src/window/visualizer');
const { viewPreferences } = require('../src/window/web-preferences');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-viewer-check-'));
app.setPath('userData', profile);
app.on('window-all-closed', () => {});
ipcMain.on('i18n:get', event => { event.returnValue = {}; });

// Runs in pages and workers alike. A connection that is refused fails at once.
const TRANSPORT = `async (scope, port) => {
  if (!scope.WebTransport) return 'removed';
  try {
    const transport = new scope.WebTransport('https://127.0.0.1:' + port + '/');
    transport.closed.catch(() => {});
    return await Promise.race([transport.ready.then(() => 'open', () => 'failed'), new Promise(resolve => setTimeout(() => resolve('tried'), 1000))]);
  } catch { return 'failed'; }
}`;
const WORKER = `onmessage = async event => postMessage(await (${TRANSPORT})(self, event.data));`;
const PAGE = `<!doctype html><body><script>
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const transport = ${TRANSPORT};
  async function scopeOf(kind) {
    if (kind === 'page') return window;
    const frame = document.createElement('iframe');
    document.body.append(frame);
    await wait(200);
    return frame.contentWindow;
  }
  async function peer(scope, port) {
    if (!scope.RTCPeerConnection) return 'removed';
    const peer = new scope.RTCPeerConnection({ iceServers: [{ urls: 'turn:127.0.0.1:' + port + '?transport=tcp', username: 'a', credential: 'b' }] });
    peer.createDataChannel('data');
    await peer.setLocalDescription(await peer.createOffer());
    await wait(800);
    return 'tried';
  }
  const inWorker = (kind, port) => new Promise(resolve => {
    const worker = new Worker(kind === 'blob' ? URL.createObjectURL(new Blob([${JSON.stringify(WORKER)}])) : '/worker.js');
    worker.onmessage = event => resolve(event.data);
    worker.onerror = () => resolve('no worker');
    worker.postMessage(port);
  });
  async function own() {
    const text = url => fetch(url).then(answer => answer.text(), () => 'failed');
    const event = await new Promise(resolve => {
      const source = new EventSource('/events');
      source.onmessage = ({ data }) => { source.close(); resolve(data); };
      source.onerror = () => { source.close(); resolve('failed'); };
    });
    return [await text('/api'), event, await text(URL.createObjectURL(new Blob(['blob'])))].join(' ');
  }
</script>`;

/** @param {number} code */
function finish(code) {
  // Chromium can still hold a file of its profile: the system's cleanup takes what is left.
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* in use */ }
  app.exit(code);
}
const sleep = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(resolve, ms));
/** @param {any} server */
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const viewer = http.createServer((req, res) => {
  if (req.url === '/api') return res.end('api');
  const types = /** @type {Record<string, [string, string]>} */ ({ '/worker.js': ['text/javascript', WORKER], '/events': ['text/event-stream', 'data: event\n\n'] });
  const [type, body] = types[req.url || ''] || ['text/html', PAGE];
  // A viewer's own, looser header must not count.
  res.writeHead(200, { 'content-type': type, 'connection-allowlist': '("*://*:*/*"); webrtc=allow' });
  res.end(body);
});

/**
 * Runs `script` in a viewer's page, and counts what arrives at a TCP and a UDP port of its own.
 * @param {string} origin @param {boolean} held whether the page's responses go through the app
 * @param {(port: number) => string} script
 */
async function attempt(origin, held, script) {
  let arrived = 0;
  const tcp = createServer(socket => { arrived++; socket.on('error', () => {}); });
  const port = await listen(tcp);
  const udp = dgram.createSocket('udp4').on('message', () => { arrived++; });
  await new Promise(resolve => udp.bind(port, '127.0.0.1', () => resolve(undefined)));
  const win = new BrowserWindow({ show: false, webPreferences: viewPreferences({
    partition: `viewer-check-${port}`, nodeIntegrationInSubFrames: true, preload: path.join(__dirname, '..', 'src', 'harness-view', 'preload.js'),
  }) });
  if (held) {
    const visualizer = createVisualizer({
      revealSession() {}, send() {}, prepareWeb: async () => ({}),
      startWeb: (/** @type {any} */ _tab, /** @type {any} */ _tool, /** @type {(url: string, token: string) => void} */ ready) => { ready(`${origin}/`, 'token'); return { stop() {} }; },
    });
    visualizer.attach(win.webContents);
    visualizer.sync({ id: 'a', folder: profile }, true);
    await visualizer.command({ type: 'web', tool: 'rungraph' });
  } else requestHooks(win.webContents.session);
  await win.loadFile(path.join(profile, 'title-bar.html'));
  await win.webContents.executeJavaScript(`new Promise(resolve => {
    const frame = document.createElement('iframe');
    frame.onload = () => resolve(true);
    frame.src = ${JSON.stringify(`${origin}/`)};
    document.body.append(frame);
  })`);
  const [frame] = win.webContents.mainFrame.frames;
  const answer = await Promise.race([frame.executeJavaScript(script(port)).catch(() => 'page ended'), sleep(3000).then(() => 'no answer')]);
  const titleBar = await Promise.race([win.webContents.executeJavaScript('document.title').catch(() => 'gone'), sleep(1000).then(() => 'gone')]);
  win.destroy();
  udp.close();
  tcp.close();
  return { answer, arrived, titleBar };
}

app.whenReady().then(async () => {
  fs.writeFileSync(path.join(profile, 'title-bar.html'), '<!doctype html><title>title bar</title><body>');
  const origin = `http://127.0.0.1:${await listen(viewer)}`;
  /** @type {Record<string, (port: number) => string>} */
  const ways = {
    'WebRTC in the page': port => `scopeOf('page').then(scope => peer(scope, ${port}))`,
    'WebRTC in an empty frame': port => `scopeOf('empty').then(scope => peer(scope, ${port}))`,
    'WebTransport in the page': port => `scopeOf('page').then(scope => transport(scope, ${port}))`,
    'WebTransport in an empty frame': port => `scopeOf('empty').then(scope => transport(scope, ${port}))`,
    'WebTransport in a worker': port => `inWorker('file', ${port})`,
    'WebTransport in a blob worker': port => `inWorker('blob', ${port})`,
  };
  const names = Object.keys(ways);
  const all = (/** @type {boolean} */ held) => Promise.all(names.map(async name => [name, await attempt(origin, held, ways[name])]));
  const [held, free, own] = await Promise.all([all(true), all(false), attempt(origin, true, () => 'own()')]);
  const failures = [
    ...held.filter(([, result]) => result.arrived).map(([name]) => `${name} got out`),
    ...held.filter(([, result]) => result.titleBar !== 'title bar').map(([name]) => `${name} ended the title bar's page`),
    // The page itself has neither API: the preload removes them.
    ...free.filter(([name, result]) => !/in the page/.test(name) && !result.arrived).map(([name]) => `${name} was not seen without the header`),
    own.answer !== 'api event blob' && 'the page did not reach its own server',
  ].filter(Boolean);
  console.log(JSON.stringify({ held: Object.fromEntries(held), free: Object.fromEntries(free), own, failures }, null, 2));
  finish(failures.length ? 1 : 0);
}).catch(error => {
  console.error(error);
  finish(1);
});
