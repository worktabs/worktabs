// What the Dashboard's Usage column is sent: the counts of token-usage.js by day, repository,
// model and agent, the times of activity-log.js by day and repository, and the tokens of merged
// pull requests (pull-usage.js), with whether each belongs to the active tab's repository or
// worktree. The page sums them for the scope, the period and the breakdown chosen
// (harness-view/usage-model.js, time-model.js and pull-model.js).
// Testable without Electron.
const fs = require('node:fs');
const path = require('node:path');
const { normalizeFolder, parseLinuxPath } = require('../wsl/wsl');
const { dayOf } = require('./token-usage');
const { pullOf } = require('./pull-usage');

const PROVIDERS = ['claude', 'codex'];
// Twelve months, this one included, for the Monthly view.
const MONTHS = 12;

/** @typedef {{ folder: string, repo: string }} KnownFolder a repository, a worktree or a tab's folder */
/** @typedef {{ repo: string, worktree: string }} Place */

// One spelling for comparisons: the app's folder spelling, in lower case (repoIdFor does the same).
const keyOf = (folder) => normalizeFolder(folder).toLowerCase();

// Whether `child` is `parent` or inside it. Both are keys (keyOf).
function within(child, parent) {
  if (!parent || !child.startsWith(parent)) return false;
  return child.length === parent.length || /[\\/]$/.test(parent) || /[\\/]/.test(child[parent.length]);
}

// A repository's name as the lists show it: its folder's name, without a bare repository's .git.
const repoName = (repo) => path.basename(normalizeFolder(repo).replace(/[\\/]+$/, '')).replace(/\.git$/i, '');

/**
 * The folder of a removed worktree that git can no longer place: one made next to its repository
 * with the repository's name and a suffix (`<repo>-<task>`, as Worktabs and many scripts make
 * them), or Codex's own worktree, a folder named after the repository under ~/.codex/worktrees.
 * @param {string} folder @param {string[]} repos
 */
function guessRepo(folder, repos) {
  const key = keyOf(folder);
  const parent = path.dirname(key);
  const base = path.basename(key);
  let best = '';
  let length = 0;
  for (const repo of repos) {
    const name = path.basename(keyOf(repo));
    if (path.dirname(keyOf(repo)) === parent && base.length > name.length && base.startsWith(name)
      && /[-._]/.test(base[name.length]) && name.length > length) {
      best = repo;
      length = name.length;
    }
  }
  if (best) return best;
  if (/[\\/]\.codex[\\/]worktrees[\\/][^\\/]+[\\/][^\\/]+$/.test(key)) {
    const named = repos.filter((repo) => path.basename(keyOf(repo)) === base);
    if (named.length === 1) return named[0];
  }
  return '';
}

/**
 * Places each folder in a repository and a worktree, in this order: a folder Worktabs knows that
 * is the folder itself, what was found before (a worktree removed since), git for a folder on this
 * machine, the longest folder Worktabs knows that holds it, a removed worktree's name (guessRepo).
 * Otherwise the folder is unknown and its repository is ''. What the first and third find is kept
 * in `saved` for when the folder is gone.
 * @param {string[]} folders
 * @param {{ known: KnownFolder[], saved: Record<string, Place>, gitPlace?: (folder: string) => Promise<Place | null>,
 *   exists?: (folder: string) => boolean, misses?: Set<string> }} options
 * `misses`: the folders git could not place in this run, not asked again.
 * @returns {Promise<{ places: Map<string, Place>, changed: boolean }>}
 */
async function placeFolders(folders, { known, saved, gitPlace, exists = fs.existsSync, misses = new Set() }) {
  const sorted = known.map((item) => ({ ...item, key: keyOf(item.folder) })).sort((a, b) => b.key.length - a.key.length);
  const repos = [...new Set(known.map((item) => item.repo))];
  const places = new Map();
  let changed = false;
  for (const folder of folders) {
    if (!folder) {
      places.set(folder, { repo: '', worktree: '' });
      continue;
    }
    const key = keyOf(folder);
    const match = sorted.find((item) => within(key, item.key));
    let place = match?.key === key ? { repo: match.repo, worktree: match.folder } : null;
    // A known folder that only holds this one may hold a worktree Worktabs has not read, such as
    // an agent's .claude/worktrees/<task>: what git found, now or before, places it more exactly.
    const prior = saved[key];
    if (!place && prior && (!match || within(keyOf(prior.worktree), match.key))) place = prior;
    if (!place && gitPlace && !misses.has(key) && !parseLinuxPath(folder) && exists(folder)) {
      place = await gitPlace(folder).catch(() => null);
      if (!place) misses.add(key);
    }
    if (place && (!saved[key] || saved[key].repo !== place.repo || saved[key].worktree !== place.worktree)) {
      saved[key] = place;
      changed = true;
    }
    // Not saved: once Worktabs reads the worktree, it is known exactly.
    if (!place && match) place = { repo: match.repo, worktree: match.folder };
    places.set(folder, place || { repo: guessRepo(folder, repos), worktree: folder });
  }
  return { places, changed };
}

