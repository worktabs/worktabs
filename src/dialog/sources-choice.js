// What a Save sends from the Locations pane in Settings: only the rows the user changed, so
// that a WSL distribution nobody touched stays unanswered (the side bar keeps asking about it),
// and the changes to the lists below them.
// The page loads this as a plain script; the tests require it.
/** @typedef {{ ghq: boolean, wsl: Record<string, boolean>, ssh: Record<string, boolean> }} SourceChecks */

/**
 * The checks in `current` that differ from `initial`, or null when none do.
 * @param {SourceChecks} initial
 * @param {SourceChecks} current
 * @returns {{ ghq?: boolean, wsl: Record<string, boolean>, ssh: Record<string, boolean> } | null}
 */
function changedSources(initial, current) {
  /** @param {Record<string, boolean>} before @param {Record<string, boolean>} after */
  const diff = (before, after) => Object.fromEntries(Object.entries(after).filter(([name, on]) => Boolean(before[name]) !== on));
  const wsl = diff(initial.wsl, current.wsl);
  const ssh = diff(initial.ssh, current.ssh);
  const ghq = initial.ghq !== current.ghq;
  if (!ghq && !Object.keys(wsl).length && !Object.keys(ssh).length) return null;
  return { ...(ghq ? { ghq: current.ghq } : {}), wsl, ssh };
}

/**
 * What the page read for the lists below the sources (#484): the entries of repos and
 * hiddenGithubOwners, unclonedRepos, and githubHosts.
 * @typedef {{ repos: string[], hiddenOwners: string[], uncloned: boolean, githubHosts: string[] }} LocationLists
 * The draft: the entries taken out (each can be undone until Save), the checkbox, and the hosts
 * as edited (null while untouched).
 * @typedef {{ removedRepos: Set<string>, shownOwners: Set<string>, uncloned: boolean | null, githubHosts: string[] | null }} LocationDraft
 */

/**
 * What a Save sends for those lists (checkedLocationChanges in src/repos/repo-sources.js), or null
 * when nothing changed. Repositories and owners go by the entry shown, so that one added while
 * the page was open stays; the hosts go as the whole list.
 * @param {LocationLists} initial
 * @param {LocationDraft} draft
 * @returns {{ removeRepos?: string[], showOwners?: string[], unclonedRepos?: boolean, githubHosts?: string[] } | null}
 */
function changedLocations(initial, draft) {
  const removeRepos = initial.repos.filter((repo) => draft.removedRepos.has(repo));
  const showOwners = initial.hiddenOwners.filter((owner) => draft.shownOwners.has(owner));
  const uncloned = draft.uncloned !== null && draft.uncloned !== initial.uncloned;
  const hosts = draft.githubHosts;
  const hostsChanged = hosts !== null && (hosts.length !== initial.githubHosts.length || hosts.some((host, i) => host !== initial.githubHosts[i]));
  if (!removeRepos.length && !showOwners.length && !uncloned && !hostsChanged) return null;
  return {
    ...(removeRepos.length ? { removeRepos } : {}),
    ...(showOwners.length ? { showOwners } : {}),
    ...(uncloned ? { unclonedRepos: /** @type {boolean} */ (draft.uncloned) } : {}),
    ...(hostsChanged ? { githubHosts: /** @type {string[]} */ (hosts) } : {}),
  };
}

// A host name: labels of letters, digits and hyphens separated by dots. The main process checks
// the same (HOST_NAME in src/repos/repo-sources.js).
const GITHUB_HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * A host typed under "GitHub Enterprise Server hosts", checked against the list: { host } trimmed
 * and lowercase, or { error } ('empty', 'invalid', or 'duplicate' when the list has it in any
 * case or as a web address).
 * @param {string} text
 * @param {string[]} hosts
 * @returns {{ host: string } | { error: 'empty' | 'invalid' | 'duplicate' }}
 */
function githubHostEntry(text, hosts) {
  const host = text.trim().toLowerCase();
  if (!host) return { error: 'empty' };
  if (!GITHUB_HOST_NAME.test(host)) return { error: 'invalid' };
  const key = (entry) => entry.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (hosts.some((entry) => key(entry) === host)) return { error: 'duplicate' };
  return { host };
}

if (typeof module === 'object') module.exports = { changedLocations, changedSources, githubHostEntry };
