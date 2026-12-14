// Standalone bridge for the upstream servers. Neither CLI needs to open a browser.
// EOF covers Stop viewing and a desktop process that exits unexpectedly.
const path = require('path');
const { pathToFileURL } = require('url');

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
    handler(request, response);
  });
};
// Rungraph imports the named ESM export, while the office uses CommonJS.
require('module').syncBuiltinESMExports();

const { tool, dir, project, privacy } = JSON.parse(process.argv[1]);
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
  const server = path.join(dir, 'src', 'server.js');
  if (tool === 'rungraph') {
    for (const key of ['HERMES_HOME', 'OPENCODE_HOME', 'CURSOR_GLOBAL_STORAGE', 'CURSOR_CLI_HOME']) {
      env['RUNGRAPH_' + key] = '';
    }
    if (env.CODEX_HOME) env.RUNGRAPH_CODEX_SESSIONS = path.join(env.CODEX_HOME, 'sessions');
    if (env.CLAUDE_CONFIG_DIR) env.RUNGRAPH_CLAUDE_PROJECTS = path.join(env.CLAUDE_CONFIG_DIR, 'projects');
    const { startServer } = await import(pathToFileURL(server).href);
    // The embedded viewer must not start another agent in an external terminal.
    const { port } = await startServer({ preferredPort: 0, project: await rungraphProject(), launch: () => false });
    ready(port);
  } else {
    env.WMAD_NO_UPDATE_CHECK = '1';
    delete env.WMAD_MAGPIE_SOURCES;
    delete env.WMAD_MAGPIE_URL;
    const { Watcher } = require(path.join(dir, 'src', 'watcher.js'));
    const { createServer } = require(server);
    const options = { hours: 24, privacy };
    const watcher = new Watcher(options).start();
    const app = createServer(watcher, options);
    app.listen(0, '127.0.0.1', () => ready(app.address().port));
  }
}

serve().catch(() => process.exit(1));
