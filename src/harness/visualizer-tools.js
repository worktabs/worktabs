const fs = require('fs');
const { setTimeout: delay } = require('timers/promises');
const path = require('path');
const { spawn } = require('child_process');
const { cleanEnv } = require('../code-server/code-server-launch');
const { WslDistro, windowsPath, parseWslPath } = require('../wsl/wsl');
const { t } = require('../i18n');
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
    fs.accessSync(path.join(source, asset.entry || asset.exe));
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

function runBridge(manager, file, options, output, exit, launch = spawn) {
  const script = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const args = ['-e', script, JSON.stringify(options)];
  const child = manager.wsl
    ? launch(manager.wsl.program, manager.wsl.wslArgs(manager.nodeExe, args), { windowsHide: true, env: WslDistro.env() })
    : launch(manager.nodeExe, args, { windowsHide: true, env: cleanEnv() });
  const paths = manager.wsl ? path.posix : path;
  trackViewer(child, options.exe ? paths.dirname(options.exe) : options.dir);
  let failed = false;
  child.stdout.setEncoding('utf8').on('data', output);
  child.stderr.resume();
  child.on('error', () => { failed = true; });
  child.on('close', (code) => exit(failed || code !== 0));
  // A final write can race a quit from the keyboard.
  child.stdin.on('error', () => {});
  return {
    send: (message) => child.stdin.write(JSON.stringify(message) + '\n'),
    stop: () => child.stdin.end(),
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
  const scope = {
    office: [
      t('It can read conversation history across all projects on this host.'),
      t('Private mode hides titles, prompts and replies in the office.'),
    ],
    rungraph: [t('Rungraph reads Claude Code and Codex transcripts for this worktree, including prompts and tool output.')],
    zoetrope: [t('Zoetrope reads local Claude Code and Codex transcripts, which can include prompts and tool output.'), t('It adds no hooks.')],
  };
  const detail = [
    t('This third-party tool runs with your account’s permissions.'),
    t('It runs outside the sandbox and can access other files.'),
    ...scope[tool],
    tool === 'rungraph'
      ? t('Worktabs downloads the reviewed version from npm and verifies its SHA-256 checksum.')
      : t('Worktabs downloads the reviewed version from GitHub and verifies its SHA-256 checksum.'),
  ];
  return {
    project: tool, type: 'question',
    message: t('Download and run {tool}?', { tool: toolCredits[tool].name + ' ' + pins[tool].version }),
    detail: detail.join(' '), buttons: [t('Download and run'), t('Cancel')], cancelId: 1,
  };
}

async function prepareWeb(dataDir, manager, tool, ask, net) {
  const dir = await ensureWeb(dataDir, manager, tool, ask, net);
  if (dir) await cleanVersions(dataDir, manager, tool, tools[tool].name);
  return dir;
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

function startWeb(manager, folder, { tool, dir, privacy = false }, ready, exit, launch = undefined) {
  const project = parseWslPath(folder)?.path || folder;
  let buffer = '';
  let waiting = true;
  const child = runBridge(manager, 'visualizer-server.js', { tool, dir, project, privacy }, (data) => {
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
  return { stop: () => { clearTimeout(timer); child.stop(); } };
}

module.exports = { downloadPrompt, install, runBridge, prepareWeb, startWeb };
