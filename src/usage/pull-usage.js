// Merged pull requests for the Dashboard's PR view: which pull request each day of a branch's
// tokens went into, from GitHub's answers kept in <dataDir>/pull-requests.json.
//
// Tokens are counted per folder and branch (token-usage.js), and folders are placed in their
// repositories (usage-view.js), which stays known after a worktree is removed. A repository's
// branches with tokens are asked for their merged pull requests with gh, by head branch, so squash
// and rebase merges match too. A day of a branch's tokens goes to the first pull request of that
// branch merged on that day or later: a branch name used again gets one pull request per use, and
// tokens after the last merge belong to none yet.
//
// GitHub is asked at most once per TTL for a repository, and a branch is not asked again once a
// pull request merged on or after its last day of tokens. Without GitHub (another host, no
// remote), without gh, or with gh signed out, the repository's status says so and its tokens stay
// outside any pull request. Runs no Electron code, so the tests can load it.
const fs = require('node:fs');
const path = require('node:path');
const { replaceFileSync } = require('../replace-file');
const { dayOf } = require('./token-usage');

const FILE = 'pull-requests.json';
const VERSION = 1;
// How long an answer is used before GitHub is asked again.
const TTL = 30 * 60 * 1000;
// Answers about branches whose tokens are all gone (token-usage.json keeps 13 months).
const KEEP = 400 * 24 * 60 * 60 * 1000;

/** @typedef {{ number: number, title: string, url: string, mergedAt: number, createdAt: number | null }} MergedPull */
/** @typedef {'ok' | 'not-github' | 'no-gh' | 'signed-out' | 'error'} RepoStatus */
/**
 * A branch's merged pull requests, the first merged first. `since`: when GitHub gave only the
 * newest, the time the oldest of them was created; days before it are not attributed, as they may
 * belong to one left out.
 * @typedef {{ pulls: MergedPull[], since: number | null }} BranchPulls
 */
/**
 * What is known of a repository: when GitHub was last asked and how that went, its address on
 * GitHub, and each branch asked with its merged pull requests.
 * @typedef {{ checkedAt: number, status: RepoStatus, url?: string,
 *   branches: Record<string, BranchPulls & { checkedAt: number }> }} RepoPulls
 */
