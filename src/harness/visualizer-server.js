// Standalone bridge for the upstream servers. Neither CLI needs to open a browser.
// EOF covers Stop viewing and a desktop process that exits unexpectedly.
const path = require('path');
const { pathToFileURL } = require('url');
const team = require('./team');
let teamRequest;

// Node's permission model handles files and process creation. Before either
// package loads, also restrict the networking APIs available in this process.
// This is defense in depth for pinned tools, not an isolation boundary.
function restrictServer() {
  const permissions = process.permission;
  if (!permissions || !process.execArgv.includes('--permission') ||
      ['fs.read', 'fs.write', 'child', 'worker', 'addons'].some(scope => permissions.has(scope))) {
    throw new Error('Viewer permissions unavailable');
  }
  const deny = () => { throw new Error('Viewer network access denied'); };
  const net = require('node:net');
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (port, host, ...args) {
    if (!Number.isInteger(port) || host !== '127.0.0.1') return deny();
    return Reflect.apply(listen, this, [port, host, ...args]);
  };
  net.Socket.prototype.connect = deny;
  net.connect = net.createConnection = deny;
  require('node:tls').connect = deny;
  const udp = require('node:dgram');
  udp.createSocket = deny;
  udp.Socket.prototype.connect = udp.Socket.prototype.send = udp.Socket.prototype.bind = deny;
  const dns = require('node:dns');
  const lookup = dns.lookup;
  for (const api of [dns, dns.promises]) {
    for (const target of [api, api.Resolver.prototype]) {
      for (const key of Object.getOwnPropertyNames(target)) {
        if (/^(lookup|resolve|reverse|setServers)/.test(key)) target[key] = deny;
      }
    }
  }
  // Node calls lookup even when binding to a literal IPv4 address.
  Object.defineProperty(dns, 'lookup', { value: (host, ...args) => {
    if (host !== '127.0.0.1') return deny();
    return Reflect.apply(lookup, dns, [host, ...args]);
  } });
  globalThis.fetch = async () => deny();
  Object.defineProperty(globalThis, 'WebSocket', { value: undefined });
}

restrictServer();

// Both pinned tools use createServer(handler). Rungraph starts listening before
// it returns, so guard the handler before importing either tool in this process.
const http = require('http');
const { randomBytes } = require('crypto');
const token = randomBytes(32).toString('hex');
const create = http.createServer;
http.createServer = (handler) => {
  if (typeof handler !== 'function') throw new Error('Expected a request handler');
  return create((request, response) => {
    const host = '127.0.0.1:' + request.socket.localPort;
    const headers = request.headers;
    const origin = headers.origin;
    // Navigations and same-origin reads can omit Origin. Writes must include it.
    const allowed = origin === undefined ? ['GET', 'HEAD'].includes(request.method) : origin === 'http://' + host;
    if (!allowed || headers.host !== host || headers['x-worktabs-visualizer'] !== token) {
      response.writeHead(403).end();
      return;
    }
    delete headers['x-worktabs-visualizer'];
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-DNS-Prefetch-Control', 'off');
    // Office decodes its 3D models with WebAssembly and fetches blob textures.
    const scripts = tool === 'office' ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'" : "script-src 'self'";
    response.setHeader('Content-Security-Policy', [
      "default-src 'self'", scripts, "connect-src 'self' blob:", "img-src 'self' data: blob:",
      "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "object-src 'none'",
      "frame-src 'none'", "base-uri 'none'", "form-action 'none'",
    ].join('; '));
    if (!teamRequest?.(request, response)) handler(request, response);
  });
};
// Rungraph imports the named ESM export, while the office uses CommonJS.
require('module').syncBuiltinESMExports();

const { tool, dir, project, logs, privacy, reader, local } = JSON.parse(process.argv[1]);
process.stdin.on('end', () => process.exit(0)).resume();
const ready = (port) => process.stdout.write('WORKTABS_PORT ' + port + ' ' + token + '\n');

// Rungraph 0.8.1 compares cwd strings literally and uses "/" for descendants.
// Scope every scan in this viewer process, including lookups by run ID. Keep
// the recorded paths intact for the graph, file watcher and resume command.
async function rungraphProject() {
  if (process.platform !== 'win32') return project;
  const scanner = pathToFileURL(path.join(dir, 'src', 'scanner.js'));
  const { ADAPTERS } = await import(scanner.href);
  const root = path.resolve(project);
  for (const [i, adapter] of ADAPTERS.entries()) {
    ADAPTERS[i] = {
      ...adapter,
      async detect(dirs) {
        const runs = await adapter.detect(dirs);
        return runs.filter((run) => {
          if (!run.projectFromCwd) return adapter.matchesProject?.(run, root);
          if (!path.isAbsolute(run.project)) return false;
          const rel = path.relative(root, run.project);
          return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
        });
      },
    };
  }
  // The adapters already scoped the results. Skip the second, literal filter.
  return undefined;
}

async function serve() {
  const env = process.env;
  env.CLAUDE_CONFIG_DIR = logs.claude;
  env.CODEX_HOME = logs.codex;
  const server = path.join(dir, 'src', 'server.js');
  if (tool === 'rungraph') {
    for (const key of ['HERMES_HOME', 'OPENCODE_HOME', 'CURSOR_GLOBAL_STORAGE', 'CURSOR_CLI_HOME']) {
      env['RUNGRAPH_' + key] = '';
    }
    env.RUNGRAPH_CODEX_SESSIONS = path.join(env.CODEX_HOME, 'sessions');
    env.RUNGRAPH_CLAUDE_PROJECTS = path.join(env.CLAUDE_CONFIG_DIR, 'projects');
    const { startServer } = await import(pathToFileURL(server).href);
    // The embedded viewer must not start another agent in an external terminal.
    const { port } = await startServer({ preferredPort: 0, project: await rungraphProject(), launch: () => false });
    ready(port);
  } else {
    env.WMAD_NO_UPDATE_CHECK = '1';
    delete env.WMAD_MAGPIE_SOURCES;
    delete env.WMAD_MAGPIE_URL;
    const { Watcher } = require(path.join(dir, 'src', 'watcher.js'));
    const options = { hours: 24, privacy };
    const watcher = new Watcher(options).start();
    const send = (message) => process.stdout.write('WORKTABS_TEAM ' + JSON.stringify(message) + '\n');
    const receive = (fn) => require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
      fn(JSON.parse(line));
    });
    if (reader) {
      const roots = team.sourceRoots(reader, logs);
      const update = () => send({ roots, rows: team.teamRecords(watcher, privacy) });
      watcher.on('change', update);
      receive(({ id, key }) => {
        if (!privacy && typeof key === 'string' && key.length <= 600) send({ id, messages: watcher.transcript(key) });
      });
      update();
      return;
    }
    const { createServer, snapshot } = require(server);
    if (local) {
      local.roots = team.sourceRoots(local.name, logs);
      teamRequest = team.serveTeam({ watcher, snapshot, privacy, local, send, receive });
    }
    const app = createServer(local ? { on() {}, sessions: () => [] } : watcher, options);
    app.listen(0, '127.0.0.1', () => ready(app.address().port));
  }
}

serve().catch(() => process.exit(1));
