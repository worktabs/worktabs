// Which WSL distributions the repository list reads (#366). A distribution is read only when
// repoSources names it ("wsl:<name>"); one found installed that is neither named there nor in
// ignoredRepoSources is asked about in the side bar. Runs no Electron code, so the tests can load
// it.

const wslName = (source) => /^wsl:(.+)$/i.exec(source)?.[1] ?? null;
const isAllWsl = (source) => typeof source === 'string' && source.toLowerCase() === 'wsl';
const lower = (list) => new Set(list.filter((source) => typeof source === 'string').map((source) => source.toLowerCase()));

/**
 * repoSources with "wsl" (every distribution, as versions before read it) replaced by a
 * "wsl:<name>" for each distribution that the last list (`cached`, repos.json) had repositories
 * from, so that the same repositories show. null when there is no "wsl" to replace. A missing or
 * unreadable repos.json gives no distributions: each is then asked about as a new one. The order
 * of the other sources is kept, and a distribution already named is not named twice.
 * Remove after 2027-01-20 (about v0.30): settings from v0.24 and earlier, with the "wsl" in the
 * default repoSources (config.js). See #485.
 * @param {string[]} sources
 * @param {{ sources: string[] }[] | null} cached
 * @returns {string[] | null}
 */
function migrateWslSource(sources, cached) {
  if (!sources.some(isAllWsl)) return null;
  const kept = sources.filter((source) => !isAllWsl(source));
  const named = lower(kept);
  for (const repo of cached || []) {
    for (const source of repo.sources) {
      const name = wslName(source);
      if (name && !named.has(source.toLowerCase())) {
        named.add(source.toLowerCase());
        kept.push(`wsl:${name}`);
      }
    }
  }
  return kept;
}

/**
 * The installed distributions not chosen yet: neither read (repoSources) nor declined
 * (ignoredRepoSources), in the order wsl.exe lists them.
 * @param {string[]} installed
 * @param {string[]} sources
 * @param {string[]} ignored
 * @returns {string[]}
 */
function newDistros(installed, sources, ignored) {
  const known = lower([...sources, ...ignored]);
  return installed.filter((name) => !known.has(`wsl:${name}`.toLowerCase()));
}

/**
 * The settings after an answer about `source` ("wsl:<name>"): `scan` adds it to repoSources,
 * otherwise to ignoredRepoSources; either way it leaves the other list. Also what a clone into a
 * distribution not chosen does (with scan), so that the new repository keeps showing.
 * @param {{ repoSources?: string[], ignoredRepoSources?: string[] }} config
 * @param {string} source
 * @param {boolean} scan
 * @returns {{ repoSources: string[], ignoredRepoSources: string[] }}
 */
function chooseSource({ repoSources = [], ignoredRepoSources = [] }, source, scan) {
  const key = source.toLowerCase();
  const without = (list) => list.filter((entry) => typeof entry !== 'string' || entry.toLowerCase() !== key);
  const adding = (list) => (lower(list).has(key) ? [...list] : [...list, source]);
  return scan
    ? { repoSources: adding(repoSources), ignoredRepoSources: without(ignoredRepoSources) }
    : { repoSources: without(repoSources), ignoredRepoSources: adding(ignoredRepoSources) };
}

/**
 * Saves an answer about `source` (chooseSource) to the settings file, only those two keys, and
 * then takes it into `config`: a write that fails leaves both as they were, and throws.
 * @param {{ config: { repoSources?: string[], ignoredRepoSources?: string[] }, saveConfig: Function }} deps
 * @param {string} source
 * @param {boolean} scan
 */
function saveSourceChoice({ config, saveConfig }, source, scan) {
  const next = chooseSource(config, source, scan);
  saveConfig({ ...config, ...next }, ['repoSources', 'ignoredRepoSources']);
  Object.assign(config, next);
}

/**
 * At start on Windows, before the last list is used: migrateWslSource, saved. A write that fails
 * still applies for this run (`log` says why), and is tried again at the next start.
 * @param {{ config: { repoSources: string[] }, saveConfig: Function, cached: { sources: string[] }[] | null, platform?: string, log?: (line: string) => void }} deps
 */