/** @typedef {{ version: number, repos: Record<string, RepoPulls> }} PullState */
/** @typedef {{ folder: string, branches: Map<string, string> }} Wanted a repository's folder and each branch's last day of tokens */

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Why gh failed, for the status line: not there (ENOENT here, the shell's 127 in WSL), signed out
 * (no sign-in, or a token GitHub refuses), or anything else (GitHub out of reach, a timeout).
 * @param {any} error @returns {RepoStatus}
 */
function ghStatus(error) {
  if (error?.code === 'ENOENT' || error?.code === 127) return 'no-gh';
  const said = `${error?.message || ''}\n${error?.stderr || ''}\n${error?.stdout || ''}`;
  if (/gh auth login|not logged in|HTTP 401|Bad credentials|authentication/i.test(said)) return 'signed-out';
  return 'error';
}

/**
 * The pull request a day of a branch's tokens went into: the first one merged on that day or
 * later, or null after the last merge or before what GitHub gave (`since`).
 * @param {{ pulls: MergedPull[], since?: number | null }} branch @param {string} day
 */
function pullOf({ pulls, since }, day) {
  if (Number.isFinite(since) && day < dayOf(since)) return null;
  return pulls.find((pull) => dayOf(pull.mergedAt) >= day) || null;
}

// Whether a branch needs no new answer: a pull request merged on or after its last day of tokens.
const settled = (known, lastDay) => Boolean(known && known.pulls.length && dayOf(known.pulls.at(-1).mergedAt) >= lastDay);

class PullUsage {
  /**
   * @param {{ dataDir: string, remote: (folder: string) => Promise<{ url: string, slug: string } | null>,
   *   mergedPulls: (repo: { url: string, slug: string }, branches: string[], options: { folder: string }) => Promise<Map<string, BranchPulls>>,
   *   now?: () => number, ttl?: number }} options
   * `remote`: the repository's GitHub repository (githubRemote in github-client.js), null when it
   * is not on GitHub. `mergedPulls`: GitHub's answer (mergedPulls in github-client.js).
   */
  constructor({ dataDir, remote, mergedPulls, now = Date.now, ttl = TTL }) {
    this.file = path.join(dataDir, FILE);
    this.remote = remote;
    this.mergedPulls = mergedPulls;
    this.now = now;
    this.ttl = ttl;
    /** @type {PullState | null} */
    this.loaded = null;
    /** @type {Map<string, Wanted>} */
    this.wanted = new Map();
    /** @type {Promise<boolean> | null} */
    this.refreshing = null;
    // The pull requests the page shows, by their key, for opening one (usage-view.js).
    /** @type {Map<string, { folder: string, number: number }>} */
    this.shown = new Map();
  }

  /** @returns {PullState} */
  get state() {
    if (!this.loaded) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (saved?.version === VERSION && isObject(saved.repos)) this.loaded = saved;
      } catch {}
      this.loaded ||= { version: VERSION, repos: {} };
    }
    return this.loaded;
  }

  /** @param {string} key a repository's key (keyOf in usage-view.js) @returns {RepoPulls | undefined} */
  repo(key) {
    return this.state.repos[key];
  }

  save() {
    const state = this.state;
    const since = this.now() - KEEP;
    for (const repo of Object.values(state.repos)) {
      for (const [branch, known] of Object.entries(repo.branches)) if (known.checkedAt < since) delete repo.branches[branch];
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      replaceFileSync(this.file, JSON.stringify(state));
    } catch {}
  }

  /**
   * What the page needs now: each repository with tokens on a branch (usage-view.js).
   * @param {Map<string, Wanted>} wanted by repository key
   */
  want(wanted) {
    this.wanted = wanted;
  }

  /**
   * Asks GitHub about the wanted branches whose answers are missing or older than the TTL, or all
   * of them with `force` (the view's Refresh). Resolves whether anything changed.
   * @param {{ force?: boolean }} [options]
   */
  refresh({ force = false } = {}) {
    // A Refresh during a routine ask asks again after it, for what it left out.
    if (force && this.refreshing) return this.refreshing.then(() => this.refresh({ force }));
    if (!this.refreshing) {
      this.refreshing = this.ask(force).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  /** @param {boolean} force */
  async ask(force) {
    let changed = false;
    for (const [key, wanted] of this.wanted) {
      try {
        changed = (await this.askRepo(key, wanted, force)) || changed;
      } catch {
        // Kept as it was; asked again at the next refresh.
      }
    }
    if (changed) this.save();
    return changed;
  }

  /** @param {string} key @param {Wanted} wanted @param {boolean} force */
  async askRepo(key, wanted, force) {
    const now = this.now();
    const known = (this.state.repos[key] ||= { checkedAt: 0, status: 'ok', branches: {} });
    // A failure is not retried before the TTL either, so a missing gh is not run each minute.
    if (!force && known.status !== 'ok' && now - known.checkedAt < this.ttl) return false;
    const due = [...wanted.branches].filter(([branch, lastDay]) => {
      const answer = known.branches[branch];
      if (force || !answer) return true;
      return !settled(answer, lastDay) && now - answer.checkedAt >= this.ttl;
    }).map(([branch]) => branch);
    if (!due.length) return false;
    let repo;
    let failed = false;
    try {
      repo = await this.remote(wanted.folder);
    } catch {
      // The repository's folder is gone or git did not answer: the address GitHub gave before.
      failed = true;
      repo = known.url ? { url: known.url, slug: new URL(known.url).pathname.slice(1) } : null;
    }
    known.checkedAt = now;
    if (!repo) {
      known.status = failed ? 'error' : 'not-github';
      return true;
    }
    known.url = repo.url;
    try {
      const found = await this.mergedPulls(repo, due, { folder: wanted.folder });
      for (const branch of due) known.branches[branch] = { checkedAt: now, pulls: [], since: null, ...found.get(branch) };
      known.status = 'ok';
    } catch (error) {
      known.status = ghStatus(error);
    }
    return true;
  }
}

module.exports = { PullUsage, ghStatus, pullOf, settled, FILE, TTL };
