// @ts-check
'use strict';

// Which folder and repository each excluded path means. The paths come from the repository list,
// from Settings or from a hand-edited file, while a tab has its repository as Git spells it. The
// two differ for the same repository when a path goes through a link, spells its letters another
// way or keeps its Git folder elsewhere (a submodule, --separate-git-dir). So each excluded path
// is looked up on disk and in Git, and compared by every name found.
// Testable without Electron.

const fs = require('node:fs');
const path = require('node:path');
const { projectKey } = require('../agents/account-profiles');
const { runGit } = require('../commands');
const { repositoryAt } = require('../repos/worktrees');
const { mapLimit, within } = require('../util');
const { normalizeFolder, parseLinuxPath, parseWslPath, windowsPath, wslDistro } = require('../wsl/wsl');

/** @typedef {{ folder: string, root?: string | null, repo?: string | null, outsideGit?: boolean, server?: string }} Tab */
/**
 * `keys` has every name found for the path. `known` says a lookup finished, and `repo` that Git
 * found a repository in the folder of that name. `since` is when the path first came up, and
 * `begun` when its last lookup started.
 * @typedef {{ keys: Set<string>, place: string, known: boolean, repo: string | null, since: number, begun: number, at: number, pending: Promise<void> | null }} Entry
 */

// A link on this machine can be pointed elsewhere while Worktabs runs.
const REFRESH = 60 * 1000;
const RETRY = 10 * 1000;
// How long assignments and reports in progress go on in a tab the client saw while a new exclusion
// is looked up. To end them at once would end them for good, for an exclusion that most likely
// means another folder. What a client asks for has no such time.
const UNDECIDED = 30 * 1000;
// How long a request waits for a lookup, so that a path that does not answer delays few of them.
const WAIT = 1000;

/**
 * A folder in one spelling. Windows ignores dots and spaces at the end of a path, and one dot at
 * the end of a name within it, while Node and Git look for a folder of that name.
 * @param {string} folder @param {NodeJS.Platform} platform
 */
function spelled(folder, platform) {
  const normal = normalizeFolder(folder);
  if (platform !== 'win32' || parseLinuxPath(normal) || /^\\\\[?.]\\/.test(normal)) return normal;
  return path.resolve(normal.replace(/(?<=[^\\.])\.(?=\\)/g, '').replace(/(?<=[^\\])[. ]+$/, ''));
}

/**
 * One spelling of a folder for comparisons. Linux paths keep their letters: two folders there
 * can differ in case alone.
 * @param {string} folder @param {NodeJS.Platform} [platform]
 */
function folderKey(folder, platform = process.platform) {
  const normal = spelled(folder, platform);
  const key = projectKey(normal);
  // macOS compares names without case, and spells accents in two ways.
  return platform === 'darwin' && !parseLinuxPath(normal) ? key.toLowerCase().normalize() : key;
}

/** The distribution of a folder in WSL, or '' for one on this machine. @param {string} folder */
const placeOf = (folder) => parseWslPath(normalizeFolder(folder))?.distro.toLowerCase() ?? '';

/**
 * The distributions Git answered in for an open tab, and whether a server runs there. A first
 * lookup most likely starts none of them. Later ones need the server.
 * @param {Iterable<Tab>} tabs @returns {Map<string, boolean>}
 */
function awakeIn(tabs) {
  const awake = new Map();
  for (const tab of tabs) {
    if (!tab.repo && !tab.outsideGit) continue;
    const place = placeOf(tab.folder);
    awake.set(place, awake.get(place) || tab.server === 'running');
  }
  return awake;
}

/** The folder without its links, or null when nothing is there. @param {string} folder @returns {Promise<string | null>} */
async function realFolder(folder) {
  const wsl = parseWslPath(folder);
  if (wsl) {
    const real = await wslDistro(wsl.distro).exec('sh', ['-c', 'if cd -- "$1" 2>/dev/null; then pwd -P; fi', 'sh', wsl.path]);
    return real ? windowsPath(wsl.distro, real.replace(/\n$/, '')) : null;
  }
  try {
    return await fs.promises.realpath(folder);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(/** @type {NodeJS.ErrnoException} */ (error).code || '')) return null;
    throw error;
  }
}

/**
 * The repository of the main worktree at `folder`, as repositoryOf gives it for a tab, or null
 * for any other folder: excluding a linked worktree or a subfolder leaves the rest visible.
 * @param {string} folder @returns {Promise<string | null>}
 */