function migrateRepoSources({ config, saveConfig, cached, platform = process.platform, log = () => {} }) {
  if (platform !== 'win32') return;
  const migrated = migrateWslSource(config.repoSources, cached);
  if (!migrated) return;
  try {
    saveConfig({ ...config, repoSources: migrated }, ['repoSources']);
  } catch (error) {
    log(`repoSources: ${error.message}`);
  }
  config.repoSources = migrated;
}

// ---- The Locations pane in Settings (#367) ---------------------------------------------------

const SSH_ALIAS = /^[a-z0-9][a-z0-9._-]*$/i;
const sshAlias = (source) => {
  const match = /^ssh:(.+)$/i.exec(source);
  return match && SSH_ALIAS.test(match[1]) ? match[1].toLowerCase() : null;
};
// The sources the app knows. "wsl" and "wsl:<name>" are known everywhere: on macOS they are
// simply not read (usableSources in repo-catalog.js).
const isKnownSource = (source) => typeof source === 'string' && (source === 'ghq' || /^wsl(:.+)?$/i.test(source) || sshAlias(source) !== null);

/**
 * What the Locations pane shows, from the settings and what was found on this machine:
 *   local: whether "ghq" (this machine's roots) is read, and how many listed repositories it gave
 *   wsl: null off Windows; else the distributions, those installed in wsl.exe's order and then
 *     those chosen but not installed (or all chosen ones when wsl.exe could not be read, with
 *     `installed: null`). `state`: 'chosen' (repoSources), 'ignored' (ignoredRepoSources) or
 *     'new' (not answered yet; the side bar asks about it). A declined distribution that is not
 *     installed is left out
 *   ssh: the hosts of the SSH config, then those only in repoSources (`inConfig: false`)
 *   unknown: the entries of repoSources the app does not understand, kept as they are on save
 * Counts are the listed repositories each source gave (`repos`, the side bar's list).
 * @param {{ repoSources?: unknown[], ignoredRepoSources?: string[], installed: string[] | null, sshHosts: string[], repos?: { sources: string[] }[], platform?: string }} input
 */
function sourcesView({ repoSources = [], ignoredRepoSources = [], installed, sshHosts, repos = [], platform = process.platform }) {
  const strings = /** @type {string[]} */ (repoSources.filter((source) => typeof source === 'string'));
  const chosen = lower(strings);
  const ignored = lower(ignoredRepoSources);
  const counts = new Map();
  for (const repo of repos) for (const source of new Set(repo.sources.map((name) => name.toLowerCase()))) counts.set(source, (counts.get(source) || 0) + 1);
  const count = (source) => counts.get(source.toLowerCase()) || 0;

  let wsl = null;
  if (platform === 'win32') {
    const present = installed && new Set(installed.map((name) => name.toLowerCase()));
    const state = (name) => {
      const key = `wsl:${name}`.toLowerCase();
      return chosen.has(key) ? 'chosen' : ignored.has(key) ? 'ignored' : 'new';
    };
    const distros = (installed || []).map((name) => ({ name, state: state(name), installed: /** @type {boolean | null} */ (true), count: count(`wsl:${name}`) }));
    const seen = new Set(distros.map(({ name }) => name.toLowerCase()));
    for (const source of strings) {
      const name = wslName(source);
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      distros.push({ name, state: 'chosen', installed: present ? false : null, count: count(source) });
    }
    wsl = { distros, known: Boolean(installed) };
  }

  const ssh = [];
  const hosts = new Set();
  for (const alias of sshHosts) {
    if (hosts.has(alias)) continue;
    hosts.add(alias);
    ssh.push({ alias, chosen: chosen.has(`ssh:${alias}`), inConfig: true, count: count(`ssh:${alias}`) });
  }
  for (const source of strings) {
    const alias = sshAlias(source);
    if (!alias || hosts.has(alias)) continue;
    hosts.add(alias);
    ssh.push({ alias, chosen: true, inConfig: false, count: count(source) });
  }

  return {
    local: { chosen: chosen.has('ghq'), count: count('ghq') },
    wsl,
    ssh,
    unknown: repoSources.filter((source) => !isKnownSource(source)).map((source) => (typeof source === 'string' ? source : JSON.stringify(source))),
  };
}

