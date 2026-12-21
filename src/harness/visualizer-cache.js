// The desktop instance owns its data directory. Keep a bridge's files until
// the child actually closes, even after Stop viewing closes its input pipe.
const running = new Map();

function trackViewer(child, dir) {
  running.set(child, dir);
  child.once('close', () => running.delete(child));
}

// Also runs inside WSL with code-server's Node. Keep its dependencies local.
async function prune(base, tool, keep, active, shared) {
  const fs = require('fs').promises;
  const path = require('path');
  const pattern = {
    office: /^whatsmyagentdoing-[a-f0-9]{40}$/,
    rungraph: /^rungraph-\d+\.\d+\.\d+$/,
  }[tool];
  if (!pattern?.test?.(keep) || !path.isAbsolute(base)) return;
  const root = path.join(base, 'visualizers');
  if (!(await fs.lstat(base)).isDirectory() || !(await fs.lstat(root)).isDirectory()) return;
  const names = (await fs.readdir(root)).filter(name => pattern.test(name) && name !== keep);
  if (!names.length) return;

  // Different desktop profiles share ~/.worktabs. A bridge has the full
  // installation path in its JSON argument.
  const busy = new Set(active);
  if (shared) {
    for (const pid of await fs.readdir('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const args = await fs.readFile('/proc/' + pid + '/cmdline', 'utf8');
        for (const name of names) {
          const dir = path.join(root, name);
          if (args.includes(dir + '/') || args.includes(JSON.stringify(dir))) busy.add(dir);
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') return;
      }
    }
  }
  for (const name of names) {
    const dir = path.join(root, name);
    if (busy.has(dir)) continue;
    try {
      if (!(await fs.lstat(dir)).isDirectory()) continue;
      if (!(await fs.lstat(path.join(dir, 'src/server.js'))).isFile()) continue;
      await fs.rm(dir, { recursive: true });
    } catch {
      // A busy or incomplete installation can be checked on the next launch.
    }
  }
}

async function cleanVersions(dataDir, manager, tool, keep) {
  const active = [...running.values()];
  await prune(dataDir, tool, keep, active, false).catch(() => {});
  if (manager.wsl) {
    const args = JSON.stringify([manager.base, tool, keep, active.filter(dir => dir.startsWith(manager.base + '/')), true]);
    const script = '(' + prune.toString() + ')(...JSON.parse(process.argv[1])).catch(() => {})';
    try {
      await manager.wsl.exec(manager.nodeExe, ['-e', script, args]);
    } catch {
      // Cleanup must not make a usable cached viewer unavailable.
    }
  }
}

module.exports = { cleanVersions, trackViewer };
