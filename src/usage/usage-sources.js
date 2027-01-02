// Where token-usage.js reads the agents' logs: this machine, and each WSL distribution Worktabs
// is connected to. SSH hosts are left out: their logs would cross the network on every read.
// Testable without Electron.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PROVIDERS, logAgents, logHomes } = require('../agents/providers');
const { normalizeFolder, windowsPath } = require('../wsl/wsl');
const { viewerRuntime } = require('../harness/visualizer-tools');
const { gitBashPath } = require('./worktree-paths');

/** @typedef {import('./token-usage').LogFile} LogFile */
/** @typedef {import('./token-usage').UsageSource} UsageSource */

/** @typedef {{ dir: string, kind: string, isLog: (name: string) => boolean }} LogFolder */

// The folders that hold the logs under each agent's own folder (`homes`, by agent id).
/** @param {Record<string, string>} homes @returns {LogFolder[]} */
function logFolders(homes, join = path.join) {
  return logAgents().flatMap(({ id, logs }) => logs.folders.map((folder) => ({ dir: join(homes[id], folder), kind: id, isLog: logs.isLog })));
}

// A folder or log that is not there any more was deleted meanwhile, unless the whole log folder is
// gone too: its drive may have gone away.
/** @param {string} file @param {any} error @param {LogFolder} folder @param {(file: string, error: Error) => void} [failed] */
async function leftOut(file, error, folder, failed) {
  if (error.code !== 'ENOENT' || file === folder.dir) {
    failed?.(file, error);
    return;
  }
  await fs.promises.access(folder.dir).catch(() => failed?.(folder.dir, new Error('went away while it was listed')));
}

/**
 * @param {string} dir @param {LogFolder} folder the log folder `dir` is in @param {LogFile[]} out
 * @param {AbortSignal} [signal] @param {(file: string, error: Error) => void} [failed]
 */
async function walk(dir, folder, out, signal, failed) {
  signal?.throwIfAborted();
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    await leftOut(dir, error, folder, failed);
    return;
  }
  for (const entry of entries) {
    signal?.throwIfAborted();
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file, folder, out, signal, failed);
    else if (entry.isFile() && folder.isLog(entry.name)) {
      try {
        const { size, mtimeMs } = await fs.promises.stat(file);
        out.push({ file, size, mtimeMs, kind: folder.kind });
      } catch (error) {
        await leftOut(file, error, folder, failed);
      }
    }
  }
}

/**
 * This machine's logs, where each agent looks for them (its folder's variable, LogRules).
 * On Windows, `folder` also reads Git Bash's /c/... paths, which shell commands use.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 * @returns {UsageSource & { dirs: string[] }} `dirs`: the log folders it reads
 */
function localSource({ env = process.env, home = os.homedir() } = {}) {
  const folders = logFolders(logHomes(env, home, path));
  return {
    id: 'local',
    dirs: folders.map(({ dir }) => dir),
    label: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    async list(signal, failed) {
      const out = [];
      for (const folder of folders) await walk(folder.dir, folder, out, signal, failed);
      return out;
    },
    async read(file, start, end, signal) {
      const handle = await fs.promises.open(file, 'r');
      try {
        signal?.throwIfAborted();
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

// Lists the logs under the folders given as arguments, one "<size> <mtime> <path>" per line, and
// "! <folder><tab><reason>" for one that find could not list in full, or "? <folder>" for a missing one.
const LIST_SCRIPT = 'exec 3>&1; for d; do if [ -d "$d" ]; then '
  + 'e=$(find "$d" -type f -name "*.jsonl" -printf "%s %T@ %p\\n" 2>&1 >&3) || printf "! %s\\t%s\\n" "$d" "$e"; '
  + 'else echo "? $d"; fi; done; true';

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
    async list(signal, failed) {
      const homes = await runtime(manager);
      signal?.throwIfAborted();
      const folders = logFolders(homes, path.posix.join).filter(({ dir }) => !localKeys.has(windowsKey(mountedPath(dir))));
      if (!folders.length) return [];
      const out = await wsl.exec('sh', ['-c', LIST_SCRIPT, 'sh', ...folders.map(({ dir }) => dir)], { timeout: 60000 });
      /** @type {LogFile[]} */
      const files = [];
      for (const line of out.split('\n')) {
        const [dir, reason] = line.slice(2).split('\t');
        if (line.startsWith('! ')) failed?.(dir, new Error(reason || 'find failed'));
        if (line.startsWith('? ')) failed?.(dir, Object.assign(new Error('no such folder'), { code: 'ENOENT' }));
        const match = /^(\d+) ([\d.]+) (\/.+)$/.exec(line);
        if (!match) continue;
        const file = match[3];
        const folder = folders.find(({ dir }) => file.startsWith(dir + '/'));
        if (folder?.isLog(path.posix.basename(file))) {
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

/** @param {{ wsl: Map<string, any> }} registry @returns {(UsageSource | import('./token-usage').HistorySource)[]} */
function usageSources(registry, includeAntigravity = false, home = os.homedir()) {
  const local = localSource({ home });
  const sources = [local, ...[...registry.wsl.values()].filter(connectedWsl).map((manager) => wslSource(manager))];
  const history = PROVIDERS.antigravity.history;
  if (!includeAntigravity || !history) return sources;
  return [...sources, { id: 'antigravity', label: 'Antigravity', folder: local.folder,
    snapshot: (since, signal) => history(home, since, signal) }];
}

module.exports = { localSource, wslSource, usageSources, connectedWsl, logFolders, mountedPath };
