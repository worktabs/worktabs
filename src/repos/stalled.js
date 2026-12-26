// The Dashboard's list of stalled conversations and worktrees (#425): those nobody touched for a
// number of days, with what each one still holds. What git and the files say is read here; the
// main process passes in the worktrees, the conversations and the pull requests the side bar has
// already read, and the existing actions. Testable without Electron.
const path = require('path');
const { parseSshPath } = require('../wsl/ssh');
const { parseWslPath } = require('../wsl/wsl');
const { mapLimit, samePath } = require('../util');

const DAY = 24 * 60 * 60 * 1000;
// The period when the setting is missing or not a whole number of days in range.
const DEFAULT_STALLED_DAYS = 7;
const MAX_STALLED_DAYS = 365;
// How old a worktree's facts may be before they are read again, and how many worktrees are read
// at once (each read runs a few git commands, in WSL through wsl.exe).
const FACTS_TTL = 4 * 60 * 1000;
const READS_AT_ONCE = 4;
// The changed files whose times are read for the last file change: enough to tell when the
// worktree was last edited without a walk of the whole tree.
const STAT_LIMIT = 50;

/** @param {unknown} value */
function stalledDays(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 1 && /** @type {number} */ (value) <= MAX_STALLED_DAYS
    ? /** @type {number} */ (value) : DEFAULT_STALLED_DAYS;
}

// The paths in `git status --porcelain -z`, relative to the worktree: a rename or copy has its
// old path in the next field, which is skipped. A deleted file has no time to read.
/** @param {string} out @returns {{ count: number, files: string[], deleted: string[] }} */
function statusFiles(out) {
  const fields = out.split('\0');
  const files = [];
  const deleted = [];
  let count = 0;
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    count++;
    const code = entry.slice(0, 2);
    if (code[0] === 'R' || code[0] === 'C') i++;
    (code.includes('D') ? deleted : files).push(entry.slice(3));
  }
  return { count, files, deleted };
}

/**
 * @typedef {{ commitAt: number, changeAt: number, uncommitted: number, unpushed: number | null }} WorktreeFacts
 * commitAt: the last commit's time (ms, 0 without one). changeAt: the newest time among the changed
 * files (0 without any). unpushed: the commits on no remote branch, null when the repository has
 * no remote (nothing could have been pushed).
 */

/**
 * The changed files of a worktree: how many, the newest time among the first `limit` (ms, 0 without
 * any), and which files are changed and which deleted.
 * @param {string} folder
 * @param {{ git: (folder: string, args: string[]) => Promise<string>, stat: (file: string) => Promise<{ mtimeMs: number }>, limit?: number }} deps
 */
async function readChanges(folder, { git, stat, limit = STAT_LIMIT }) {
  // Each untracked file on its own: a new folder's time does not move when a file in it is edited.
  const { count, files, deleted } = statusFiles(await git(folder, ['status', '--porcelain', '-z', '--untracked-files=all']));
  const base = folder.replace(/[\\/]+$/, '');
  const pathOf = parseSshPath(folder) ? (file) => `${base}/${file}`
    : parseWslPath(folder) ? (file) => `${base}\\${file.replace(/\//g, '\\')}` : (file) => path.join(folder, file);
  const times = await Promise.all(files.slice(0, limit).map((file) => stat(pathOf(file)).then((info) => info.mtimeMs).catch(() => 0)));
  return { count, changeAt: Math.max(0, ...times), files, deleted };
}

/**
 * Reads a worktree's facts: three or four quick git commands and the times of a few changed files.
 * @param {string} folder
 * @param {{ git: (folder: string, args: string[]) => Promise<string>, stat: (file: string) => Promise<{ mtimeMs: number }> }} deps
 * @returns {Promise<WorktreeFacts>}
 */
async function readWorktreeFacts(folder, { git, stat }) {
  const [{ count, changeAt }, log, remotes] = await Promise.all([
    readChanges(folder, { git, stat }),
    git(folder, ['log', '-1', '--format=%ct']).catch(() => ''),
    git(folder, ['remote']).catch(() => ''),
  ]);
  const unpushed = remotes.trim()
    ? Number((await git(folder, ['rev-list', '--count', 'HEAD', '--not', '--remotes']).catch(() => '0')).trim()) || 0
    : null;
  return { commitAt: (Number(log.trim()) || 0) * 1000, changeAt, uncommitted: count, unpushed };
}

/**
 * The last touch: the latest of the last prompt, the last commit and the last file change, and
 * which one it was. at is 0 when none is known.
 * @param {number} prompt @param {WorktreeFacts | null | undefined} facts
 * @returns {{ at: number, by: 'prompt' | 'commit' | 'change' }}
 */
function lastTouch(prompt, facts) {
  let touch = /** @type {{ at: number, by: 'prompt' | 'commit' | 'change' }} */ ({ at: prompt || 0, by: 'prompt' });
  if (facts && facts.commitAt > touch.at) touch = { at: facts.commitAt, by: 'commit' };
  if (facts && facts.changeAt > touch.at) touch = { at: facts.changeAt, by: 'change' };
  return touch;
}

