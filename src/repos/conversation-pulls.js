// The state on GitHub of the pull requests conversations are linked to (#739), of any repository.
// They are asked together, a call to gh for every fifty on a host, and never one by one as rows show them.
const { parseLinuxPath } = require('../wsl/wsl');
const { visibilityGroups } = require('./github-queries');
const { parsePullUrl, pullKey } = require('./pull-url');

// As the side bar reads the worktree rows' pull requests (sidebar/pulls.js).
const STALE_MS = 15 * 1000;
const PENDING_MS = 60 * 1000;
// Pull requests in one call to gh: each asks for its checks.
const BATCH = 50;
// Links come in bursts: a restored window, a long transcript read back.
const GATHER_MS = 300;

/** @typedef {{ number: number, title: string, state: 'draft' | 'open' | 'merged' | 'closed', checks: any }} Pull */

/**
 * @param {{ linked: () => { folder: string, repo?: string | null, urls: string[] }[],
 *   states: (urls: string[], options: { folder: string }) => Promise<Map<string, Pull | null>>,
 *   hosts: (folder: string) => Promise<string[]>, remote: (repo: string) => { url?: string | null, current?: string | null } | undefined,
 *   githubRemote?: (repo: string) => Promise<{ url: string } | null>, changed: () => void, log?: (line: string) => void, now?: () => number,
 *   schedule?: (run: () => void, ms: number) => any, cancel?: (timer: any) => void }} deps
 *   `linked`: the pull requests of each tab whose folder gh can run in now without waking a
 *   distribution. `hosts`: those gh is signed in to there. `remote`: where a repository's main
 *   remote is, for one that the side bar lists (repository-service.js); `githubRemote` reads it for
 *   another.
 */
function createConversationPulls({ linked, states, hosts, remote, githubRemote = async () => null, changed, log = () => {}, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout }) {
  // By where gh runs too: accounts signed in on Windows and in WSL may not see the same ones.
  /** @type {Map<string, { pull: Pull | null, at: number }>} */
  const known = new Map();
  const keyOf = (folder, url) => `${parseLinuxPath(folder)?.distro.toLowerCase() || ''}\n${pullKey(url)}`;
  const isRunning = (pull) => ['draft', 'open'].includes(pull?.state) && pull.checks?.state === 'pending';
  // Main remotes read here, of repositories the side bar does not list.
  /** @type {Map<string, { url: string } | null>} */
  const unlisted = new Map();
  // As the side bar takes it: one restored from the last run counts before git has answered.
  const repoOf = (tab) => tab.sidebarRepo ?? tab.repo ?? '';
  let gathering = null;
  let pending = null;
  let reading = null;
  // For the read after this one; null for none.
  let nextAge = null;

  // A merged pull request stays merged.
  function isDue(folder, url, age) {
    const entry = known.get(keyOf(folder, url));
    return !entry || (entry.pull?.state !== 'merged' && now() - entry.at >= age);
  }

  async function ask({ folder, urls }) {
    const found = new Map();
    // An agent's links can name any host, and gh would send it a token set for all of them.
    const asked = (await hosts(folder)).includes(new URL(urls[0]).host) ? urls : [];
    for (let i = 0; i < asked.length; i += BATCH) {
      try {
        for (const [url, pull] of await states(asked.slice(i, i + BATCH), { folder })) found.set(url, pull);
      } catch (error) {
        log(`pull requests of conversations (gh for ${folder}): ${String(error.message).split('\n')[0]}`);
      }
    }
    let differs = false;
    for (const url of urls) {
      const key = keyOf(folder, url);
      const before = known.get(key)?.pull || null;
      // A read that failed says nothing new, and GitHub also leaves out what it cannot answer now.
      const pull = found.get(url) || before;
      known.set(key, { pull, at: now() });
      if (JSON.stringify(pull) !== JSON.stringify(before)) differs = true;
    }
    return differs;
  }

  function read(age) {
    if (reading) {
      nextAge = Math.min(nextAge ?? Infinity, age);
      return reading;
    }
    const due = linked().flatMap(({ folder, urls }) => urls.filter((url) => isDue(folder, url, age)).map((url) => /** @type {[string, string]} */ ([folder, url])));
    if (!due.length) return Promise.resolve();
    reading = Promise.all(visibilityGroups(due).map(ask)).then((answers) => {
      reading = null;
      if (answers.some(Boolean)) changed();
      cancel(pending);
      const running = linked().some(({ folder, urls }) => urls.some((url) => isRunning(known.get(keyOf(folder, url))?.pull)));
      pending = running ? schedule(() => read(0), PENDING_MS) : null;
      const again = nextAge;
      nextAge = null;
      return again === null ? undefined : read(again);
    });
    return reading;
  }

  async function readRemotes() {
    for (const { repo, urls } of linked()) {
      if (!repo || !urls.length || remote(repo) || unlisted.has(repo)) continue;
      unlisted.set(repo, null);
      const found = await githubRemote(repo).catch(() => null);
      if (!found) continue;
      unlisted.set(repo, found);
      changed();
    }
  }

  // The rows changed: pull requests not asked for yet are, soon.
  function gather() {
    gathering ??= schedule(() => {
      gathering = null;
      readRemotes();
      read(Infinity);
    }, GATHER_MS);
  }

  // `now`: something was done that may have changed them. Otherwise those read a moment ago stay.
  const refresh = (when = 'stale') => read(when === 'now' ? 0 : STALE_MS);

  // What a row shows of its conversation's pull requests, in the order they were linked. `name` is
  // null for the tab's own repository, and says the owner too where two repositories share a name.
  function view(tab, urls) {
    /** @type {{ url?: string | null, current?: string | null } | null | undefined} */
    const own = remote(repoOf(tab)) || unlisted.get(repoOf(tab));
    const mine = new Set([own?.url, own?.current].filter(Boolean).map((address) => address.toLowerCase()));
    const pulls = urls.map((url) => ({ ...parsePullUrl(url), at: pullKey(url).replace(/\/pull\/\d+$/, '') }));
    const repos = [...new Set([...mine, ...pulls.map(({ at }) => at)])];
    return pulls.map(({ url, at, host, repo, name, number }) => {
      const pull = known.get(keyOf(tab.folder, url))?.pull;
      const shared = repos.some((other) => other !== at && other.endsWith(`/${name.toLowerCase()}`));
      return {
        url, number, repo: host === 'github.com' ? repo : `${host}/${repo}`, name: mine.has(at) ? null : shared ? repo : name,
        state: pull?.state || 'unknown', title: pull?.title || '', checks: (pull?.state !== 'merged' && pull?.checks) || null,
      };
    });
  }

  return { gather, refresh, view };
}

module.exports = { createConversationPulls };
