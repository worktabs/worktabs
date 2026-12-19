// Where ghq keeps repositories, read from the settings ghq reads, and a scan of those folders that
// stands in for `ghq list` where ghq is not installed. Worktabs borrows ghq's layout
// (<root>/<host>/<owner>/<name>) rather than a layout of its own, so that installing ghq later
// finds the same repositories. Runs no Electron code, so the tests can load it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../commands');
const { windowsPath, wslDistro } = require('../wsl/wsl');

// What ghq counts as a repository: a folder with one of these. Those ending in "/" must be
// folders (ghq's vcsContentsMap).
const VCS_MARKERS = ['.git/', '.svn/', '.hg/', '_darcs/', '.bzr/', '.fslckout', '_FOSSIL_'];
// How deep under a root the scan looks: <host>/<owner>/<name> is 3, a GitLab subgroup is deeper.
// A root set by mistake (a drive, a home folder) must not make a scan run for minutes.
const SCAN_DEPTH = 6;

// The settings ghq reads for its roots, as found on one machine or distribution:
//   envRoot: GHQ_ROOT ('' when unset)
//   configRoots: every ghq.root in git's settings, in git's order
//   urlRoots: the ghq.<url>.root values
//   urlMatch: when read for a repository's address, the ghq.root git picks for it
//     (`git config --get-urlmatch`: its ghq.<url>.root, else the last ghq.root), else ''
//   home: the home folder
/** @typedef {{ envRoot: string, configRoots: string[], urlRoots: string[], urlMatch?: string, home: string }} GhqSettings */

// The roots, as ghq resolves them:
//   roots: those clones go into, the primary first
//   primary: roots[0], where a new clone goes
//   urlRoots: the ghq.<url>.root folders that are not among `roots`, listed but not cloned into
//   forUrl: where a repository goes, for settings read for its address: the primary under
//     GHQ_ROOT, else urlMatch, else the primary (ghq's getRoot)
//   configured: whether GHQ_ROOT, ghq.root or a ghq.<url>.root for the address names a root;
//     false means ghq's default ~/ghq, which nobody chose
/** @typedef {{ roots: string[], primary: string, urlRoots: string[], forUrl: string, configured: boolean }} GhqRoots */

// `~` or `~/...` under `home`, as ghq expands them.
function expandHome(p, home, api) {
  if (p === '~') return home;
  if (/^~[\\/]/.test(p)) return api.join(home, p.slice(2));
  return p;
}

// A folder without the separator at its end, which ghq leaves out too; a drive or / keeps it.
function withoutSlash(p, api) {
  const trimmed = p.replace(/[\\/]+$/, '');
  return trimmed && api.parse(p).root !== p ? trimmed : p;
}

/**
 * The roots from what `settings` says (see GhqSettings), as ghq resolves them: GHQ_ROOT replaces
 * ghq.root and its first entry is primary; of several ghq.root values the last is primary;
 * neither gives ~/ghq. Paths that are not absolute are left out: ghq would take them from the
 * folder it runs in, which means nothing to an app.
 * @param {GhqSettings} settings
 * @param {string} [platform] 'win32' for Windows' paths, else POSIX (macOS, a WSL distribution)
 * @returns {GhqRoots}
 */
function resolveGhqRoots({ envRoot, configRoots, urlRoots, urlMatch = '', home }, platform = process.platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const usable = (list) => list.map((p) => p.trim()).filter(Boolean).map((p) => expandHome(p, home, api)).filter((p) => api.isAbsolute(p)).map((p) => withoutSlash(api.normalize(p), api));
  const key = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const unique = (list, seen = new Set()) => list.filter((p) => !seen.has(key(p)) && seen.add(key(p)));
  const named = envRoot ? envRoot.split(platform === 'win32' ? ';' : ':') : [...configRoots].reverse();
  const listed = unique(usable(named));
  const roots = listed.length ? listed : [api.join(home, 'ghq')];
  const [matched] = envRoot ? [] : usable([urlMatch]);
  return {
    roots,
    primary: roots[0],
    urlRoots: unique(usable(urlRoots), new Set(roots.map(key))),
    forUrl: matched || roots[0],
    configured: listed.length > 0 || Boolean(matched),
  };
}

