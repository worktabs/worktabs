// Where token-usage.js reads the agents' logs: this machine, and each WSL distribution Worktabs
// is connected to. SSH hosts are left out: their logs would cross the network on every read.
// Testable without Electron.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeFolder, windowsPath } = require('../wsl/wsl');
const { viewerRuntime } = require('../harness/visualizer-tools');
const { gitBashPath } = require('./worktree-paths');

/** @typedef {import('./token-usage').LogFile} LogFile */
/** @typedef {import('./token-usage').UsageSource} UsageSource */

// The folders that hold the logs under Claude Code's and Codex's own folders. Codex moves an
// archived conversation's file to archived_sessions.
function logFolders(claude, codex, join = path.join) {
  return [
    { dir: join(claude, 'projects'), kind: /** @type {const} */ ('claude') },
    { dir: join(codex, 'sessions'), kind: /** @type {const} */ ('codex') },
    { dir: join(codex, 'archived_sessions'), kind: /** @type {const} */ ('codex') },
  ];
}

// A transcript, with subagents' transcripts under <session>/subagents/; or a rollout file.
const isLog = (kind, name) => (kind === 'claude' ? name.endsWith('.jsonl') : /^rollout-.*\.jsonl$/.test(name));

/** @param {string} dir @param {'claude' | 'codex'} kind @param {LogFile[]} out */
async function walk(dir, kind, out) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file, kind, out);
    else if (entry.isFile() && isLog(kind, entry.name)) {
      try {
        const { size, mtimeMs } = await fs.promises.stat(file);
        out.push({ file, size, mtimeMs, kind });
      } catch {}
    }
  }
}

/**
 * This machine's logs, where Claude Code and Codex look for them (CLAUDE_CONFIG_DIR, CODEX_HOME).
 * On Windows, `folder` also reads Git Bash's /c/... paths, which shell commands use.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 * @returns {UsageSource & { dirs: string[] }} `dirs`: the log folders it reads
 */
function localSource({ env = process.env, home = os.homedir() } = {}) {
  const root = (custom, fallback) => (custom ? path.resolve(home, custom) : path.join(home, fallback));
  const folders = logFolders(root(env.CLAUDE_CONFIG_DIR, '.claude'), root(env.CODEX_HOME, '.codex'));
  return {
    id: 'local',
    dirs: folders.map(({ dir }) => dir),
    label: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    async list() {
      const out = [];
      for (const { dir, kind } of folders) await walk(dir, kind, out);
      return out;
    },
    async read(file, start, end) {
      const handle = await fs.promises.open(file, 'r');
      try {
        const buffer = Buffer.alloc(end - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    folder: (cwd) => (cwd ? normalizeFolder(process.platform === 'win32' ? gitBashPath(cwd) : cwd) : ''),
  };
}

// The Windows path of a folder under /mnt/<drive> in WSL, or '' for any other folder.
function mountedPath(dir) {
  const match = /^\/mnt\/([a-z])(\/.*)?$/i.exec(dir);
  return match ? `${match[1]}:${(match[2] || '/').replace(/\//g, '\\')}` : '';
}

// One spelling of a Windows folder for comparisons.
const windowsKey = (dir) => (dir ? path.win32.normalize(dir).replace(/\\+$/, '').toLowerCase() : '');

// Lists the logs under the folders given as arguments, one "<size> <mtime> <path>" per line.
const LIST_SCRIPT = 'for d; do [ -d "$d" ] && find "$d" -type f -name "*.jsonl" -printf "%s %T@ %p\\n"; done; true';

/**
 * A WSL distribution's logs, through the agent Worktabs already runs there. A log folder under
 * /mnt/<drive> that is one the local source reads (`local`, its `dirs`) is left out, so its
 * calls are not counted twice; another one there is read like the rest.
 * @param {any} manager the distribution's code-server manager (code-server-wsl.js)
 * @param {{ runtime?: typeof viewerRuntime, local?: string[] }} [options]
 * @returns {UsageSource}
 */
function wslSource(manager, { runtime = viewerRuntime, local = localSource().dirs } = {}) {
  const wsl = manager.wsl;
  const localKeys = new Set(local.map(windowsKey));
  const distro = wsl.name;
  return {
    id: `wsl:${distro.toLowerCase()}`,
    label: `WSL · ${distro}`,
    async list() {
      const logs = await runtime(manager);
      const folders = logFolders(logs.claude, logs.codex, path.posix.join).filter(({ dir }) => !localKeys.has(windowsKey(mountedPath(dir))));
      if (!folders.length) return [];
      const out = await wsl.exec('sh', ['-c', LIST_SCRIPT, 'sh', ...folders.map(({ dir }) => dir)], { timeout: 60000 });
      /** @type {LogFile[]} */
      const files = [];
      for (const line of out.split('\n')) {
        const match = /^(\d+) ([\d.]+) (\/.+)$/.exec(line);
        if (!match) continue;
        const file = match[3];
        const folder = folders.find(({ dir }) => file.startsWith(dir + '/'));
        if (folder && isLog(folder.kind, path.posix.basename(file))) {
          files.push({ file, size: Number(match[1]), mtimeMs: Number(match[2]) * 1000, kind: folder.kind });
        }
      }
      return files;
    },
    async read(file, start, end) {
      const reply = await wsl.request({ op: 'readRange', path: file, start, end }, 60000);
      return Buffer.from(reply.data, 'base64');
    },
    folder: (cwd) => (cwd.startsWith('/') ? windowsPath(distro, cwd) : ''),
  };
}

// The same distributions Team reads: connected directly, with code-server's node there.
function connectedWsl(manager) {
  return Boolean(manager && !manager.host && manager.wsl?.agent && manager.codeServerDir);
}

/** @param {{ wsl: Map<string, any> }} registry @returns {UsageSource[]} */
function usageSources(registry) {
  return [localSource(), ...[...registry.wsl.values()].filter(connectedWsl).map((manager) => wslSource(manager))];
}

module.exports = { localSource, wslSource, usageSources, connectedWsl, logFolders, mountedPath };
