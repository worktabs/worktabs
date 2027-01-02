// What the Dashboard's Usage column is sent: the counts of token-usage.js by day, repository,
// model and agent, the times of activity-log.js by day and repository, and the tokens of merged
// pull requests (pull-usage.js), with whether each belongs to the active tab's repository or
// worktree. The page sums them for the scope, the period and the breakdown chosen
// (harness-view/usage-model.js, time-model.js and pull-model.js).
// Testable without Electron.
const fs = require('node:fs');
const path = require('node:path');
const { logAgents, providerOf } = require('../agents/providers');
const { dayOf, monthStart } = require('../local-date');
const { own } = require('../util');
const { normalizeFolder, parseLinuxPath } = require('../wsl/wsl');
const { TokenUsage } = require('./token-usage');
const { PullUsage, pullOf } = require('./pull-usage');
// Whether a folder is another or inside it, both keys (keyOf).
const { within } = require('./worktree-paths');

// Twelve months, this one included, for the Monthly view.
const MONTHS = 12;

/** @typedef {{ folder: string, repo: string }} KnownFolder a repository, a worktree or a tab's folder */
/** @typedef {{ repo: string, worktree: string }} Place */

// One spelling for comparisons: the app's folder spelling, in lower case (repoIdFor does the same).
const keyOf = (folder) => normalizeFolder(folder).toLowerCase();


// A repository's name as the lists show it: its folder's name, without a bare repository's .git.
const repoName = (repo) => path.basename(normalizeFolder(repo).replace(/[\\/]+$/, '')).replace(/\.git$/i, '');

/**
 * The folder of a removed worktree that git can no longer place: one made next to its repository
 * with the repository's name and a suffix (`<repo>-<task>`, as Worktabs and many scripts make
 * them), or an agent's own worktree, a folder named after the repository (LogRules'
 * isOwnWorktree: Codex's are under ~/.codex/worktrees).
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
  if (logAgents().some(({ logs }) => logs.isOwnWorktree?.(key))) {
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
const firstDay = (now) => dayOf(monthStart(now, MONTHS - 1));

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
  // The agents whose logs are read: the order of the page's colors and shares.
  const agents = logAgents().map(({ id }) => id);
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
        for (const name of Object.keys(providers)) {
          if (!agents.includes(name) && providerOf(name)?.history) agents.push(name);
        }
        for (const provider of agents) {
          for (const [model, counts] of Object.entries(providers[provider] || {})) {
            const id = JSON.stringify([day, repo, model, provider, flags]);
            const row = rows.get(id) || [day, repo, index(modelIndex, models, model), agents.indexOf(provider), flags, 0, 0, 0, 0];
            for (let i = 0; i < 4; i++) row[5 + i] += Number(counts[i]) || 0;
            rows.set(id, row);
          }
        }
      }
    }
  }
  return { today: dayOf(now), repos: placed.labels(), models, providers: agents, rows: [...rows.values()] };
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

// The fix rounds of an agent's counts (token-usage.js).
const roundsOf = (agents) => Object.values(agents || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);

/**
 * Decides which merged pull request a branch's day belongs to, from what `pulls` (PullUsage)
 * knows. Asked day by day, oldest first, it also collects what the page and PullUsage need of
 * those answers: `list`, `shown` and `asked` for pullRows, and `wanted`, the branches to ask about.
 * @param {InstanceType<typeof import('./pull-usage').PullUsage>} pulls
 * @param {string} roundsFrom the day fix rounds started counting, '' for all
 */
