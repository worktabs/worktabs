// The repositories of the accounts gh is signed in to that are not cloned (readOwnedRepos in
// github.js), for the side bar's section of them, and cloning one: with ghq where ghq is, else
// with git into ghq's layout under the root ghq would use (ghq-roots.js), which the first clone
// at a place asks for (src/dialog/clone.js). Runs no Electron code, so the tests can load it.
const fs = require('fs');
const path = require('path');
const { t } = require('../i18n');
const { capped } = require('../window/message-box');
const { localPath, runAt } = require('../commands');
const { parseLinuxPath, parseWslPath, windowsPath } = require('../wsl/wsl');

// A clone of a large repository takes a while.
const CLONE_TIMEOUT = 10 * 60 * 1000;
// Without a terminal to ask in, git would wait on a prompt for a user name until the time runs
// out. Git Credential Manager still asks in its own window.
const CLONE_ENV = { GIT_TERMINAL_PROMPT: '0' };
// A folder named as a host is (github.com, ghe.example.com), as ghq names the first folder under
// its root.
const HOST_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

// ---- Which are cloned ----------------------------------------------------------------------

// What a repository on GitHub is told by: host/owner/name of its address, lowercase (GitHub's
// names do not tell case apart); null for an address of another form. The host without a port,
// as ghq names its folder.
function repoKey(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const [owner, name, ...more] = parsed.pathname.split('/').filter(Boolean);
  return owner && name && !more.length ? `${parsed.hostname}/${owner}/${name.replace(/\.git$/i, '')}`.toLowerCase() : null;
}

// The same for a folder, were it where ghq puts the repository (<root>/<host>/<owner>/<name>):
// its last three names; null for a folder less deep.
function folderKey(folder) {
  const names = String(folder).split(/[\\/]/).filter(Boolean);
  return names.length >= 3 ? names.slice(-3).join('/').toLowerCase() : null;
}

// The keys of the repositories cloned (repoKey, folderKey): those of the listed repositories'
// remotes (`urls`, with the address GitHub has a renamed or moved one at now), and of their
// folders, for one whose remote is not read yet or could not be (a distribution that does not
// answer, a repository cloned outside the app a moment ago). Windows' and WSL's alike.
function clonedKeys({ urls = [], folders = [] } = {}) {
  const keys = new Set();
  for (const url of urls) keys.add(repoKey(url));
  for (const folder of folders) keys.add(folderKey(folder));
  keys.delete(null);
  return keys;
}

// The repositories of the accounts as the last read of each host left them: `found` (host ->
// readOwnedRepos's list, or null when gh failed for it) for the hosts gh is signed in to
// (`hosts`); a host that failed keeps what `previous` had of it, as GitHub may only be out of
// reach for a moment. A host gh is no longer signed in to has none.
function mergeOwned(previous, hosts, found) {
  return hosts.flatMap((host) => found.get(host) || previous.filter((repo) => repo.host === host));
}

// How hiddenGithubOwners names an owner: <owner> on github.com, <host>/<owner> elsewhere.
function hiddenOwnerName(host, owner) {
  return host === 'github.com' ? owner : `${host}/${owner}`;
}

// Whether `hidden` (hiddenGithubOwners in config.json) names the owner: as <owner> on any host,
// or as <host>/<owner>; case does not matter.
function isHiddenOwner(hidden, host, owner) {
  const names = new Set((Array.isArray(hidden) ? hidden : []).filter((name) => typeof name === 'string').map((name) => name.trim().toLowerCase()));
  return names.has(owner.toLowerCase()) || names.has(`${host}/${owner}`.toLowerCase());
}

const byName = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' });

