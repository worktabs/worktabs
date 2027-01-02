// Requests and cache ownership are independent of DOM rendering. A changed callback goes
// through the renderer's press hold, so asynchronous replies cannot replace a pressed row.

/**
 * The parts of the side bar's state (sidebar.js) this reads and fills in, by repository key.
 * @typedef {object} SidebarDataState
 * @property {Map<string, { status: string, items?: any[], error?: string, read?: Promise<void> }>} worktrees
 * @property {Map<string, any[]>} savedWorktrees
 * @property {Map<string, any>} github
 * @property {Map<string, PullsEntry>} pulls
 * @property {Set<string>} expanded
 */
/**
 * @typedef {object} PullsEntry
 * @property {string | null} key the query the entry answers (its branches, numbers, and heads)
 * @property {number} at
 * @property {symbol | null} read the read in flight
 * @property {{ branches: Set<string>, pulls: Map<string, any>, heads: Map<string, any> } | null} result
 * @property {any} timer
 * @property {Promise<void>} [promise]
 */
/**
 * @typedef {{ branches: string[], numbers: Array<[string, number]>, heads: string[] }} PullsQuery
 * @typedef {{ key: string, path: string }} DataGroup
 */
/**
 * @typedef {object} SidebarDataOptions
 * @property {SidebarDataState} state
 * @property {Pick<SidebarHost, 'getWorktrees' | 'worktreeCounts' | 'github' | 'pullRequests'>} host
 * @property {() => void} changed
 * @property {() => DataGroup[]} groups
 * @property {(group: DataGroup) => PullsQuery} pullBranches
 * @property {(result: PullsEntry['result'], now: number) => boolean} checksRunning
 * @property {() => number} [now]
 * @property {(fn: () => void, ms: number) => any} [schedule]
 * @property {(id: any) => void} [cancel]
 * @property {number} [stale]
 * @property {number} [pending]
 * @property {number} [githubRetry] ms before a repository whose remote git failed to read is read again
 * @property {number} [githubRetryMax] the longest wait between such reads, which double until then
 */