function pullMatcher(pulls, roundsFrom) {
  /** @type {Map<string, import('./pull-usage').Wanted>} */
  const wanted = new Map();
  /** @type {{ key: string, repo: number, number: number, title: string, merged: string, counted: boolean,
   *   ci: number | null, pushes: number | null }[]} */
  const list = [];
  const listed = new Map();
  /** @type {Map<string, { folder: string, number: number }>} */
  const shown = new Map();
  // What is known of each repository, by its index in the rows.
  const asked = new Map();

  function want(repoKey, folder, branch, day) {
    const entry = wanted.get(repoKey) || { folder, branches: new Map(), days: new Map() };
    // Days come in order: the last one set is the branch's last day of tokens.
    entry.branches.set(branch, day);
    const dated = (entry.days ||= new Map());
    dated.set(branch, (dated.get(branch) || new Set()).add(day));
    wanted.set(repoKey, entry);
  }

  /**
   * @param {string} folder the repository's, '' for none @param {number} repo its index in the rows
   * @param {string} branch @param {string} day
   * @returns {number} the pull request's index in `list`, -1 for none
   */
  function match(folder, repo, branch, day) {
    if (!folder || !branch) return -1;
    const repoKey = keyOf(folder);
    want(repoKey, folder, branch, day);
    const known = pulls.repo(repoKey);
    if (!known) return -1;
    asked.set(repo, known);
    const answer = own(known.branches, branch);
    const found = answer ? pullOf(answer, day) : null;
    if (!found) return -1;
    const key = `${repoKey}#${found.number}`;
    if (!listed.has(key)) {
      // Its first day comes first: fix rounds were counted on all its days from then on.
      const rework = known.rework?.[found.number];
      listed.set(key, list.push({
        key, repo, number: found.number, title: found.title, merged: dayOf(found.mergedAt),
        counted: day >= roundsFrom, ci: rework?.ci ?? null, pushes: rework?.pushes ?? null,
      }) - 1);
      shown.set(key, { folder, number: found.number });
    }
    return listed.get(key);
  }

  return { match, wanted, list, shown, asked };
}

/**
 * The PR view's data, with the pull requests `pulls` (PullUsage) knows. Rows are [day, repository
 * index, scope flags, pull request index (-1 for none), tokens, fix rounds], placed as usageRows
 * places them, over every day kept: a pull request merged in the last 12 months has tokens from
 * before them. `list`: the pull requests rows point to ({ key, repo, number, title, merged: its
 * day, counted: whether fix rounds were counted on all its days, ci and pushes: its rework from
 * GitHub, null when not known }); `status`: each repository GitHub was asked about ({ repo,
 * status, checkedAt }, see PullUsage). Tells `pulls` the branches to ask about (want) and the pull
 * requests shown (shown). `roundsFrom`: the day fix rounds started counting, '' for all.
 * @param {import('./token-usage').Days} days
 * @param {Map<string, Place>} places
 * @param {{ repo?: string | null, folder?: string } | null} active
 * @param {InstanceType<typeof import('./pull-usage').PullUsage>} pulls
 * @param {{ rounds?: import('./token-usage').Rounds, roundsSince?: number }} [counted] the fix
 *   rounds, and since when they are counted (TokenUsage)
 */
function pullRows(days, places, active, pulls, { rounds = {}, roundsSince = 0 } = {}) {
  const roundsFrom = roundsSince ? dayOf(roundsSince) : '';
  const placed = repoIndex(active);
  const matcher = pullMatcher(pulls, roundsFrom);
  const rows = new Map();
  // A day's folders and branches with tokens or fix rounds (a prompt's reply can land on the next
  // day).
  const cells = (day) => {
    const folders = new Map();
    for (const [folder, branches] of [...Object.entries(days[day] || {}), ...Object.entries(rounds[day] || {})]) {
      folders.set(folder, new Set([...(folders.get(folder) || []), ...Object.keys(branches)]));
    }
    return folders;
  };
  for (const day of [...new Set([...Object.keys(days), ...Object.keys(rounds)])].sort()) {
    for (const [folder, branches] of cells(day)) {
      const place = places.get(folder) || { repo: '', worktree: folder };
      const { repo, flags } = placed.place(place);
      for (const branch of branches) {
        const total = totalOf(own(days[day]?.[folder], branch) || {});
        const fixes = roundsOf(own(rounds[day]?.[folder], branch));
        if (!total && !fixes) continue;
        const pull = matcher.match(place.repo, repo, branch, day);
        const id = JSON.stringify([day, repo, flags, pull]);
        const row = rows.get(id) || [day, repo, flags, pull, 0, 0];
        row[4] += total;
        row[5] += fixes;
        rows.set(id, row);
      }
    }
  }
  pulls.want(matcher.wanted);
  pulls.shown = matcher.shown;
  const status = [...matcher.asked].map(([repo, known]) => ({ repo, status: known.status, checkedAt: known.checkedAt }));
  return { repos: placed.labels(), list: matcher.list, rows: [...rows.values()], status, asking: Boolean(pulls.refreshing), roundsFrom };
}