// The worktree and repository git sees for a folder on this machine.
async function gitPlace(folder, runGit) {
  const out = await runGit(folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], 10000);
  const [top, common] = String(out).trim().split(/\r?\n/);
  if (!top || !common) return null;
  const repo = path.basename(common) === '.git' ? path.dirname(common) : common;
  return { repo: path.resolve(repo), worktree: path.resolve(top) };
}

/**
 * Numbers the repositories of placed folders in the order they come, and flags each place: 1 for
 * the active tab's repository, 2 for its worktree. `labels` gives their names; two repositories of
 * one name (a local and a WSL clone, say) get their parent folder's name too.
 * @param {{ repo?: string | null, folder?: string } | null} active
 */
function repoIndex(active) {
  const activeRepo = active?.repo ? keyOf(active.repo) : null;
  const activeFolder = active?.folder ? keyOf(active.folder) : null;
  /** @type {string[]} */
  const repos = [];
  const indexes = new Map();
  // The spelling of each repository's folder as it was first found, for its name.
  const spelling = new Map();
  return {
    /** @param {Place} place @returns {{ repo: number, flags: number }} */
    place(place) {
      const repoKey = place.repo ? keyOf(place.repo) : '';
      if (repoKey && !indexes.has(repoKey)) {
        spelling.set(repoKey, place.repo);
        indexes.set(repoKey, repos.push(repoKey) - 1);
      }
      const flags = (repoKey && repoKey === activeRepo ? 1 : 0) | (place.worktree && keyOf(place.worktree) === activeFolder ? 2 : 0);
      return { repo: repoKey ? indexes.get(repoKey) : -1, flags };
    },
    labels() {
      const names = repos.map((key) => repoName(spelling.get(key)));
      return repos.map((key, i) => (names.filter((name) => name === names[i]).length > 1
        ? `${path.basename(path.dirname(normalizeFolder(spelling.get(key))))}/${names[i]}` : names[i]));
    },
  };
}

// The first day the page shows: the first of the month MONTHS - 1 months back.
function firstDay(now) {
  const date = new Date(now);
  return dayOf(new Date(date.getFullYear(), date.getMonth() - (MONTHS - 1), 1).getTime());
}

/**
 * The page's data. Rows are [day, repository index, model index, agent index, scope flags,
 * input, output, cache read, cache write]; flags: 1 for the active tab's repository, 2 for its
 * worktree. A repository index of -1 is a folder outside any known repository.
 * @param {import('./token-usage').Days} days
 * @param {Map<string, Place>} places
 * @param {{ repo?: string | null, folder?: string } | null} active
 * @param {number} now
 */
function usageRows(days, places, active, now) {
  const first = firstDay(now);
  const placed = repoIndex(active);
  /** @type {string[]} */
  const models = [];
  const modelIndex = new Map();
  const index = (map, list, value) => {
    if (!map.has(value)) map.set(value, list.push(value) - 1);
    return map.get(value);
  };
  const rows = new Map();
  for (const day of Object.keys(days).sort()) {
    if (day < first) continue;
    for (const [folder, branches] of Object.entries(days[day])) {
      const { repo, flags } = placed.place(places.get(folder) || { repo: '', worktree: folder });
      for (const providers of Object.values(branches)) {
        for (const provider of PROVIDERS) {
          for (const [model, counts] of Object.entries(providers[provider] || {})) {
            const id = JSON.stringify([day, repo, model, provider, flags]);
            const row = rows.get(id) || [day, repo, index(modelIndex, models, model), PROVIDERS.indexOf(provider), flags, 0, 0, 0, 0];
            for (let i = 0; i < 4; i++) row[5 + i] += Number(counts[i]) || 0;
            rows.set(id, row);
          }
        }
      }
    }
  }
  return { today: dayOf(now), repos: placed.labels(), models, providers: PROVIDERS, rows: [...rows.values()] };
}

/**
 * The Time view's data, from ActivityLog.entries. Rows are [day, repository index, scope flags,
 * work, wait for an approval or answer, wait for the next prompt (milliseconds), the number of
 * each wait that ended, and their durations (seconds, for medians)], as usageRows places them.
 * @param {(import('../conversations/activity-log').Entry & { day: string })[]} entries
 * @param {Map<string, Place>} places
 * @param {{ repo?: string | null, folder?: string } | null} active
 * @param {number} now
 */
function timeRows(entries, places, active, now) {
  const first = firstDay(now);
  const placed = repoIndex(active);
  const rows = new Map();
  for (const entry of [...entries].sort((a, b) => a.day.localeCompare(b.day))) {
    if (entry.day < first) continue;
    const { repo, flags } = placed.place(places.get(entry.folder) || { repo: '', worktree: entry.folder });
    const id = JSON.stringify([entry.day, repo, flags]);
    const row = rows.get(id) || [entry.day, repo, flags, 0, 0, 0, 0, 0, [], []];
    row[3] += entry.work;
    row[4] += entry.approval;
    row[5] += entry.prompt;
    row[6] += entry.approvals;
    row[7] += entry.prompts;
    row[8].push(...entry.approvalTimes);
    row[9].push(...entry.promptTimes);
    rows.set(id, row);
  }
  return { repos: placed.labels(), rows: [...rows.values()] };
}

