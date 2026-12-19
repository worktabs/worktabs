// A repository's URL as "Clone repository…" takes it, and where ghq would put it. The URL is cloned
// over the protocol it names, as `ghq get <url>` does without -p. Runs no Electron code, so the
// tests can load it.
const { t } = require('../i18n');
const { hostOf, isGithubHost, remoteOf, remoteParts } = require('./github-remote');

// git's scp-like form for SSH: [user@]host:path. The host has two characters or more, so that a
// drive letter (C:repo) is not taken for one, and no "//" follows the colon (a URL's scheme).
// The user does not start with "-", so that `ghq get <url>` cannot take the URL for an option.
const SCP_URL = /^(?:([^@\s/:-][^@\s/:]*)@)?([^@\s/:\\]{2,}):(?!\/\/)(.+)$/;
// A host name or an IPv4 address, as a folder name under the root.
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
// Names that cannot be folders on Windows, or that would leave the root: a "/" can come in
// encoded (%2F), as a folder of a URL is decoded, and Windows drops the dots and spaces a name
// ends with (".. " would be "..").
const BAD_NAME = /[<>:"|?*\\/\x00-\x1f]|[. ]$|^ /;

/**
 * @typedef {{ url: string, matchUrl: string, host: string, path: string[], owner: string, name: string,
 *   key: string, ssh: boolean, provider: string, github: string | null }} CloneUrl
 */

// What `text` (a URL typed or pasted) clones:
//   url: what git or ghq is given
//   matchUrl: the same as a URL, for `git config --get-urlmatch` (ssh:// for git@host:path)
//   host: the folder under the root (lowercase, without a port, as ghq names it)
//   path: the folders under it (owner/name, or group/subgroup/name on GitLab); owner: all of
//     them but the last; name: the last
//   key: host/path lowercase, as the listed remotes are told by (remoteKey in github-remote.js)
//   ssh: whether it goes over SSH
//   provider: 'github', 'gitlab', 'bitbucket' or 'other' (remoteOf in github-remote.js)
//   github: its web address when it is on GitHub, else null
// or { error }. Takes https://, ssh:// and git@host:owner/name, on any host; not owner/name
// alone. A page of a repository on GitHub (/tree/main, /pull/1) clones the repository, as does
// one on GitLab (/-/tree/main): ghq would clone the repository but name the folder after the
// page. `githubHosts`: the hosts that GitHub is on besides github.com, github.* and *.ghe.com.
/**
 * @param {string} text
 * @param {{ githubHosts?: string[] }} [options]
 * @returns {CloneUrl | { error: string }}
 */
function parseCloneUrl(text, { githubHosts = [] } = {}) {
  const typed = String(text || '').trim();
  if (!typed) return { error: t('Enter the URL of the repository') };
  const invalid = { error: t('Enter a URL that starts with https:// or ssh://, or is git@host:owner/repo') };
  if (/\s/.test(typed)) return invalid;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(typed);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (protocol !== 'https' && protocol !== 'ssh') return invalid;
    let parsed;
    try {
      parsed = new URL(typed);
    } catch {
      return invalid;
    }
    // A token in the URL would be kept in the clone's .git/config and in the logs.
    if (parsed.password) return { error: t('Leave the password or token out of the URL') };
    const path = repoPath(parsed.pathname.split('/'), parsed.hostname, githubHosts);
    if (!path || !HOST.test(parsed.hostname)) return invalid;
    const user = parsed.username ? `${parsed.username}@` : '';
    const url = `${protocol}://${user}${parsed.host}/${path.names.map(encodeURIComponent).join('/')}${gitSuffix(parsed.pathname, path)}`;
    return made(url, url, parsed.hostname, path.names, protocol === 'ssh', githubHosts);
  }
  const scp = SCP_URL.exec(typed);
  if (!scp || !HOST.test(scp[2])) return invalid;
  const path = repoPath(scp[3].split('/'), scp[2], githubHosts);
  if (!path) return invalid;
  const user = scp[1] ? `${scp[1]}@` : '';
  // host:/path is from the root of the host, host:path from the user's home there: git is given
  // the same. The folders under the root are the path's either way, as ghq names them.
  const names = (scp[3].startsWith('/') ? '/' : '') + path.names.join('/');
  const git = gitSuffix(scp[3], path);
  return made(`${user}${scp[2]}:${names}${git}`, `ssh://${user}${scp[2]}/${path.names.map(encodeURIComponent).join('/')}${git}`, scp[2], path.names, true, githubHosts);
}

// The repository's folders in a URL's path (`names`, split at "/"), without .git: { names,
// trimmed: whether a page's part after the repository was left out }, or null when there are
// not two at least or one cannot be a folder.
function repoPath(names, host, githubHosts) {
  let list;
  try {
    list = names.filter(Boolean).map((name) => decodeURIComponent(name));
  } catch {
    return null;
  }
  let trimmed = false;
  // GitHub has no subgroups: what follows owner/name is a page of the repository.
  if (isGithubHost(hostOf({ ssh: false, host: host.toLowerCase() }), githubHosts) && list.length > 2) {
    list = list.slice(0, 2);
    trimmed = true;
  }
  // GitLab puts its pages after "/-/".
  const dash = list.indexOf('-');
  if (dash >= 0) {
    list = list.slice(0, dash);
    trimmed = true;
  }
  if (list.length) list[list.length - 1] = list[list.length - 1].replace(/\.git$/i, '');
  if (list.length < 2 || list.some((name) => !name || BAD_NAME.test(name))) return null;
  return { names: list, trimmed };
}

// ".git" when the typed path ended with it at the repository: git is given what was typed.
function gitSuffix(typed, path) {
  return !path.trimmed && /\.git\/*$/i.test(typed) ? '.git' : '';
}

function made(url, matchUrl, host, names, ssh, githubHosts) {
  const folderHost = host.toLowerCase();
  const remote = remoteOf(remoteParts(matchUrl), { hosts: githubHosts });
  return {
    url,
    matchUrl,
    host: folderHost,
    path: names,
    owner: names.slice(0, -1).join('/'),
    name: names[names.length - 1],
    key: cloneUrlKey({ ssh, host: folderHost, path: names }),
    ssh,
    provider: remote.provider,
    github: remote.github ? remote.github.url : null,
  };
}

// The key of a parsed URL (CloneUrl's key), with its SSH host taken for the host it stands for
// (`hostname`, from ~/.ssh/config: a Host github-work with HostName github.com), as the listed
// remotes are read (readRemote in github-client.js).
/** @param {{ ssh: boolean, host: string, path: string[] }} parsed @param {string | null} [hostname] */
function cloneUrlKey(parsed, hostname = null) {
  return `${hostOf({ ssh: parsed.ssh, host: parsed.host }, hostname)}/${parsed.path.join('/')}`.toLowerCase();
}

module.exports = { cloneUrlKey, parseCloneUrl };