/**
 * The settings after Save in the Locations pane. `choices` holds only what the user changed:
 * `ghq` (this machine's roots), `wsl` and `ssh` by name, true to read. A distribution unchecked
 * goes to ignoredRepoSources, so that the side bar does not ask about it again; one left
 * untouched stays as it was (a new one is still asked about). An SSH host unchecked just leaves
 * repoSources. Only names the pane was offered (`offered`) are taken: the page cannot add a host
 * or a distribution of its own. Entries the pane does not understand keep their place.
 * @param {{ repoSources?: unknown[], ignoredRepoSources?: string[] }} config
 * @param {{ ghq?: boolean, wsl?: Record<string, boolean>, ssh?: Record<string, boolean> }} choices
 * @param {{ distros: string[], hosts: string[] }} offered
 * @returns {{ repoSources: unknown[], ignoredRepoSources: string[] }}
 */
function applySourceChoices(config, choices, offered) {
  let repoSources = [...(config.repoSources || [])];
  let ignoredRepoSources = [...(config.ignoredRepoSources || [])];
  if (typeof choices.ghq === 'boolean') {
    const has = repoSources.includes('ghq');
    if (choices.ghq && !has) repoSources.unshift('ghq');
    if (!choices.ghq) repoSources = repoSources.filter((source) => source !== 'ghq');
  }
  const distros = new Map(offered.distros.map((name) => [name.toLowerCase(), name]));
  for (const [name, scan] of Object.entries(choices.wsl || {})) {
    const known = distros.get(name.toLowerCase());
    if (!known || typeof scan !== 'boolean') continue;
    // Spelled as the settings already spell it, else as wsl.exe does.
    const spelled = repoSources.find((source) => typeof source === 'string' && source.toLowerCase() === `wsl:${known}`.toLowerCase());
    const next = chooseSource({ repoSources: /** @type {string[]} */ (repoSources), ignoredRepoSources }, typeof spelled === 'string' ? spelled : `wsl:${known}`, scan);
    ({ repoSources, ignoredRepoSources } = next);
  }
  const hosts = new Set(offered.hosts.map((alias) => alias.toLowerCase()));
  for (const [alias, read] of Object.entries(choices.ssh || {})) {
    const key = alias.toLowerCase();
    if (!hosts.has(key) || typeof read !== 'boolean') continue;
    const has = repoSources.some((source) => typeof source === 'string' && sshAlias(source) === key);
    if (read && !has) repoSources.push(`ssh:${key}`);
    if (!read) repoSources = repoSources.filter((source) => typeof source !== 'string' || sshAlias(source) !== key);
  }
  return { repoSources, ignoredRepoSources };
}

/**
 * The choices a Save sent from the page, as applySourceChoices takes them: true or false by name,
 * anything else left out. null when there are none.
 * @param {unknown} input
 * @returns {{ ghq?: boolean, wsl: Record<string, boolean>, ssh: Record<string, boolean> } | null}
 */
function checkedSourceChoices(input) {
  if (!input || typeof input !== 'object') return null;
  const { ghq, wsl, ssh } = /** @type {{ ghq?: unknown, wsl?: unknown, ssh?: unknown }} */ (input);
  const flags = (value) => Object.fromEntries(Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
    .filter(([name, on]) => typeof on === 'boolean' && name.length > 0 && name.length <= 255)
    .slice(0, 256));
  return { ...(typeof ghq === 'boolean' ? { ghq } : {}), wsl: flags(wsl), ssh: flags(ssh) };
}

// ---- The lists below the sources on the Locations pane (#484) ----------------------------------

// A host name as githubHosts takes it from the page: letters, digits and hyphens in labels
// separated by dots, lowercase. The page checks the same (githubHostEntry in
// src/dialog/sources-choice.js, which the page loads as a plain script).
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