/**
 * What an item still holds, for its chips: null when its worktree was not read.
 * @param {WorktreeFacts | null | undefined} facts
 * @param {{ number: number, state: string } | null | undefined} pull
 */
function holdsOf(facts, pull) {
  if (!facts) return null;
  return { uncommitted: facts.uncommitted, unpushed: facts.unpushed, pull: pull ? { number: pull.number, state: pull.state } : null };
}

/**
 * @typedef {{ folder: string, repo: string, branch: string | null, main: boolean }} StalledWorktree
 * A worktree as the side bar lists it: repo is its main worktree.
 * @typedef {{ card: any, tabId: string, sessionId: string, folder: string, repo: string | null, background?: boolean }} StalledConversation
 * A conversation as Activity lists it (sessionOverview), with its tab's folder and repository.
 */

const same = (a, b) => Boolean(a && b) && samePath(a, b);

/**
 * The stalled items, newest first. Leaves out the main worktrees, the active tab's worktree, the
 * conversations that work or wait (or run background commands), and what was touched within the
 * period, with the worktrees those busy conversations are in. A conversation counts its worktree's
 * commits and file changes too; a worktree counts the prompts of the conversations in it.
 * @param {{ now: number, days: number, active: { folder?: string, repo?: string | null } | null,
 *   target?: { folder?: string, repo?: string | null } | null,
 *   worktrees: StalledWorktree[], conversations: StalledConversation[],
 *   facts: (folder: string) => WorktreeFacts | null | undefined,
 *   pull: (repo: string, branch: string) => { number: number, state: string } | null | undefined }} input
 */
function selectStalled({ now, days, active, target = active, worktrees, conversations, facts, pull }) {
  const before = now - days * DAY;
  const activeFolder = (folder) => same(folder, active?.folder);
  const current = (folder) => same(folder, target?.folder);
  const sameRepo = (repo) => same(repo, target?.repo);
  const repoName = (repo, folder) => (repo || folder).split(/[\\/]/).filter(Boolean).pop() || '';
  const pullOf = (repo, branch) => (repo && branch ? pull(repo, branch) : null);
  const busy = (entry) => entry.card.state === 'working' || entry.card.state === 'waiting' || Boolean(entry.background);
  const items = [];
  const prompts = new Map();
  const occupied = new Set();
  for (const entry of conversations) {
    const key = entry.folder.toLowerCase();
    prompts.set(key, Math.max(prompts.get(key) || 0, entry.card.lastPromptAt || 0));
    if (busy(entry)) occupied.add(key);
  }
  for (const worktree of worktrees) {
    if (worktree.main || activeFolder(worktree.folder) || same(worktree.folder, worktree.repo)) continue;
    if (occupied.has(worktree.folder.toLowerCase())) continue;
    const known = facts(worktree.folder);
    if (!known) continue;
    const touch = lastTouch(prompts.get(worktree.folder.toLowerCase()) || 0, known);
    if (!touch.at || touch.at >= before) continue;
    items.push({
      kind: 'worktree', key: worktree.folder, folder: worktree.folder, repo: worktree.repo,
      name: worktree.branch || path.basename(worktree.folder), repoName: repoName(worktree.repo, worktree.folder),
      at: touch.at, by: touch.by, sameRepo: sameRepo(worktree.repo), current: current(worktree.folder),
      holds: holdsOf(known, pullOf(worktree.repo, worktree.branch)),
    });
  }
  for (const entry of conversations) {
    const { card } = entry;
    if (busy(entry)) continue;
    if (activeFolder(entry.folder) || same(entry.folder, entry.repo) || parseSshPath(entry.folder)) continue;
    const known = entry.repo ? facts(entry.folder) : null;
    const touch = lastTouch(card.lastPromptAt || 0, known);
    if (!touch.at || touch.at >= before) continue;
    items.push({
      kind: 'conversation', key: card.key, folder: entry.folder, repo: entry.repo, title: card.title, repoName: card.repo, branch: card.branch,
      provider: card.provider, at: touch.at, by: touch.by, sameRepo: sameRepo(entry.repo), current: current(entry.folder),
      holds: holdsOf(known, pullOf(entry.repo, card.branch)),
    });
  }
  return items.sort((a, b) => b.at - a.at);
}

// The pull requests the side bar's worktree rows last read (pullRequests in github-pages.js), by
// repository and branch, so the Dashboard asks GitHub nothing of its own. A branch read without
// one has none (null); one never read is unknown (undefined).
function createPullMemo() {
  /** @type {Map<string, Map<string, { number: number, state: string } | null>>} */
  const repos = new Map();
  return {
    /** @param {string} repo @param {string[]} branches @param {{ pulls: Record<string, any> } | null} found */
    remember(repo, branches, found) {
      if (!found) return;
      const known = repos.get(repo.toLowerCase()) || new Map();
      for (const branch of branches) {
        const pull = Object.hasOwn(found.pulls, branch) ? found.pulls[branch] : null;
        known.set(branch, pull ? { number: pull.number, state: pull.state } : null);
      }
      repos.set(repo.toLowerCase(), known);
    },
    /** @param {string} repo @param {string} branch */
    pull: (repo, branch) => repos.get(repo.toLowerCase())?.get(branch),
  };
}