// The repositories of `owned` that are not `cloned` (clonedKeys), by owner, for the side bar:
// [{ key: host/owner (lowercase), host, owner, type: 'user' | 'org', hidden: the name
// hiddenGithubOwners takes for it, repos: [{ key, url, name, fork, visibility, description,
// pushedAt }] }]. The account's own first (github.com before the others), then the
// organizations by name; in each, the repositories pushed to most recently first. The owners
// that `hidden` names are left out.
function unclonedGroups(owned, cloned, hidden = []) {
  const groups = new Map();
  for (const repo of owned) {
    const key = repoKey(repo.url);
    if (!key || cloned.has(key) || isHiddenOwner(hidden, repo.host, repo.owner)) continue;
    const id = `${repo.host}/${repo.owner}`.toLowerCase();
    if (!groups.has(id)) {
      groups.set(id, { key: id, host: repo.host, owner: repo.owner, type: repo.type, hidden: hiddenOwnerName(repo.host, repo.owner), repos: [] });
    }
    const { url, name, fork, visibility, description, pushedAt } = repo;
    groups.get(id).repos.push({ key, url, name, fork, visibility, description, pushedAt });
  }
  const list = [...groups.values()];
  for (const group of list) group.repos.sort((a, b) => (b.pushedAt || 0) - (a.pushedAt || 0) || byName(a.name, b.name));
  const rank = (group) => (group.type === 'user' ? 0 : 1);
  const home = (group) => (group.host === 'github.com' ? 0 : 1);
  return list.sort(
    (a, b) => rank(a) - rank(b) || (a.type === 'user' ? home(a) - home(b) || byName(a.host, b.host) : byName(a.owner, b.owner) || home(a) - home(b) || byName(a.host, b.host)),
  );
}

// ---- Where to ------------------------------------------------------------------------------

// The path functions for a path as the app keeps it: Windows' for a drive or a UNC path (a folder
// in WSL), else POSIX (macOS).
function pathApi(p) {
  return /^[a-z]:[\\/]|^[\\/]{2}[^\\/]/i.test(p) || String(p).includes('\\') ? path.win32 : path.posix;
}

// Where a folder is: the lowercase name of its WSL distribution, or '' here.
function placeOf(folder) {
  const wsl = parseLinuxPath(folder);
  return wsl ? wsl.distro.toLowerCase() : '';
}

// The folder runAt runs a command at for the place of `distro`: its root in WSL, or null here.
function placeFolder(distro) {
  return distro ? windowsPath(distro, '/') : null;
}

// Where the listed repositories at one place are (`repos`: [{ path, url: their remote's address
// on GitHub, or null }]), as the dialog's choices of where to clone: [{ root, ghq, count }], the
// places with the most first. A repository where ghq would put it (<root>/<host>/<owner>/<name>:
// the folders are its remote's, or look so when its remote is not on GitHub or not read) gives
// its ghq root, a new one going in the same order; any other gives its parent folder, a new one
// going there by its name.
function cloneRoots(repos) {
  const roots = new Map();
  for (const { path: folder, url } of repos) {
    const api = pathApi(folder);
    const names = folder.split(/[\\/]/).filter(Boolean);
    const ghq = names.length >= 4 && (url ? repoKey(url) === folderKey(folder) : HOST_NAME.test(names[names.length - 3]));
    const root = ghq ? api.dirname(api.dirname(api.dirname(folder))) : api.dirname(folder);
    const id = `${ghq}\n${root.toLowerCase()}`;
    const entry = roots.get(id) || { root, ghq, count: 0 };
    entry.count += 1;
    roots.set(id, entry);
  }
  return [...roots.values()].sort((a, b) => b.count - a.count || byName(a.root, b.root));
}

// The folder `repo` (an entry of readOwnedRepos, or a repository from a URL, urlRepo in
// clone-coordinator.js, with its host and every folder of its path) is cloned into under `root`:
// as ghq would put it (<root>/<host>/<owner>/<name>, <root>/<host>/<group>/<subgroup>/<name>), or
// by its name. Each name is one folder: one that would make another (a "/" or "..", say, from a
// URL a page gave) throws, as git would write the clone outside the root. Windows drops the dots
// and spaces a name ends with, so ".. " is ".." there.
function cloneDestination(root, ghq, repo) {
  const api = pathApi(root);
  const names = !ghq ? [repo.name] : repo.path ? [repo.host, ...repo.path] : [new URL(repo.url).hostname, repo.owner, repo.name];
  const dest = api.join(root, ...names);
  const inside = api.relative(root, dest);
  if (names.some((name) => !name || /[/\\]/.test(name) || /^[. ]*$/.test(name))
    || !inside || inside.startsWith('..') || api.isAbsolute(inside)) {
    throw new Error(`Not a folder name: ${names.join('/')}`);
  }
  return dest;
}

// How the messages name `repo`: owner/name, or every folder of a URL's path (group/sub/name).
function repoSlug(repo) {
  return repo.path ? repo.path.join('/') : `${repo.owner}/${repo.name}`;
}

// What the clones of `repo` are told by while being cloned (main.js's `cloning`): repoKey of its
// address, or a URL's key (cloneUrlKey in clone-url.js), which is the same for one on GitHub.
function cloneKey(repo) {
  return repo.key || repoKey(repo.url);
}

const rootKey = (p) => p.toLowerCase().replace(/[\\/]+$/, '');