/**
 * The page's data for the active tab, placing the folders first (placeFolders): token usage, the
 * Time view's rows when `activity` (ActivityLog) is given, and the PR view's when `pulls`
 * (PullUsage) is. They share the places token usage saves.
 * @param {InstanceType<typeof TokenUsage> | undefined} usage
 * @param {{ known: KnownFolder[], active: { repo?: string | null, folder?: string } | null,
 *   runGit?: (folder: string, args: string[], timeout?: number) => Promise<string>, now?: number,
 *   activity?: InstanceType<typeof import('../conversations/activity-log').ActivityLog>,
 *   pulls?: InstanceType<typeof import('./pull-usage').PullUsage> }} options
 */
async function usageData(usage, { known, active, runGit, now = usage?.now() ?? Date.now(), activity, pulls }) {
  const saved = usage?.state.folders || {};
  const days = usage?.days() || {};
  const entries = activity ? activity.entries(now) : [];
  const folders = new Set(entries.map((entry) => entry.folder));
  for (const day of Object.values(days)) for (const folder of Object.keys(day)) folders.add(folder);
  const { places, changed } = await placeFolders([...folders], {
    known, saved, misses: usage?.misses, gitPlace: runGit && ((folder) => gitPlace(folder, runGit)),
  });
  const time = activity ? { time: timeRows(entries, places, active, now), timeError: activity.readError?.message } : {};
  if (!usage || usage.stopped) return { usageFromLogs: false, today: dayOf(now), ...time };
  if (changed) usage.dirty = true;
  return {
    ...usageRows(days, places, active, now), reading: Boolean(usage.scanning), usageError: usage.readError?.message,
    ...time,
    ...(pulls ? { pulls: pullRows(days, places, active, pulls, { rounds: usage.rounds(), roundsSince: usage.state.roundsSince }) } : {}),
  };
}

/**
 * @param {{ enabled: boolean, tokens: ConstructorParameters<typeof TokenUsage>[0],
 *   pulls: ConstructorParameters<typeof PullUsage>[0], knownFolders: () => KnownFolder[],
 *   activity: InstanceType<typeof import('../conversations/activity-log').ActivityLog>,
 *   runGit?: (folder: string, args: string[], timeout?: number) => Promise<string>,
 *   openPull: (target: { folder: string, number: number }) => void, openSettings: () => void }} options
 */
function createUsageFeed({ enabled, tokens, pulls, knownFolders, activity, runGit, openPull, openSettings }) {
  // A scan awaiting a log read must stay stopped even if the user opts back in before it returns.
  /** @type {{ usage: InstanceType<typeof TokenUsage>, pulls: InstanceType<typeof PullUsage> } | null} */
  let current = null;
  function setEnabled(on) {
    if (on === Boolean(current)) return;
    current?.usage.stop();
    current?.pulls.stop();
    current = on === true ? { usage: new TokenUsage(tokens), pulls: new PullUsage(pulls) } : null;
  }
  setEnabled(enabled);

  return {
    setEnabled, openSettings,
    scan: () => current?.usage.scan(),
    data: (active) => usageData(current?.usage, { known: knownFolders(), active, activity, runGit, pulls: current?.pulls }),
    async refresh() {
      const reading = current;
      if (!reading) return false;
      const counted = await reading.usage.refresh();
      if (current !== reading) return false;
      return (await reading.pulls.refresh()) || counted;
    },
    refreshPulls: async () => current ? current.pulls.refresh({ force: true }) : false,
    openPull(key) {
      const target = current?.pulls.shown.get(key);
      if (target) openPull(target);
    },
  };
}

module.exports = { createUsageFeed, placeFolders, gitPlace, guessRepo, usageRows, timeRows, pullRows, usageData, keyOf, within, repoName };
