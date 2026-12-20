// Reading files that may live in a WSL distribution or over SSH. A WSL folder is kept as its
// \\wsl.localhost path, which Windows can read directly, but that file share is slow (each stat or
// read is a round trip through the 9P server), sometimes stalls, and can wake a stopped
// distribution. When the distribution's agent (wsl-agent.js) is already running, the read goes
// through it instead, as SSH reads always do. Without a running agent the read stays direct:
// reading must never start an agent or a distribution. Windows and macOS paths are read with fs.
// Runs no Electron code, so the tests can load it.
const fs = require('fs');
const { parseLinuxPath, wslDistro } = require('./wsl');

// How long a request to the agent may take. A stat is quick; a range can be 8 MB of base64.
const STAT_TIMEOUT = 5000;
const READ_TIMEOUT = 15000;
// The most the agent reads in one request (readRange in wsl-agent.js).
const AGENT_RANGE = 8 * 1024 * 1024;

/**
 * @typedef {{ request: (message: object, timeout?: number) => Promise<any>, agent: any, host?: string|null }} AgentDistro
 * @typedef {{ distro?: (name: string) => AgentDistro }} FileOptions  distro: wslDistro, for the tests
 * @typedef {{ size: number, mtimeMs: number, birthtimeMs: number }} FileStat
 * @typedef {{ name: string, isFile: () => boolean, isDirectory: () => boolean }} FileEntry
 */

/**
 * Where a file is read: through an agent ({ distro, path } with the Linux path), or directly
 * (null). An SSH path always goes to its agent, which is the only way to reach it. A WSL path goes
 * to its distribution's agent only while one runs.
 * @param {string} file
 * @param {FileOptions} [options]
 * @returns {{ distro: AgentDistro, path: string } | null}
 */
function agentRoute(file, { distro = wslDistro } = {}) {
  const linux = typeof file === 'string' ? parseLinuxPath(file) : null;
  if (!linux) return null;
  const target = distro(linux.distro);
  if (!linux.distro.startsWith('ssh:') && !target.agent) return null;
  return { distro: target, path: linux.path };
}

/**
 * The size and times of a file. Rejects as fs.promises.stat does (error.code ENOENT when it is
 * missing).
 * @param {string} file
 * @param {FileOptions} [options]
 * @returns {Promise<FileStat>}
 */
async function fileStat(file, options) {
  const route = agentRoute(file, options);
  if (route) {
    const { size, mtimeMs, birthtimeMs } = await route.distro.request({ op: 'stat', path: route.path }, STAT_TIMEOUT);
    return { size, mtimeMs, birthtimeMs: birthtimeMs ?? 0 };
  }
  const { size, mtimeMs, birthtimeMs } = await fs.promises.stat(file);
  return { size, mtimeMs, birthtimeMs };
}

/**
 * Bytes `start` to `end` of a file (fewer at its end).
 * @param {string} file
 * @param {number} start
 * @param {number} end
 * @param {FileOptions} [options]
 * @returns {Promise<Buffer>}
 */
async function readRange(file, start, end, options) {
  const route = agentRoute(file, options);
  if (route) {
    // The agent reads at most AGENT_RANGE bytes at a time, so a longer range is read in parts.
    const parts = [];
    for (let at = start; at < end;) {
      const stop = Math.min(end, at + AGENT_RANGE);
      const reply = await route.distro.request({ op: 'readRange', path: route.path, start: at, end: stop }, READ_TIMEOUT);
      const part = Buffer.from(reply.data, 'base64');
      parts.push(part);
      if (part.length < stop - at) break;
      at = stop;
    }
    return Buffer.concat(parts);
  }
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/**
 * A whole (small) file as UTF-8 text. Rejects as fs.promises.readFile does.
 * @param {string} file
 * @param {FileOptions} [options]
 * @returns {Promise<string>}
 */
async function readText(file, options) {
  const route = agentRoute(file, options);
  if (route) return Buffer.from((await route.distro.request({ op: 'read', path: route.path }, READ_TIMEOUT)).data, 'base64').toString('utf8');
  return fs.promises.readFile(file, 'utf8');
}

/**
 * The entries of a folder, files and folders alike, like fs.promises.readdir with withFileTypes.
 * Rejects as it does.
 * @param {string} dir
 * @param {FileOptions} [options]
 * @returns {Promise<FileEntry[]>}
 */
async function readEntries(dir, options) {
  const route = agentRoute(dir, options);
  if (!route) return fs.promises.readdir(dir, { withFileTypes: true });
  const { entries } = await route.distro.request({ op: 'entries', path: route.path }, STAT_TIMEOUT);
  return entries.map(({ name, type }) => ({ name, isFile: () => type === 'file', isDirectory: () => type === 'directory' }));
}

module.exports = { agentRoute, fileStat, readRange, readText, readEntries };