// The roots the dialog offers for the first clone without ghq at a place: the ghq roots that the
// listed repositories there are in (`roots`, from cloneRoots), the most first, then `home` (that
// place's ~/ghq, ghq's default) unless it is one of them. None when there is no such root: the
// field starts with ~/ghq then, and a list of that one alone would say nothing. [{ root, count }]
function rootChoices(roots, home) {
  const choices = roots.filter((choice) => choice.ghq).map(({ root, count }) => ({ root, count }));
  if (choices.length && !choices.some((choice) => rootKey(choice.root) === rootKey(home))) choices.push({ root: home, count: 0 });
  return choices;
}

// The root the dialog starts with: the folder cloned into last before roots were asked for
// (`remembered`, cloneRoot in config.json, when it is at the same place), when it is a root in
// ghq's layout (a listed repository there is in that layout, or it has a folder named as a host);
// else `home`, that place's ~/ghq.
function firstRoot(remembered, roots, home, readdir = fs.readdirSync) {
  if (!remembered) return home;
  if (roots.some((choice) => choice.ghq && rootKey(choice.root) === rootKey(remembered))) return remembered;
  try {
    if (readdir(remembered, { withFileTypes: true }).some((entry) => entry.isDirectory() && HOST_NAME.test(entry.name))) return remembered;
  } catch {}
  return home;
}

// Whether the root written in the dialog can take `repo`: { root (trimmed), dest: where the
// repository goes under it, error: what is wrong, or null }. A destination that is a git
// repository already is fine: it joins the list as it is, as `ghq get` says "exists" and goes on.
/**
 * @param {string} text
 * @param {{ url: string, owner: string, name: string }} repo
 * @param {{ exists?: (p: string) => boolean, isFolder?: (p: string) => boolean, platform?: string }} [options]
 * @returns {{ root: string, dest: string, error: string | null }}
 */
function checkRoot(text, repo, { exists = fs.existsSync, isFolder = folderAt, platform = process.platform } = {}) {
  const root = String(text || '').trim();
  if (!root) return { root, dest: '', error: t('Enter the root folder') };
  const absolute = platform === 'win32' ? /^[a-z]:[\\/]|^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/i.test(root) : root.startsWith('/');
  if (!absolute) return { root, dest: '', error: t('Enter a full path') };
  if (exists(root) && !isFolder(root)) return { root, dest: '', error: t('This is a file, not a folder') };
  const dest = cloneDestination(root, true, repo);
  if (exists(dest) && !exists(pathApi(dest).join(dest, '.git'))) return { root, dest, error: t('{path} already exists and is not a git repository', { path: dest }) };
  return { root, dest, error: null };
}

function folderAt(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ---- Cloning -------------------------------------------------------------------------------

// A folder as git in a WSL distribution sees it: the Linux path of a \\wsl.localhost folder, or
// /mnt/<drive>/... for a Windows drive (the app keeps a distribution's /mnt/c as C:\, see
// windowsPath in wsl.js).
function linuxPathOf(folder) {
  const wsl = parseWslPath(folder);
  if (wsl) return wsl.path;
  const drive = /^([a-z]):[\\/]*(.*)$/i.exec(folder);
  return drive ? path.posix.join('/mnt', drive[1].toLowerCase(), drive[2].replace(/\\/g, '/')) : folder;
}

// The command that clones `repo`: `ghq get` (-p for SSH; ghq decides where), or `git clone` into
// `dest` (as the commands see it: its Linux path when git runs in the WSL distribution
// `distro`, or for a folder in WSL). `ssh`: over SSH, else https. A repository from a URL
// (`remote`) is cloned from that URL as it is, over the protocol it names: ghq without -p keeps
// it too.
function cloneCommand(repo, { ghq, ssh, dest = null, distro = null }) {
  const where = () => (distro || parseWslPath(dest) ? linuxPathOf(dest) : dest);
  if (repo.remote) return ghq ? { command: 'ghq', args: ['get', repo.remote] } : { command: 'git', args: ['clone', '--', repo.remote, where()] };
  const at = new URL(repo.url);
  if (ghq) return { command: 'ghq', args: ['get', ...(ssh ? ['-p'] : []), `${at.host}/${repo.owner}/${repo.name}`] };
  const remote = ssh ? `git@${at.hostname}:${repo.owner}/${repo.name}.git` : `https://${at.host}/${repo.owner}/${repo.name}.git`;
  return { command: 'git', args: ['clone', '--', remote, where()] };
}

// Whether ghq is installed where `folder` is (its root in WSL, or null here): `ghq root` works.
async function hasGhq(folder) {
  try {
    await runAt(folder, 'ghq', ['root'], 30000, { shellEnv: true });
    return true;
  } catch {
    return false;
  }
}

// The folder that ghq cloned `repo` into where `folder` is (as the app keeps it): ghq's own
// list, as ghq.<url>.root may put it under another root than `ghq root`. Rejects when ghq does
// not list it.
async function ghqFolder(folder, repo) {
  const out = await runAt(folder, 'ghq', ['list', '--full-path'], 30000, { shellEnv: true });
  // host/path, as ghq names the folders: a URL's SSH host as it was written.
  const key = repo.path ? [repo.host, ...repo.path].join('/').toLowerCase() : repoKey(repo.url);
  const depth = key.split('/').length;
  const found = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && line.split(/[\\/]/).filter(Boolean).slice(-depth).join('/').toLowerCase() === key);
  if (!found) throw new Error(t('ghq list does not have {repo}', { repo: repoSlug(repo) }));
  return localPath(folder, found);
}

