// A hub uses root-relative assets and sockets, so its iframe needs its own
// origin. Keep the SSH/WSL tunnel private. Only this tab's Google frame gets
// the per-listener key, and only code-server receives the editor cookie.
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');

const HEADER = 'x-worktabs-hub';

async function remoteHub({ hooks, contents, wrappers, current, cookie, editorPort, hubPort, signal }) {
  const key = randomBytes(32).toString('hex');
  const prefix = '/proxy/' + hubPort;
  const sockets = new Set();
  let closed = false;
  const server = http.createServer((req, res) => forward(req, res));
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    forward(req, null, head);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const host = 'localhost:' + port;
  const origin = 'http://' + host;
  const remove = hooks.add('beforeSendHeaders', { urls: [origin + '/*', 'ws://' + host + '/*'] }, details => {
    const frame = details.frame;
    if (details.webContents !== contents || !wrappers.has(frame?.parent) || !current() ||
        (details.resourceType !== 'subFrame' && new URL(frame.url).origin !== origin)) return { cancel: true };
    const headers = { ...details.requestHeaders };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'cookie') delete headers[name];
    return { requestHeaders: { ...headers, [HEADER]: key } };
  });

  function navigate(event) {
    if (event.isMainFrame && !event.isSameDocument) close();
  }
  function close() {
    if (closed) return;
    closed = true;
    remove();
    signal.removeEventListener('abort', close);
    contents.off('did-start-navigation', navigate);
    contents.off('destroyed', close);
    contents.off('render-process-gone', close);
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  if (!current()) {
    close();
    return null;
  }
  signal.addEventListener('abort', close, { once: true });
  contents.on('did-start-navigation', navigate);
  contents.once('destroyed', close);
  contents.once('render-process-gone', close);
  return { origin, close };

  function forward(req, res, head = null) {
    const client = req.socket;
    if (req.headers.host !== host || req.headers[HEADER] !== key || closed || !current() ||
        !req.url.startsWith('/') || (!res && req.headers.upgrade?.toLowerCase() !== 'websocket')) {
      if (res) res.writeHead(403).end();
      else client.destroy();
      return;
    }
    const headers = { ...req.headers, cookie };
    delete headers[HEADER];
    delete headers.forwarded;
    delete headers['x-forwarded-host'];
    delete headers['x-forwarded-port'];
    const upstream = http.request({
      host: '127.0.0.1', port: editorPort, method: req.method, path: prefix + req.url, headers, agent: false,
    });
    const failed = () => {
      if (res && !res.headersSent) res.writeHead(502).end();
      else client.destroy();
    };
    upstream.on('error', failed);
    (res || client).once('close', () => upstream.destroy());
    upstream.on('response', reply => {
      if (!res) {
        reply.destroy();
        client.destroy();
        return;
      }
      delete reply.headers['set-cookie'];
      const location = reply.headers.location;
      if (location?.startsWith(prefix + '/')) reply.headers.location = location.slice(prefix.length);
      res.writeHead(reply.statusCode, reply.headers);
      reply.on('error', failed).pipe(res);
    });
    if (res) return req.pipe(upstream);
    upstream.on('upgrade', (reply, socket, rest) => {
      delete reply.headers['set-cookie'];
      socket.on('error', () => client.destroy());
      client.on('close', () => socket.destroy());
      socket.on('close', () => client.destroy());
      client.write('HTTP/1.1 101 Switching Protocols\r\n');
      for (const [name, value] of Object.entries(reply.headers)) client.write(name + ': ' + value + '\r\n');
      client.write('\r\n');
      if (rest.length) client.write(rest);
      if (head.length) socket.write(head);
      socket.pipe(client).pipe(socket);
    });
    upstream.end();
  }
}

// The chat and settings use the same hub. If Google restarts it, retire
// the previous listener before accepting a different destination.
function connectHub(options) {
  let active;
  return async (wrapper, hubPort) => {
    if (active?.port !== hubPort) {
      active?.ready.then(relay => relay?.close());
      const wrappers = new WeakSet();
      const ready = remoteHub({ ...options, wrappers, hubPort }).catch(() => null);
      active = { port: hubPort, ready, wrappers };
    }
    const pending = active;
    const relay = await pending.ready;
    if (!relay || pending !== active || !options.current()) {
      relay?.close();
      if (pending === active) active = null;
      return null;
    }
    pending.wrappers.add(wrapper);
    return relay.origin;
  };
}

module.exports = { connectHub };