// The values of `git config --get-regexp '^ghq\..+\.root$'`: one "<key> <value>" a line.
function urlRootValues(out) {
  return String(out)
    .split(/\r?\n/)
    .map((line) => /^ghq\..+\.root\s+(.+)$/i.exec(line.trim()))
    .filter(Boolean)
    .map((match) => match[1]);
}

const lines = (out) => String(out).split(/\r?\n/).filter((line) => line.trim());

/**
 * GhqSettings here (Windows or macOS), read with git from the home folder so that a repository's
 * own settings do not count; with `url`, also the root git picks for that address. git exits
 * with 1 when a key is not set; any other failure rejects, since taking it for "not set" would
 * ask for a root that is set.
 * @param {{ url?: string, run?: typeof run, env?: NodeJS.ProcessEnv, home?: string }} [options]
 * @returns {Promise<GhqSettings>}
 */
async function readGhqSettings({ url = '', run: runCommand = run, env = process.env, home = os.homedir() } = {}) {
  const get = (args) =>
    runCommand('git', ['config', '--path', ...args], 15000, { cwd: home }).catch((error) => {
      if (error.code === 1) return '';
      throw error;
    });
  const [configRoots, urlRoots, urlMatch] = await Promise.all([
    get(['--get-all', 'ghq.root']),
    get(['--get-regexp', '^ghq\\..+\\.root$']),
    url ? get(['--get-urlmatch', 'ghq.root', url]) : '',
  ]);
  return { envRoot: env.GHQ_ROOT || '', configRoots: lines(configRoots), urlRoots: urlRootValues(urlRoots), urlMatch: lines(urlMatch).pop() || '', home };
}

// The same in a WSL distribution or on an SSH host: one POSIX sh script, with the user's shell
// environment (GHQ_ROOT is often set in a start-up file). Each line is tagged, as start-up files
// may print lines of their own. A repository's address, when given, comes as $1. Also the base
// of the scan without ghq there (#366).
const SETTINGS_SCRIPT = [
  'cd ~ 2>/dev/null',
  'printf "home %s\\n" "$HOME"',
  'printf "env %s\\n" "$GHQ_ROOT"',
  'git config --path --get-all ghq.root | while IFS= read -r p; do printf "root %s\\n" "$p"; done',
  'git config --path --get-regexp "^ghq\\..+\\.root$" | while IFS= read -r p; do printf "url %s\\n" "$p"; done',
  'if [ -n "$1" ]; then git config --path --get-urlmatch ghq.root "$1" | while IFS= read -r p; do printf "match %s\\n" "$p"; done; fi',
].join('; ');

