const fs = require('fs');
const { setTimeout: delay } = require('timers/promises');
const path = require('path');
const { spawn, execFile } = require('child_process');
const runNode = require('node:util').promisify(execFile);
const { logAgents, logHomes } = require('../agents/providers');
const { WslDistro, windowsPath, parseWslPath } = require('../wsl/wsl');
const { t } = require('../i18n');
const { jsonLine } = require('../util');
const { toolCredits } = require('../tool-credits');
const pins = require('./visualizers.json');
const { sha256File } = require('../self-update/stage');
const { cleanVersions, trackViewer } = require('./visualizer-cache');

async function install(dir, asset, { download, extract }) {
  fs.mkdirSync(dir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(dir, '.install-'));
  try {
    const archive = path.join(temp, path.basename(asset.url));
    await download(asset.url, archive, () => {});
    if (await sha256File(archive) !== asset.hash) throw new Error(t('The visualizer download failed its checksum check.'));
    await extract(archive, temp);
    const source = path.join(temp, asset.root || asset.name);
    fs.accessSync(path.join(source, asset.entry));
    // On Windows a scanner can still hold a file open just after tar exits.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(source, path.join(dir, asset.name));
        break;
      } catch (error) {
        if (attempt === 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        await delay(100 * (attempt + 1));
      }
    }
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Do not inherit tokens or NODE_OPTIONS that could expand the permission grants.
function viewerEnvironment() {
  const env = {};
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'LANG', 'TZ']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Query code-server's Node, which may be a different version from Electron.
// In WSL, resolve the agents' folders in the distribution's login environment.
async function viewerRuntime(manager) {
  const probe = "process.allowedNodeEnvironmentFlags.has('--allow-net')";
  const paths = manager.wsl ? path.posix : path;
  const home = manager.wsl ? manager.home : require('node:os').homedir();
  const variables = logAgents().map(({ logs }) => logs.home.variable);
  let env = process.env;
  let needsNetworkFlag;
  if (manager.wsl) {
    const query = 'JSON.stringify([' + [...variables.map((name) => 'process.env.' + name), probe].join(', ') + '])';
    const values = JSON.parse(await manager.wsl.exec(manager.nodeExe, ['-p', query], { shellEnv: true }));
    needsNetworkFlag = values.pop();
    env = Object.fromEntries(variables.map((name, i) => [name, values[i]]));
  } else {
    const { stdout } = await runNode(manager.nodeExe, ['-p', probe], { windowsHide: true, env: viewerEnvironment(), timeout: 5000 });
    needsNetworkFlag = stdout.trim() === 'true';
  }
  return { ...logHomes(env, home, paths), needsNetworkFlag };
}

// Both bridges run from -e because code-server's Node cannot load the
// desktop application's asar. Keep exactly the same permission checks.
function bridgeArgs(manager, options) {
  const script = fs.readFileSync(path.join(__dirname, 'visualizer-server.js'), 'utf8')
    .replace("require('./team')", () => !options.local && !options.reader ? 'null' : '(() => { const module = {};\n' +
      fs.readFileSync(path.join(__dirname, 'team.js'), 'utf8') + '\nreturn module.exports; })()');
  const paths = manager.wsl ? path.posix : path;
  const { dir, tool, logs } = options;
  // The pinned viewers read only Claude Code's and Codex's logs: another agent's folder is neither
  // granted here nor shown (team.js, visualizer-server.js).
  const reads = [dir, paths.join(logs.claude, 'projects'), paths.join(logs.codex, 'sessions')];
  if (tool === 'office') reads.push(paths.join(logs.codex, 'session_index.jsonl'));
  if (reads.some(file => !paths.isAbsolute(file) || file.includes('*') || file.startsWith('\\\\') || file.startsWith('//'))) {
    throw new Error(t('Cannot restrict access to the configured viewer or log folder.'));
  }
  // Newer Node versions require this flag even to bind a loopback listener.
  // The bridge applies the same outbound restrictions on both versions.
  const flags = logs.needsNetworkFlag ? ['--permission', '--allow-net'] : ['--permission'];
  return [...flags, ...reads.map(file => '--allow-fs-read=' + file), '-e', script, JSON.stringify(options)];
}

function runBridge(manager, options, output, exit, launch = spawn) {
  const args = bridgeArgs(manager, options);
  const child = manager.wsl
    ? launch(manager.wsl.program, manager.wsl.wslArgs('/usr/bin/env', ['-i', 'HOME=' + manager.home, manager.nodeExe, ...args]),
      { windowsHide: true, env: WslDistro.env() })
    : launch(manager.nodeExe, args, { windowsHide: true, env: viewerEnvironment() });
  trackViewer(child, options.dir);
  let failed = false;
  child.stdout.setEncoding('utf8').on('data', output);
  child.stderr.resume();
  child.on('error', () => { failed = true; });
  child.on('close', (code) => exit(failed || code !== 0));
  child.stdin.on('error', () => {});
  return {
    stop: () => child.stdin.end(),
    send: (message) => { if (child.stdin.writable) child.stdin.write(jsonLine(message)); },
  };
}

const { office, rungraph } = pins;
const tools = {
  rungraph: {
    name: 'rungraph-' + rungraph.version, root: 'package', entry: 'src/server.js',
    url: `https://registry.npmjs.org/rungraph/-/rungraph-${rungraph.version}.tgz`,
    hash: rungraph.archive,
  },
  office: {
    name: 'whatsmyagentdoing-' + office.commit, entry: 'src/server.js',
    url: `https://codeload.github.com/${toolCredits.office.repo}/tar.gz/${office.commit}`,
    hash: office.archive,
  },
};

function downloadPrompt(tool) {
  const scope = tool === 'office'
    ? t('It can read conversation history across all projects in the listed environments.')
    : t('Rungraph reads Claude Code and Codex transcripts for this worktree, including prompts and tool output.');
  const detail = [
    tool === 'office' ? t('Each reader can read its own files and Claude Code and Codex logs in its environment.')
      : t('The server can read its own files and Claude Code and Codex logs on this host.'),
    t('Worktabs restricts writes, child processes and outgoing connections. These limits do not fully isolate the tool.'),
    tool === 'rungraph'
      ? t('Worktabs downloads the reviewed version from npm and verifies its SHA-256 checksum.')
      : t('Worktabs downloads the reviewed version from GitHub and verifies its SHA-256 checksum.'),
  ];
  return {
    project: tool, version: pins[tool].version, commit: pins[tool].commit,
    scope, detail: detail.join(' '),
  };
}

async function prepareWeb(dataDir, manager, tool, ask, net) {
  if (manager?.host) throw new Error(t('Visualizers are unavailable over SSH.'));
  const dir = await ensureWeb(dataDir, manager, tool, ask, net);
  if (!dir) return null;
  await cleanVersions(dataDir, manager, tool, tools[tool].name);
  return { dir, logs: await viewerRuntime(manager) };
}

async function ensureWeb(dataDir, manager, tool, ask, net) {
  if (!manager?.codeServerDir) throw new Error(t('Wait for code-server to start, then try again.'));
  const asset = tools[tool];
  const dir = path.join(dataDir, 'visualizers');
  const local = path.join(dir, asset.name);
  const remote = manager.base + '/visualizers/' + asset.name;
  if (manager.wsl && await manager.exists(remote + '/' + asset.entry)) return remote;
  if (!fs.existsSync(path.join(local, asset.entry))) {
    const { response } = await ask(downloadPrompt(tool));
    if (response !== 0) return null;
    await install(dir, asset, net);
  }
  if (!manager.wsl) return local;

  // Publish the entire package at once, including the built frontend and license.
  const target = windowsPath(manager.wsl.name, remote);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const temp = await fs.promises.mkdtemp(target + '.install-');
  try {
    await fs.promises.cp(local, temp, { recursive: true });
    await fs.promises.rename(temp, target);
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
  return remote;
}

function startWeb(manager, folder, { tool, dir, logs, local = undefined, question = undefined }, ready, exit, launch = undefined) {
  const project = parseWslPath(folder)?.path || folder;
  let buffer = '';
  let waiting = true;
  const consume = teamLines(question);
  const child = runBridge(manager, { tool, dir, logs, project, local }, (data) => {
    if (question) consume(data);
    if (!waiting) return;
    buffer += data;
    const match = buffer.match(/^WORKTABS_PORT (\d{1,5}) ([0-9a-f]{64})\r?\n/m);
    if (!match || +match[1] < 1 || +match[1] > 65535) {
      buffer = buffer.slice(-128);
      return;
    }
    waiting = false;
    clearTimeout(timer);
    const query = tool === 'office' ? '?view=office&quality=high&scene=office' : '';
    ready('http://127.0.0.1:' + match[1] + '/' + query, match[2]);
  }, (failed) => {
    clearTimeout(timer);
    exit(failed || waiting);
  }, launch);
  const timer = setTimeout(() => {
    child.stop();
    exit(true);
  }, 30000);
  return { send: child.send, stop: () => { clearTimeout(timer); child.stop(); } };
}

function teamLines(receive) {
  let buffer = '';
  return (text) => {
    buffer += text;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('WORKTABS_TEAM ')) continue;
      let message;
      try { message = JSON.parse(line.slice('WORKTABS_TEAM '.length)); } catch { continue; }
      if (message && typeof message === 'object') receive(message);
    }
  };
}

module.exports = { bridgeArgs, teamLines, downloadPrompt, install, prepareWeb, startWeb, viewerRuntime };