/**
 * The Dashboard's feed of stalled items: `data` for the active tab (reading the worktrees' facts
 * again once they are FACTS_TTL old), and `command` for the card's actions, which go to the
 * existing paths after checking the item is still listed: opening a tab, the worktree removal's
 * confirmation (confirmRemoveWorktree), and archiving as the side bar does it.
 * @param {{
 *   days: () => number,
 *   worktrees: () => StalledWorktree[],
 *   conversations: (active: any) => StalledConversation[],
 *   readFacts: (folder: string) => Promise<WorktreeFacts>,
 *   canRead: (folder: string) => boolean,
 *   pull: (repo: string, branch: string) => { number: number, state: string } | null | undefined,
 *   openTab: (folder: string) => void,
 *   confirmRemoveWorktree: (folder: string, repo: string) => Promise<void>,
 *   archiveSession: (tabId: string, sessionId: string) => void,
 *   openPull: (repo: string, number: number) => void,
 *   openSettings: () => void,
 *   now?: () => number,
 * }} deps
 */
function createStalledFeed(deps) {
  const now = deps.now || Date.now;
  /** @type {Map<string, { facts: WorktreeFacts | null, at: number }>} */
  const known = new Map();
  /** @type {Promise<void> | null} */
  let reading = null;
  /** @type {any[]} */
  let listed = [];

  // The worktrees whose facts the items need: all but the main ones (the active tab changes
  // which is current, so that one is read too). Over SSH, and in a WSL distribution Worktabs is
  // not connected to, nothing is read: that would start the distribution or reach a host on a
  // timer. They keep what was read before.
  function folders(active) {
    const seen = new Map();
    for (const worktree of deps.worktrees()) if (!worktree.main) seen.set(worktree.folder.toLowerCase(), worktree.folder);
    for (const entry of deps.conversations(active)) {
      if (entry.repo && !samePath(entry.folder, entry.repo)) seen.set(entry.folder.toLowerCase(), entry.folder);
    }
    return [...seen.values()].filter((folder) => !parseSshPath(folder) && deps.canRead(folder));
  }

  function refresh(active) {
    if (reading) return reading;
    const due = folders(active).filter((folder) => now() - (known.get(folder.toLowerCase())?.at ?? -Infinity) >= FACTS_TTL);
    reading = mapLimit(due, READS_AT_ONCE, async (folder) => {
      // A folder git cannot read (gone, not a worktree any more) has nothing to list.
      const facts = await deps.readFacts(folder).catch(() => null);
      known.set(folder.toLowerCase(), { facts, at: now() });
    }).then(() => {}).finally(() => { reading = null; });
    return reading;
  }

  async function data(active, target = active, isCurrent = () => true) {
    await refresh(active);
    const days = stalledDays(deps.days());
    const items = selectStalled({
      now: now(), days, active, target, worktrees: deps.worktrees(), conversations: deps.conversations(active),
      facts: (folder) => known.get(folder.toLowerCase())?.facts, pull: deps.pull,
    });
    if (isCurrent()) listed = items;
    return { days, items };
  }

  async function command(message, active, target = active, mode = 'all') {
    const inScope = (each) => mode === 'all' || (mode === 'repo' ? same(each.repo, target?.repo) : same(each.folder, target?.folder));
    const item = (kind) => listed.find((each) => each.kind === kind && each.key === message.key &&
      !same(each.folder, active?.folder) && inScope(each));
    if (message.type === 'stalled-settings') return deps.openSettings();
    if (message.type === 'stalled-open') {
      const worktree = item('worktree');
      if (worktree) deps.openTab(worktree.folder);
      return;
    }
    if (message.type === 'stalled-remove') {
      const worktree = item('worktree');
      if (!worktree) return;
      // The removal's own checks and confirmation decide; read its facts again afterwards.
      await deps.confirmRemoveWorktree(worktree.folder, worktree.repo);
      known.delete(worktree.folder.toLowerCase());
      return;
    }
    if (message.type === 'stalled-pull') {
      const listedItem = item('worktree') || item('conversation');
      if (listedItem?.repo && listedItem.holds?.pull) deps.openPull(listedItem.repo, listedItem.holds.pull.number);
      return;
    }
    if (message.type === 'stalled-archive') {
      if (!item('conversation')) return;
      // Recheck against the live rows, as the side bar's button would no longer be there for a
      // conversation that works, waits or runs background commands now.
      const entry = deps.conversations(active).find(({ card }) => card.key === message.key);
      if (!entry || entry.card.state === 'working' || entry.card.state === 'waiting' || entry.background) return;
      deps.archiveSession(entry.tabId, entry.sessionId);
    }
  }

  return { data, command };
}

module.exports = {
  DAY, DEFAULT_STALLED_DAYS, MAX_STALLED_DAYS, FACTS_TTL, stalledDays, statusFiles, readChanges, readWorktreeFacts, lastTouch, holdsOf,
  selectStalled, createPullMemo, createStalledFeed,
};