// The repositories of a WSL distribution or an SSH host, as one POSIX sh script passed with
// `sh -c` on each read, so that nothing is installed there: it needs sh, find and git. With ghq
// it prints "ghq", then the repositories of `ghq list --full-path`. Without ghq it finds the
// roots as resolveGhqRoots does (GHQ_ROOT, else every ghq.root, else ~/ghq; and the
// ghq.<url>.root folders) and scans them as scanRoots does: a folder with a VCS_MARKERS entry is a
// repository, the scan does not look inside one, leaves out a linked worktree (a .git file) and
// stops SCAN_DEPTH levels below a root. It scans a level at a time, so that a level costs two
// `find` runs rather than a process for each folder. Each repository is a line: "g <path>" for
// git, "- <path>" for another version control system. No line break inside: the script reaches
// sh through wsl.exe's command line.
const REPOS_SCRIPT = [
  'cd ~ 2>/dev/null',
  'if command -v ghq >/dev/null 2>&1; then echo ghq; ghq list --full-path | while IFS= read -r p; do if [ -d "$p/.git" ]; then printf "g %s\\n" "$p"; elif [ ! -e "$p/.git" ]; then printf -- "- %s\\n" "$p"; fi; done; exit 0; fi',
  'nl=$(printf "\\nx"); nl=${nl%x}; roots=""',
  // An absolute root, `~` expanded, without a slash at its end, as resolveGhqRoots keeps them.
  'add() { a=$1; case $a in "~") a=$HOME;; "~/"*) a=$HOME/${a#"~/"};; esac; while case $a in ?*/) true;; *) false;; esac; do a=${a%/}; done; case $a in /*) roots=$roots$a$nl;; esac; }',
  'old=$IFS; set -f',
  'if [ -n "$GHQ_ROOT" ]; then IFS=:; for r in $GHQ_ROOT; do add "$r"; done; else IFS=$nl; for r in $(git config --path --get-all ghq.root 2>/dev/null); do add "$r"; done; fi',
  '[ -n "$roots" ] || add "$HOME/ghq"',
  'IFS=$nl; for l in $(git config --path --get-regexp "^ghq\\..+\\.root$" 2>/dev/null); do add "${l#* }"; done',
  'IFS=$old; set +f',
  // A level a turn: its folders ("d <path>") and their other entries ("f <path>"). awk prints the
  // repositories among the level's folders, and after "n " the folders of the next level.
  `level=0; front=$roots; while [ -n "$front" ]; do out=$(printf "%s" "$front" | tr "\\n" "\\000" | xargs -0 sh -c 'find -L "$@" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sed "s/^/d /"; find -L "$@" -mindepth 1 -maxdepth 1 ! -type d 2>/dev/null | sed "s/^/f /"' sh)`,
  `res=$(printf "%s\\n" "$out" | awk -v level=$level -v max=${SCAN_DEPTH} 'length($0) < 3 { next } { t = substr($0, 1, 1); p = substr($0, 3); n = p; sub(/.*\\//, "", n); d = substr(p, 1, length(p) - length(n) - 1); if (level > 0) { k = 0; if (n == ".git") k = (t == "d") ? 3 : 2; else if ((t == "d" && (n == ".svn" || n == ".hg" || n == "_darcs" || n == ".bzr")) || n == ".fslckout" || n == "_FOSSIL_") k = 1; if (k > kind[d]) kind[d] = k } if (t == "d") { c++; cp[c] = p; cd[c] = d } } END { for (d in kind) if (kind[d] == 3) print "g " d; else if (kind[d] == 1) print "- " d; if (level < max) for (i = 1; i <= c; i++) if (!kind[cd[i]]) print "n " cp[i] }')`,
  'printf "%s\\n" "$res" | sed -n "/^[g-] /p"; front=$(printf "%s\\n" "$res" | sed -n "s/^n //p"); level=$((level + 1)); done',
].join('; ');

// GhqSettings from what SETTINGS_SCRIPT printed.
function parseSettingsOutput(out) {
  const tagged = (tag) => String(out).split(/\r?\n/).filter((line) => line.startsWith(`${tag} `)).map((line) => line.slice(tag.length + 1));
  return {
    home: tagged('home').pop() || '',
    envRoot: (tagged('env').pop() || '').trim(),
    configRoots: tagged('root').filter((p) => p.trim()),
    urlRoots: urlRootValues(tagged('url').join('\n')),
    urlMatch: tagged('match').pop() || '',
  };
}

/**
 * GhqSettings in a WSL distribution, its paths as Linux paths; with `url`, as readGhqSettings.
 * Rejects when wsl.exe fails.
 * @param {string} distro
 * @param {{ url?: string, distroOf?: typeof wslDistro }} [options]
 * @returns {Promise<GhqSettings>}
 */
async function readWslGhqSettings(distro, { url = '', distroOf = wslDistro } = {}) {
  const out = await distroOf(distro).exec('sh', ['-c', SETTINGS_SCRIPT, 'sh', url], { timeout: 30000, shellEnv: true });
  const settings = parseSettingsOutput(out);
  if (!settings.home.startsWith('/')) throw new Error(`no home folder in WSL (${distro})`);
  return settings;
}

// GhqRoots in a WSL distribution with Windows' paths to them (\\wsl.localhost\...), as the app
// keeps folders there.
function wslRoots(distro, roots) {
  const local = (p) => windowsPath(distro, p);
  return { ...roots, roots: roots.roots.map(local), primary: local(roots.primary), urlRoots: roots.urlRoots.map(local), forUrl: local(roots.forUrl) };
}

