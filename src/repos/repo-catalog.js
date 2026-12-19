// The repositories the side bar lists (ghq, ghq in WSL, and the configured ones), and the lists
// kept for the next start (repos.json). worktrees.js exports these too.
const { replaceFileSync } = require('../replace-file');
const fs = require('fs');
const path = require('path');
const { parseSshPath, sshHost } = require('../wsl/ssh');
const { run } = require('../commands');
const { REPOS_SCRIPT, readGhqSettings, resolveGhqRoots, scanRoots } = require('./ghq-roots');
const { oneLine } = require('../util');
const { listDistros, normalizeFolder, windowsPath, wslDistro } = require('../wsl/wsl');

// A linked worktree has a .git file (pointing into the main worktree's .git) where a repository
// has a .git folder.
function isLinkedWorktree(folder) {
  try {
    return fs.statSync(path.join(folder, '.git')).isFile();
  } catch {
    return false;
  }
}

// Whether `folder` is the top of a git repository or worktree (.git is a folder, or a file in a
// linked worktree). ghq also lists checkouts of other version control systems (svn, hg), which
// have no worktrees and open as plain folders. A stat instead of asking git, since ghq may list
// hundreds of repositories.
function isGitFolder(folder) {
  return Boolean(parseSshPath(folder)) || fs.existsSync(path.join(folder, '.git'));
}

// Repositories under the ghq root (`ghq list --full-path`), of any version control system:
// { ghq: whether ghq is installed, repos }. Without ghq, the roots ghq would use are scanned
// instead (scanRoots in ghq-roots.js), so that the list does not depend on ghq being installed.
// Rejects when ghq fails, or without it when git's settings cannot be read.
// Worktrees made next to a repository there are listed under that repository instead.
async function ghqRepos({ list = run, settings = readGhqSettings, scan = scanRoots, platform = process.platform } = {}) {
  let out;
  try {
    out = await list('ghq', ['list', '--full-path']);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const { roots, urlRoots } = resolveGhqRoots(await settings(), platform);
    return { ghq: false, repos: await scan([...roots, ...urlRoots]) };
  }
  const repos = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((p) => p && !isLinkedWorktree(p))
    .map((p) => ({ path: path.resolve(p) }));
  return { ghq: true, repos };
}

