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
  const zoe = tool === 'zoetrope';
  const pattern = {
    office: /^whatsmyagentdoing-[a-f0-9]{40}$/,
    rungraph: /^rungraph-\d+\.\d+\.\d+$/,
    zoetrope: /^zoetrope-\d+\.\d+\.\d+-(?:x86_64-pc-windows-msvc|(?:x86_64|aarch64)-(?:apple-darwin|unknown-linux-musl))$/,
  }[tool];
  if (!pattern?.test?.(keep) || !path.isAbsolute(base)) return;
  const root = path.join(base, zoe ? 'zoetrope' : 'visualizers');
  if (!(await fs.lstat(base)).isDirectory() || !(await fs.lstat(root)).isDirectory()) return;
  // A desktop cache can hold this release for both Windows and WSL.
  const current = (name) => zoe ? name.split('-')[1] === keep.split('-')[1] : name === keep;
  const names = (await fs.readdir(root)).filter(name => pattern.test(name) && !current(name));
  if (!names.length) return;

  // Different desktop profiles share ~/.worktabs. A bridge has the full
  // installation path in its JSON argument. Check for a live PTY child too.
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
      const entry = zoe ? (name.endsWith('-msvc') ? 'zoe.exe' : 'zoe') : 'src/server.js';
      if (!(await fs.lstat(path.join(dir, entry))).isFile()) continue;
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