// How setGithubHosts (github-client.js) reads an entry, to tell two spellings of one host apart.
const hostKey = (entry) => entry.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/**
 * What a Save sent for those lists, as applyLocationChanges takes it, or null when it sent
 * nothing. `removeRepos`: entries of `repos` to take out; `showOwners`: entries of
 * hiddenGithubOwners to take out; `unclonedRepos`; `githubHosts`: the whole list. Anything else
 * is left out.
 * @param {unknown} input
 * @returns {{ removeRepos?: string[], showOwners?: string[], unclonedRepos?: boolean, githubHosts?: string[] } | null}
 */
function checkedLocationChanges(input) {
  if (!input || typeof input !== 'object') return null;
  const { removeRepos, showOwners, unclonedRepos, githubHosts } = /** @type {Record<string, unknown>} */ (input);
  const strings = (value, length) => (Array.isArray(value)
    ? value.filter((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= length).slice(0, 1024)
    : null);
  const repos = strings(removeRepos, 4096);
  const owners = strings(showOwners, 512);
  const hosts = strings(githubHosts, 512);
  const changes = {
    ...(repos?.length ? { removeRepos: repos } : {}),
    ...(owners?.length ? { showOwners: owners } : {}),
    ...(typeof unclonedRepos === 'boolean' ? { unclonedRepos } : {}),
    ...(hosts ? { githubHosts: hosts } : {}),
  };
  return Object.keys(changes).length ? changes : null;
}

/**
 * The settings after Save with those changes, only the keys that change. A repository or owner
 * leaves its list by the entry the page was shown (owners case-insensitively); one added since
 * stays. A host already in githubHosts is kept as it is spelled there; a new one must be a host
 * name (HOST_NAME) and is kept lowercase. Two spellings of one host keep the first. Throws on a
 * host that is not a host name, so that Save says so rather than dropping it.
 * @param {{ repos?: unknown[], hiddenGithubOwners?: string[], unclonedRepos?: boolean, githubHosts?: unknown[] }} config
 * @param {NonNullable<ReturnType<typeof checkedLocationChanges>>} changes
 * @param {(host: string) => Error} [invalid]
 * @returns {{ repos?: unknown[], hiddenGithubOwners?: string[], unclonedRepos?: boolean, githubHosts?: string[] }}
 */
function applyLocationChanges(config, changes, invalid = (host) => new Error(`Not a host name: ${host}`)) {
  const next = {};
  const repos = config.repos || [];
  if (changes.removeRepos) {
    const remove = new Set(changes.removeRepos);
    const kept = repos.filter((repo) => typeof repo !== 'string' || !remove.has(repo));
    if (kept.length !== repos.length) next.repos = kept;
  }
  const owners = config.hiddenGithubOwners || [];
  if (changes.showOwners) {
    const show = new Set(changes.showOwners.map((owner) => owner.trim().toLowerCase()));
    const kept = owners.filter((owner) => !show.has(owner.trim().toLowerCase()));
    if (kept.length !== owners.length) next.hiddenGithubOwners = kept;
  }
  if (typeof changes.unclonedRepos === 'boolean' && changes.unclonedRepos !== (config.unclonedRepos !== false)) {
    next.unclonedRepos = changes.unclonedRepos;
  }
  if (changes.githubHosts) {
    const current = (config.githubHosts || []).filter((host) => typeof host === 'string');
    const seen = new Set();
    const hosts = [];
    for (const entry of changes.githubHosts) {
      const host = current.includes(entry) ? entry : entry.trim().toLowerCase();
      if (!current.includes(entry) && !HOST_NAME.test(host)) throw invalid(entry.trim());
      if (seen.has(hostKey(host))) continue;
      seen.add(hostKey(host));
      hosts.push(host);
    }
    const before = config.githubHosts || [];
    if (hosts.length !== before.length || hosts.some((host, i) => host !== before[i])) next.githubHosts = hosts;
  }
  return next;
}

module.exports = { applyLocationChanges, applySourceChoices, checkedLocationChanges, checkedSourceChoices, chooseSource, migrateRepoSources, migrateWslSource, newDistros, saveSourceChoice, sourcesView };