// Clones `repo` where `folder` is (see hasGhq) with ghq, or into `dest` with git: git in the WSL
// distribution `distro` when given (a root there may be on a Windows drive, /mnt/c, which the app
// keeps as C:\, and the clone must still use that distribution's git and credentials), else
// where `dest` is. Resolves the folder it is in. Rejects with the output of the command that
// failed.
async function cloneRepo(repo, { folder = null, ghq, ssh, dest = null, distro = null }) {
  const { command, args } = cloneCommand(repo, { ghq, ssh, dest, distro });
  const at = ghq ? folder : placeFolder(distro || parseWslPath(dest)?.distro);
  // ghq is often on PATH only through the shell's start-up files in WSL (see wslGhqRepos).
  await runAt(at, command, args, CLONE_TIMEOUT, { shellEnv: ghq, env: CLONE_ENV });
  return ghq ? ghqFolder(folder, repo) : dest;
}

// What failing to clone `repo` says (options of showMessageBox): what ghq or git wrote, and when
// it reads as a refusal of the credentials, how to give git some. `ssh`: whether it went over SSH.
// The hints name GitHub, so a repository from a URL on another host has none.
function cloneFailure(error, repo, { ssh = false, ghq = false } = {}) {
  const command = ghq ? 'ghq' : 'git';
  // ghq indents the lines of its log.
  const output = `${error.stderr || ''}\n${error.stdout || ''}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let said = output.length ? capped(output.slice(-20)) : [String(error.message || error)];
  if (error.code === 'ENOENT') said = [t('{command} is not found.', { command })];
  else if (error.killed) said = [t('Stopped it, as it had not finished in {minutes} minutes.', { minutes: CLONE_TIMEOUT / 60000 }), ...said];
  const text = output.join('\n');
  const hints = [];
  const github = !repo.remote || Boolean(repo.github);
  if (github && !ssh && /authentication failed|could not read (username|password)|terminal prompts disabled|repository not found|invalid username or password|error: 40[13]/i.test(text)) {
    hints.push(
      t('Could not authenticate over https. Give git your GitHub credentials: use Git Credential Manager (it comes with Git for Windows), or run gh auth setup-git in a terminal (in WSL, inside WSL).'),
    );
  }
  if (github && ssh && /permission denied \(publickey|host key verification failed|could not read from remote repository/i.test(text)) {
    hints.push(
      t('Could not connect over SSH. Check that your SSH key is registered on GitHub. For a host not connected to before, run ssh -T git@{host} once in a terminal to accept its host key.', {
        host: repo.host || new URL(repo.url).hostname,
      }),
    );
  }
  return {
    type: 'error',
    message: t('Could not clone {repo}.', { repo: repoSlug(repo) }),
    detail: [...said, ...(hints.length ? ['', ...hints] : [])].join('\n'),
  };
}

module.exports = {
  CLONE_TIMEOUT,
  checkRoot,
  cloneCommand,
  cloneDestination,
  cloneKey,
  cloneFailure,
  cloneRepo,
  cloneRoots,
  clonedKeys,
  firstRoot,
  folderKey,
  hasGhq,
  hiddenOwnerName,
  isHiddenOwner,
  linuxPathOf,
  mergeOwned,
  pathApi,
  placeFolder,
  placeOf,
  repoKey,
  repoSlug,
  rootChoices,
  unclonedGroups,
};