// Repositories of a WSL distribution or an SSH host ("ssh:<alias>"), as ghqRepos: with ghq
// there, `ghq list`; without it, the roots ghq would use there, scanned (REPOS_SCRIPT in
// ghq-roots.js), so that nothing has to be installed there. ghq is often installed where only the
// shell's start-up files put it on PATH (~/go/bin, say), and GHQ_ROOT is often set there too.
// Whether each is a git repository is seen there too: through \\wsl.localhost, each look would
// take a round trip. Rejects when wsl.exe or ssh fails or times out. `distroOf` gives the
// distribution or host to run in (wslDistro).
async function wslGhqRepos(distro, { distroOf = wslDistro } = {}) {
  const out = await distroOf(distro).exec('sh', ['-c', REPOS_SCRIPT], { timeout: 30000, shellEnv: true });
  const lines = out.split('\n');
  const repos = lines.filter((line) => /^[g-] \//.test(line)).map((line) => ({ path: windowsPath(distro, line.slice(2)), git: line[0] === 'g' }));
  return { ghq: lines.some((line) => line.trim() === 'ghq'), repos };
}

// Adds a repository to a list being made (lowercase path -> entry), or its source to its entry.
function addEntry(entries, repo, source) {
  const key = repo.path.toLowerCase();
  const entry = entries.get(key) || {
    path: repo.path,
    name: path.basename(repo.path),
    owner: path.basename(path.dirname(repo.path)),
    git: repo.git ?? isGitFolder(repo.path),
    sources: [],
  };
  if (!entry.sources.includes(source)) entry.sources.push(source);
  entries.set(key, entry);
}

// The sources to read on this machine. WSL is Windows' own, so elsewhere its sources are left
// out rather than read and failed on every refresh.
function usableSources(sources, platform = process.platform) {
  if (platform === 'win32') return [...sources];
  return sources.filter((source) => !/^wsl(:|$)/i.test(source));
}

// Every repository for the side bar, from the sources in config.repoSources and config.repos,
// without duplicates. Sources: "ghq" (ghq's roots here), "wsl:<distribution>" (those of that WSL
// distribution) and "ssh:<alias>" (those of that SSH host); "wsl" reads nothing (see
// repoSources in config.js). Each entry records where it came from, and whether it is a git
// repository (`git`; see isGitFolder).
//
// On Windows the distributions installed are read too (`wsl.exe -l -q`, which does not start
// WSL), for the side bar to ask about those not chosen yet. A distribution chosen but no longer
// installed is not read, and its repositories drop out; when wsl.exe could not be read, every
// one chosen is read.
//
// A source that could not be read (ghq or wsl.exe failed, or took too long) keeps what it listed
// in `previous`, the last list, so that its repositories do not drop out of the side bar for a
// while. Resolves { repos, problems, ghq, distros }: what went wrong, as [{ source, message }] for
// the log; the sources read whose ghq is installed ("ghq", "wsl:<distribution>"), where a
// repository can be cloned with it (an empty one lists nothing); and the distributions installed,
// or null when they are not known (wsl.exe failed, or not Windows). `list` replaces how the
// sources are read, for the tests: each reader resolves { ghq, repos } as ghqRepos does.
async function repoCatalog(config, previous = [], list = {}) {
  const { ghq = ghqRepos, wslGhq = wslGhqRepos, distros = listDistros, platform = process.platform } = list;
  const sources = usableSources(config.repoSources || [], platform);
  const problems = [];
  // Lowercase name -> name, as the settings spell it.
  const names = new Map();
  for (const source of sources) {
    const wsl = /^wsl:(.+)$/i.exec(source);
    if (wsl && !names.has(wsl[1].toLowerCase())) names.set(wsl[1].toLowerCase(), wsl[1]);
  }
  let installed = null;
  if (platform === 'win32') {
    const found = await distros();
    // Without WSL, wsl.exe fails at once: nothing is chosen there, so nothing is wrong.
    if (found.error && names.size) problems.push({ source: 'wsl', message: oneLine(found.error) });
    if (!found.error && found.names) installed = found.names;
  }
  const present = installed && new Set(installed.map((name) => name.toLowerCase()));
  const reads = [...names].filter(([key]) => !present || present.has(key)).map(([, name]) => ({ source: `wsl:${name}`, read: () => wslGhq(name) }));
  for (const source of new Set(sources)) {
    if (/^ssh:/i.test(source)) reads.push({ source, read: () => wslGhq('ssh:' + sshHost(source)) });
  }
  if (sources.includes('ghq')) reads.unshift({ source: 'ghq', read: () => ghq() });
  const listed = await Promise.all(
    reads.map(async ({ source, read }) => {
      try {
        return { source, ...(await read()) };
      } catch (error) {
        problems.push({ source, message: oneLine(error) });
        return { source, ghq: false, repos: null };
      }
    }),
  );

  const entries = new Map();
  const failed = new Set(listed.filter(({ repos }) => !repos).map(({ source }) => source.toLowerCase()));
  for (const { source, repos } of listed) for (const repo of repos || []) addEntry(entries, repo, source);
  for (const repo of previous) for (const source of repo.sources.filter((name) => failed.has(name.toLowerCase()))) addEntry(entries, repo, source);
  for (const repo of config.repos) {
    try {
      addEntry(entries, { path: normalizeFolder(repo) }, 'config');
    } catch (error) {
      problems.push({ source: 'config', message: oneLine(error) });
    }
  }
  return { repos: [...entries.values()], problems, ghq: listed.filter((read) => read.ghq).map(({ source }) => source), distros: installed };
}

// The list with `folder` in it, from `source` (a repository just added shows at once).
function addToCatalog(list, folder, source) {
  const entries = new Map(list.map((repo) => [repo.path.toLowerCase(), { ...repo, sources: [...repo.sources] }]));
  addEntry(entries, { path: normalizeFolder(folder) }, source);
  return [...entries.values()];
}

// ---- The lists kept for the next start ------------------------------------------------------

const isRepoEntry = (repo) =>
  Boolean(repo) &&
  typeof repo.path === 'string' &&
  typeof repo.name === 'string' &&
  typeof repo.owner === 'string' &&
  typeof repo.git === 'boolean' &&
  Array.isArray(repo.sources) &&
  repo.sources.every((source) => typeof source === 'string');

const isIssue = (issue) => Boolean(issue) && Number.isInteger(issue.number) && typeof issue.title === 'string';

const isWorktreeEntry = (worktree) =>
  Boolean(worktree) &&
  typeof worktree.path === 'string' &&
  (worktree.branch === null || typeof worktree.branch === 'string') &&
  (worktree.issue === undefined || isIssue(worktree.issue)) &&
  (worktree.pull === undefined || isIssue(worktree.pull));

const VISIBILITY_NAMES = ['public', 'private', 'internal'];

const isRemoteEntry = (remote) =>
  Boolean(remote) &&
  ['github', 'gitlab', 'bitbucket', 'other', 'none'].includes(remote.provider) &&
  (remote.url === null || typeof remote.url === 'string') &&
  (remote.visibility === null || VISIBILITY_NAMES.includes(remote.visibility));

// Whose a repository is on its remote's host (ownerOf in github-remote.js).
const isRemoteOwner = (owner) => Boolean(owner) && typeof owner.host === 'string' && typeof owner.owner === 'string';

const isOwnedEntry = (repo) =>
  Boolean(repo) &&
  ['host', 'owner', 'name', 'url', 'description'].every((key) => typeof repo[key] === 'string') &&
  ['user', 'org'].includes(repo.type) &&
  typeof repo.fork === 'boolean' &&
  (repo.visibility === null || VISIBILITY_NAMES.includes(repo.visibility)) &&
  (repo.pushedAt === null || Number.isFinite(repo.pushedAt));

// The lists of the last run (repos.json), which the side bar shows at start while it reads them
// again: { repos, worktrees, remotes, owned }, with the repository list as repoCatalog gives it;
// by lowercase repository path the worktrees as gitWorktrees gives them and where the
// repository's remote is ({ provider, url, owner, visibility, current }, see readVisibility in
// repository-service.js; without `owner` when a version before kept it); and the repositories of
// the accounts gh is signed in to (readOwnedRepos in github.js), of which the side bar shows those
// not cloned. null when there is none, or it cannot be read; entries of another shape are left out. What versions before kept as `github`
// is not read: those went by the remote's host alone, which takes an SSH host for itself (a Host
// github.com-work in ~/.ssh/config for a host of GitHub of its own).
function readRepoCache(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!data || !Array.isArray(data.repos)) return null;
  const worktrees = {};
  for (const [key, items] of Object.entries(data.worktrees || {})) {
    if (Array.isArray(items)) worktrees[key.toLowerCase()] = items.filter(isWorktreeEntry);
  }
  const remotes = {};
  for (const [key, entry] of Object.entries(data.remotes || {})) {
    if (!isRemoteEntry(entry)) continue;
    // Where GitHub has a repository that was renamed or moved since it was cloned; absent before.
    const current = typeof entry.current === 'string' ? entry.current : null;
    const remote = { provider: entry.provider, url: entry.url, visibility: entry.visibility, current };
    // Whose the repository is; left absent from a version before, so that it is read again.
    if (entry.owner === null || isRemoteOwner(entry.owner)) remote.owner = entry.owner && { host: entry.owner.host, owner: entry.owner.owner };
    remotes[key.toLowerCase()] = remote;
  }
  const owned = Array.isArray(data.owned) ? data.owned.filter(isOwnedEntry) : [];
  return { repos: data.repos.filter(isRepoEntry), worktrees, remotes, owned };
}

function writeRepoCache(file, { repos, worktrees, remotes = {}, owned = [] }) {
  const contents = `${JSON.stringify({ repos, worktrees, remotes, owned }, null, 2)}\n`;
  replaceFileSync(file, contents);
}

module.exports = {
  addToCatalog,
  ghqRepos,
  isGitFolder,
  isIssue,
  isLinkedWorktree,
  readRepoCache,
  repoCatalog,
  usableSources,
  writeRepoCache,
  wslGhqRepos,
};