async function mainRepository(folder) {
  let out;
  try {
    out = await runGit(folder, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-prefix']);
  } catch (error) {
    // 128 is Git's own answer: no repository there, or one it does not open for a tab either. The
    // same code stands for a broken configuration, so the folder is asked about again.
    if (/** @type {{ code?: unknown }} */ (error).code === 128) return null;
    throw error;
  }
  const [gitDir, common, prefix] = out.split(/\r?\n/);
  return common && gitDir === common && !prefix ? repositoryAt(folder, common) : null;
}

/**
 * @param {{ real?: (folder: string) => Promise<string | null>, repository?: (folder: string) => Promise<string | null>, now?: () => number }} [options]
 */
function createExcludedFolders({ real = realFolder, repository = mainRepository, now = Date.now } = {}) {
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  /** @type {Map<string | null, Set<string>>} the tabs each client was last decided to see */
  const views = new Map();

  /** @param {string} folder @param {Entry} entry */
  async function lookUp(folder, entry) {
    try {
      const normal = spelled(folder, process.platform);
      const found = await real(normal);
      // Names found before stay: a link that is gone still says what the user excluded.
      if (found) entry.keys.add(folderKey(found));
      const repo = found && entry.repo !== found ? await repository(normal) : null;
      if (repo) {
        entry.keys.add(folderKey(repo));
        entry.repo = found;
      }
      entry.known = true;
    } catch { /* Tried again later. */ }
    entry.at = now();
    entry.pending = null;
  }

  /**
   * What is known of the paths now. Starts the lookups that are due, but none that would start a
   * distribution.
   * @param {string[]} folders @param {Map<string, boolean>} awake
   */
  function look(folders, awake) {
    /** @type {(() => Promise<void>)[]} */
    const due = [];
    const found = folders.map((folder) => {
      /** @type {Entry} */
      const entry = entries.get(folder) ??
        { keys: new Set([folderKey(folder)]), place: placeOf(folder), known: false, repo: null, since: now(), begun: -Infinity, at: -Infinity, pending: null };
      entries.set(folder, entry);
      const { place } = entry;
      // In WSL, a path whose repository was found is not looked up again, and any other only while
      // the distribution runs anyway.
      const allowed = !place || (entry.known ? !entry.repo && awake.get(place) : awake.has(place));
      if (allowed && !entry.pending && now() - entry.at >= (entry.known ? REFRESH : RETRY)) {
        entry.begun = now();
        entry.pending = new Promise((resolve) => { due.push(() => lookUp(folder, entry).then(resolve)); });
      }
      return entry;
    });
    mapLimit(due, 4, (run) => run());
    return found;
  }

  /**
   * Whether `exclude` keeps a tab out. A tab is shown unless its folder or its repository is
   * excluded. While there are exclusions, a tab whose repository is unknown stays out: one not
   * looked up yet, or one with no repository unless Git said it is in none (a failed lookup could
   * hide a worktree of an excluded repository). Every tab on this machine, or in the distribution,
   * of an excluded path that is not known yet is undecided: it stays out. With `inProgress`, for
   * the work that a client has there already, it does not if the client saw it (UNDECIDED).
   * @param {string | null} client null for an answer that is not about what a client saw
   * @param {string[]} exclude @param {Iterable<Tab>} tabs the open ones @param {boolean} [inProgress]
   * @returns {(tab: Tab) => boolean}
   */
  function excludes(client, exclude, tabs, inProgress = false) {
    const view = views.get(client) ?? new Set();
    views.set(client, view);
    const awake = awakeIn(tabs);
    const paths = look(exclude, awake);
    const keys = new Set(paths.flatMap((entry) => [...entry.keys]));
    const unknown = paths.filter((entry) => !entry.known);
    return (tab) => {
      const seen = `${tab.folder}\0${tab.repo ?? ''}`;
      const decided = (/** @type {boolean} */ out) => {
        if (out) view.delete(seen);
        else view.add(seen);
        return out;
      };
      if (!exclude.length) return decided(false);
      if (!tab.repo && tab.outsideGit !== true) return true;
      // Git gives a repository and its top folder without links. Outside Git, the folder itself is
      // looked up as an excluded path is.
      const own = tab.repo ? [] : look([tab.folder], awake);
      const names = tab.repo ? [tab.folder, tab.root, tab.repo].map((name) => name && folderKey(name)) : [...own[0].keys];
      if (names.some((name) => name && keys.has(name))) return decided(true);
      const place = placeOf(tab.folder);
      const undecided = [...unknown.filter((entry) => entry.place === place), ...own.filter((entry) => !entry.known)];
      if (!undecided.length) return decided(false);
      return !inProgress || !view.has(seen) || undecided.some((entry) => now() - entry.since >= UNDECIDED);
    };
  }

  /**
   * Waits for the lookups that `excludes` needs, but for none longer than `ms` after its start.
   * @param {string[]} exclude @param {Iterable<Tab>} tabs the open ones @param {number} [ms]
   */
  async function settle(exclude, tabs, ms = WAIT) {
    if (!exclude.length) return;
    const open = [...tabs];
    const plain = open.filter((tab) => !tab.repo && tab.outsideGit).map((tab) => tab.folder);
    const recent = look([...exclude, ...plain], awakeIn(open)).filter((entry) => now() - entry.begun < ms);
    await within(Promise.all(recent.map((entry) => entry.pending)), ms);
  }

  /**
   * Whether each excluded path in the place of a folder is known to be a whole repository. Any
   * other can be a worktree of one, or a folder that is gone.
   * @param {string[]} exclude @returns {(folder: string) => boolean}
   */
  function repositoriesOnly(exclude) {
    const others = new Set(exclude.filter((excluded) => !entries.get(excluded)?.repo).map(placeOf));
    return (folder) => !others.size || !others.has(placeOf(folder));
  }

  /** Every name known for an excluded path. @param {string} folder */
  const keysOf = (folder) => entries.get(folder)?.keys ?? new Set([folderKey(folder)]);

  return { excludes, keysOf, repositoriesOnly, settle };
}

module.exports = { createExcludedFolders, excludedFolders: createExcludedFolders(), folderKey, realFolder };
