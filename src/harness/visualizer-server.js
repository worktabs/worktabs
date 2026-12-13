// Standalone bridge for the upstream servers. Neither CLI needs to open a browser.
// EOF covers Stop viewing and a desktop process that exits unexpectedly.
const path = require('path');
const { pathToFileURL } = require('url');

const { tool, dir, project } = JSON.parse(process.argv[1]);
process.stdin.on('end', () => process.exit(0)).resume();
const ready = (port) => process.stdout.write('WORKTABS_PORT ' + port + '\n');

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
    const { port } = await startServer({ preferredPort: 0, project, launch: () => false });
    ready(port);
  } else {
    env.WMAD_NO_UPDATE_CHECK = '1';
    delete env.WMAD_MAGPIE_SOURCES;
    delete env.WMAD_MAGPIE_URL;
    const { Watcher } = require(path.join(dir, 'src', 'watcher.js'));
    const { createServer } = require(server);
    const options = { hours: 24, privacy: true };
    const watcher = new Watcher(options).start();
    const app = createServer(watcher, options);
    app.listen(0, '127.0.0.1', () => ready(app.address().port));
  }
}

serve().catch(() => process.exit(1));