/**
 * GhqRoots where a clone goes: in the WSL distribution `distro`, or here (null), read for the
 * repository's address `url`.
 * @param {string | null} distro
 * @param {string} url
 * @returns {Promise<GhqRoots>}
 */
async function ghqRootsAt(distro, url) {
  if (distro) return wslRoots(distro, resolveGhqRoots(await readWslGhqSettings(distro, { url }), 'linux'));
  return resolveGhqRoots(await readGhqSettings({ url }), process.platform);
}

// ---- Scanning without ghq -------------------------------------------------------------------

// What a folder holding `entries` is: 'git' (a .git folder), 'vcs' (another version control
// system), 'worktree' (a .git file: a linked worktree, listed under its repository instead), or
// null.
function folderKind(entries) {
  const has = (marker) => entries.some((entry) => (marker.endsWith('/') ? entry.name === marker.slice(0, -1) && entry.isDirectory() : entry.name === marker));
  if (has('.git/')) return 'git';
  if (entries.some((entry) => entry.name === '.git')) return 'worktree';
  return VCS_MARKERS.some(has) ? 'vcs' : null;
}

/**
 * The repositories under `roots`, as `ghq list --full-path` would list them: a folder with a
 * VCS_MARKERS entry is one, and the scan does not look inside it. Folders that cannot be read
 * are passed over. Symbolic links to folders are followed, as ghq does; the depth limit keeps a
 * loop short. The roots themselves are not repositories. Each repository once, by path.
 * @param {string[]} roots
 * @param {{ readdir?: typeof fs.promises.readdir, stat?: typeof fs.promises.stat, depth?: number, api?: typeof path }} [deps]
 * @returns {Promise<{ path: string, git: boolean }[]>}
 */
async function scanRoots(roots, { readdir = fs.promises.readdir, stat = fs.promises.stat, depth = SCAN_DEPTH, api = path } = {}) {
  const found = new Map();
  async function isFolder(dir, entry) {
    if (entry.isDirectory()) return true;
    if (!entry.isSymbolicLink()) return false;
    return stat(api.join(dir, entry.name)).then((info) => info.isDirectory(), () => false);
  }
  async function walk(dir, level) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (level > 0) {
      const kind = folderKind(entries);
      if (kind === 'worktree') return;
      if (kind) {
        found.set(dir.toLowerCase(), { path: dir, git: kind === 'git' });
        return;
      }
    }
    if (level >= depth) return;
    const folders = await Promise.all(entries.map(async (entry) => ((await isFolder(dir, entry)) ? entry.name : null)));
    await Promise.all(folders.filter(Boolean).map((name) => walk(api.join(dir, name), level + 1)));
  }
  await Promise.all(roots.map((root) => walk(root, 0)));
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path, 'en', { sensitivity: 'base' }));
}

/**
 * How many of the repositories at `paths` are under each root (the Locations pane in
 * Settings shows it beside each root). A repository under two roots (one inside the other)
 * counts for the deeper one.
 * @param {string[]} roots
 * @param {string[]} paths
 * @param {string} [platform] 'win32' compares without case, as Windows' folders are
 * @returns {number[]}
 */
function reposUnder(roots, paths, platform = process.platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const key = (p) => {
    const normal = api.normalize(p).replace(/[\\/]+$/, '');
    return platform === 'win32' ? normal.toLowerCase() : normal;
  };
  const keys = roots.map(key);
  const counts = roots.map(() => 0);
  for (const repo of paths) {
    const folder = key(repo);
    let best = -1;
    keys.forEach((root, i) => {
      if (folder.startsWith(root + api.sep) && (best < 0 || root.length > keys[best].length)) best = i;
    });
    if (best >= 0) counts[best]++;
  }
  return counts;
}

module.exports = {
  SCAN_DEPTH,
  REPOS_SCRIPT,
  SETTINGS_SCRIPT,
  ghqRootsAt,
  parseSettingsOutput,
  readGhqSettings,
  readWslGhqSettings,
  reposUnder,
  resolveGhqRoots,
  scanRoots,
  wslRoots,
};