// All tokens of an agent's counts, for the PR view: input, output and the cache.
function totalOf(agents) {
  let total = 0;
  for (const models of Object.values(agents)) {
    for (const counts of Object.values(models)) for (let i = 0; i < 4; i++) total += Number(counts[i]) || 0;
  }
  return total;
}

/**
 * The PR view's data, with the pull requests `pulls` (PullUsage) knows. Rows are [day, repository
 * index, scope flags, pull request index (-1 for none), tokens], placed as usageRows places them,
 * over every day kept: a pull request merged in the last 12 months has tokens from before them.
 * `list`: the pull requests rows point to ({ key, repo, number, title, merged: its day });
 * `status`: each repository GitHub was asked about ({ repo, status, checkedAt }, see PullUsage).
 * Tells `pulls` the branches to ask about (want) and the pull requests shown (shown).
 * @param {import('./token-usage').Days} days
 * @param {Map<string, Place>} places
 * @param {{ repo?: string | null, folder?: string } | null} active
 * @param {InstanceType<typeof import('./pull-usage').PullUsage>} pulls
 */
function pullRows(days, places, active, pulls) {
  const placed = repoIndex(active);
  /** @type {Map<string, import('./pull-usage').Wanted>} */
  const wanted = new Map();
  /** @type {{ key: string, repo: number, number: number, title: string, merged: string }[]} */
  const list = [];
  const listed = new Map();
  /** @type {Map<string, { folder: string, number: number }>} */
  const shown = new Map();
  const asked = new Map();
  const rows = new Map();
  for (const day of Object.keys(days).sort()) {
    for (const [folder, branches] of Object.entries(days[day])) {
      const place = places.get(folder) || { repo: '', worktree: folder };
      const { repo, flags } = placed.place(place);
      const repoKey = place.repo ? keyOf(place.repo) : '';
      for (const [branch, agents] of Object.entries(branches)) {
        const total = totalOf(agents);
        if (!total) continue;
        let pull = -1;
        if (repoKey && branch) {
          const want = wanted.get(repoKey) || { folder: place.repo, branches: new Map() };
          // Days come in order: the last one set is the branch's last day of tokens.
          want.branches.set(branch, day);
          wanted.set(repoKey, want);
          const known = pulls.repo(repoKey);
          if (known) asked.set(repo, known);
          const found = known?.branches[branch] ? pullOf(known.branches[branch].pulls, day) : null;
          if (found) {
            const key = `${repoKey}#${found.number}`;
            if (!listed.has(key)) {
              listed.set(key, list.push({ key, repo, number: found.number, title: found.title, merged: dayOf(found.mergedAt) }) - 1);
              shown.set(key, { folder: place.repo, number: found.number });
            }
            pull = listed.get(key);
          }
        }
        const id = JSON.stringify([day, repo, flags, pull]);
        const row = rows.get(id) || [day, repo, flags, pull, 0];
        row[4] += total;
        rows.set(id, row);
      }
    }
  }
  pulls.want(wanted);
  pulls.shown = shown;
  const status = [...asked].map(([repo, known]) => ({ repo, status: known.status, checkedAt: known.checkedAt }));
  return { repos: placed.labels(), list, rows: [...rows.values()], status, asking: Boolean(pulls.refreshing) };
}

/**
 * The page's data for the active tab, placing the folders first (placeFolders): token usage, the
 * Time view's rows when `activity` (ActivityLog) is given, and the PR view's when `pulls`
 * (PullUsage) is. They share the places token usage saves.
 * @param {InstanceType<typeof import('./token-usage').TokenUsage>} usage
 * @param {{ known: KnownFolder[], active: { repo?: string | null, folder?: string } | null,
 *   runGit?: (folder: string, args: string[], timeout?: number) => Promise<string>, now?: number,
 *   activity?: InstanceType<typeof import('../conversations/activity-log').ActivityLog>,
 *   pulls?: InstanceType<typeof import('./pull-usage').PullUsage> }} options
 */
async function usageData(usage, { known, active, runGit, now = usage.now(), activity, pulls }) {
  const { folders: saved } = usage.state;
  const days = usage.days();
  const entries = activity ? activity.entries(now) : [];
  const folders = new Set(entries.map((entry) => entry.folder));
  for (const day of Object.values(days)) for (const folder of Object.keys(day)) folders.add(folder);
  const { places, changed } = await placeFolders([...folders], {
    known, saved, misses: usage.misses, gitPlace: runGit && ((folder) => gitPlace(folder, runGit)),
  });
  if (changed) usage.dirty = true;
  return {
    ...usageRows(days, places, active, now), reading: Boolean(usage.scanning),
    ...(activity ? { time: timeRows(entries, places, active, now) } : {}),
    ...(pulls ? { pulls: pullRows(days, places, active, pulls) } : {}),
  };
}

module.exports = { placeFolders, gitPlace, guessRepo, usageRows, timeRows, pullRows, usageData, keyOf, within, repoName };