const SidebarData = (() => {
  class SidebarData {
    // Browser timers reject the controller as their receiver, so defaults must wrap them.
    /** @param {SidebarDataOptions} options */
    constructor({ state, host, changed, groups, pullBranches, checksRunning, now = Date.now,
      schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id), stale = 15000, pending = 60000,
      githubRetry = 15000, githubRetryMax = 5 * 60 * 1000 }) {
      this.state = state;
      this.host = host;
      this.changed = changed;
      this.groups = groups;
      this.pullBranches = pullBranches;
      this.checksRunning = checksRunning;
      this.now = now;
      this.schedule = schedule;
      this.cancel = cancel;
      this.stale = stale;
      this.pending = pending;
      this.githubRetry = githubRetry;
      this.githubRetryMax = githubRetryMax;
      /** @type {Map<string, Promise<void>>} */
      this.githubReads = new Map();
      /** @type {Map<string, { count: number, retryAt: number }>} the failed reads in a row, by repository */
      this.githubFailures = new Map();
      /** @type {Array<() => Promise<void>>} */
      this.countQueue = [];
      this.countReads = 0;
      this.disposed = false;
    }

    // Reads a repository's worktrees. The rows it had (at start, those of the last run) stay until
    // the new list arrives. Resolves once it has; a read already under way is not started again.
    // `changed`: the list has just changed, so a read already on its way may have missed it.
    worktrees(repo, changed = false) {
      if (this.disposed) return Promise.resolve();
      const key = repo.path.toLowerCase();
      const current = this.state.worktrees.get(key);
      if (current?.status === 'loading') return changed ? current.read.then(() => this.worktrees(repo)) : current.read;
      // The saved rows can arrive after the tabs. Leave the list unknown until
      // then, since an empty array means a successful read found no worktrees.
      const entry = { status: 'loading', items: current?.items ?? this.state.savedWorktrees.get(key) };
      this.state.worktrees.set(key, entry);
      entry.read = (async () => {
        const result = await this.host.getWorktrees(repo.path).catch((error) => ({ error: String(error.message || error) }));
        if (this.disposed || this.state.worktrees.get(key) !== entry) return;
        if (Array.isArray(result)) {
          const previous = new Map(entry.items?.map((item) => [item.path, item]));
          const items = result.map((item) => {
            const old = previous.get(item.path);
            return old?.counts && old.head === item.head && old.branch === item.branch ? { ...item, counts: old.counts } : item;
          });
          this.state.worktrees.set(key, { status: 'ready', items });
          this.loadCounts(key, items);
        } else {
          this.state.worktrees.set(key, { status: 'error', items: entry.items ?? this.state.savedWorktrees.get(key), error: result.error });
        }
        this.state.savedWorktrees.delete(key);
        this.changed();
      })();
      this.changed();
      return entry.read;
    }

    // A single queue across repositories keeps a restore from starting git in every
    // worktree at once. Neither the list nor the pull requests wait for these reads.
    loadCounts(key, items) {
      const current = () => !this.disposed && this.state.expanded.has(key) && this.state.worktrees.get(key)?.items === items;
      for (const item of items) {
        if (item.missing) continue;
        this.countQueue.push(async () => {
          if (!current()) return;
          const counts = await this.host.worktreeCounts(item.path).catch(() => null);
          if (!current()) return;
          const old = item.counts;
          if ((old?.uncommitted || 0) === (counts?.uncommitted || 0) && (old?.unpushed || 0) === (counts?.unpushed || 0)) return;
          item.counts = counts;
          this.changed();
        });
      }
      this.runCounts();
    }

    runCounts() {
      while (this.countReads < 2 && this.countQueue.length) {
        const read = this.countQueue.shift();
        this.countReads++;
        read().finally(() => {
          this.countReads--;
          this.runCounts();
        });
      }
    }

    // Reads where a repository's remote is: its GitHub repository, or null when it is not on GitHub.
    // Once, when it is first expanded: its pages do not depend on the branch, and the remote seldom
    // changes (it is read again on "Refresh list").
    // A read that git failed ({ error }, or a rejection) is not taken for "not on GitHub": the
    // repository stays unknown, so its row trusts the main process's word (state.providers), and
    // a later call (a render, or the mouse on its icon) reads it again. The waits double after each
    // failure in a row, so that a WSL distribution that does not answer is not asked on every render.
    github(group) {
      if (this.disposed) return Promise.resolve();
      if (this.githubReads.has(group.key)) return this.githubReads.get(group.key);
      if (this.state.github.has(group.key)) return Promise.resolve();
      if (this.now() < (this.githubFailures.get(group.key)?.retryAt ?? 0)) return Promise.resolve();
      this.state.github.set(group.key, undefined);
      const read = (async () => {
        const repo = await this.host.github(group.path).catch((error) => ({ error: String(error?.message || error) }));
        if (this.disposed || this.githubReads.get(group.key) !== read) return;
        this.githubReads.delete(group.key);
        if (repo && repo.error) {
          this.state.github.delete(group.key);
          const count = (this.githubFailures.get(group.key)?.count ?? 0) + 1;
          const wait = Math.min(this.githubRetry * 2 ** (count - 1), this.githubRetryMax);
          this.githubFailures.set(group.key, { count, retryAt: this.now() + wait });
          return;
        }
        this.githubFailures.delete(group.key);
        this.state.github.set(group.key, repo);
        this.changed();
      })();
      this.githubReads.set(group.key, read);
      return read;
    }

    /** @param {number} now @param {Set<string>} visible */
    retryDue(now, visible) {
      for (const [key, { retryAt }] of this.githubFailures) {
        if (retryAt <= now && visible.has(key) && !this.githubReads.has(key)) return true;
      }
      return false;
    }

    forgetGithub() {
      this.githubReads.clear();
      this.githubFailures.clear();
      this.state.github.clear();
    }

    // Reads the pull requests of a repository's branches, once it is known to be on GitHub, if
    // its branches or HEADs changed since the last read, or by `when`: 'stale', also when the last
    // read is 15 seconds old; 'now', also when it is not. A read under way for the same ones is not
    // started again.
    pulls(group, when = 'changed') {
      if (this.disposed || !this.state.github.get(group.key)) return;
      const query = this.pullBranches(group);
      const { branches, numbers, heads } = query;
      const key = JSON.stringify([branches, numbers, heads]);
      const entry = this.state.pulls.get(group.key) || /** @type {PullsEntry} */ ({ key: null, at: 0, read: null, result: null, timer: null });
      if (entry.key === key && (entry.read || when === 'changed' || (when === 'stale' && this.now() - entry.at < this.stale))) return entry.promise;
      this.cancel(entry.timer);
      entry.timer = null;
      this.state.pulls.set(group.key, entry);
      if (!branches.length && !heads.length) {
        Object.assign(entry, { key, read: null, at: this.now(), result: { branches: new Set(), pulls: new Map(), heads: new Map() } });
        return;
      }
      const read = Symbol('read');
      Object.assign(entry, { key, read });
      entry.promise = this.fetchPulls(group, query, entry, read);
      return entry.promise;
    }

    async fetchPulls(group, { branches, numbers, heads }, entry, read) {
      const found = await this.host.pullRequests(group.path, branches, numbers, heads).catch(() => null);
      // A changed query, refresh, or page disposal invalidates the previous owner.
      if (this.disposed || this.state.pulls.get(group.key) !== entry || entry.read !== read) return;
      entry.read = null;
      entry.at = this.now();
      if (found) entry.result = { branches: new Set(branches), pulls: new Map(Object.entries(found.pulls)), heads: new Map(Object.entries(found.heads)) };
      if (found && this.checksRunning(entry.result, this.now())) {
        entry.timer = this.schedule(() => {
          entry.timer = null;
          const current = this.groups().find((g) => g.key === group.key);
          if (current && this.state.expanded.has(group.key)) this.pulls(current, 'now');
        }, this.pending);
      }
      this.changed();
    }

    forgetPulls() {
      for (const entry of this.state.pulls.values()) this.cancel(entry.timer);
      this.state.pulls.clear();
    }

    dispose() {
      this.disposed = true;
      this.countQueue.length = 0;
      this.forgetGithub();
      this.forgetPulls();
    }
  }
  return SidebarData;
})();
if (typeof module === 'object') module.exports = { SidebarData };
