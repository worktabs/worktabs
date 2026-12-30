// Finds the worktrees a conversation's tool calls worked in (#738). git is asked, so one made a
// moment ago or of another repository is found.
const { pathKey } = require('../sidebar/model');

const CACHE_SIZE = 500;
// A worktree made later at a folder already worked in, or one removed, gives the folder another root
// (#743). Tool calls come seconds apart, so git still runs for few of them.
const ROOT_MS = 30 * 1000;

/**
 * @param {{ repoRoot: (folder: string) => Promise<string | null>,
 *   store: InstanceType<typeof import('./conversation-store').ConversationStore>,
 *   added: (tab: any) => void, cacheSize?: number }} deps
 *   `added(tab)`: a conversation of the tab has worked in a worktree new to it, not the tab's own.
 */
function createWorkPlaces({ repoRoot, store, added, cacheSize = CACHE_SIZE }) {
  /** @type {Map<string, { root: string, at: number }>} folder -> its worktree's root, and when git said so */
  const roots = new Map();
  /** @type {Map<string, Promise<string | null>>} */
  const looking = new Map();
  // The end of each conversation's last tool call.
  const lastApplied = new WeakMap();

  // Only found roots are kept: a folder without one may be a repository by the next call.
  function rootOf(folder) {
    const known = roots.get(folder);
    if (known && store.now() - known.at < ROOT_MS) return Promise.resolve(known.root);
    let lookup = looking.get(folder);
    if (!lookup) {
      lookup = Promise.resolve().then(() => repoRoot(folder)).catch(() => null).then((root) => {
        looking.delete(folder);
        roots.delete(folder);
        if (!root) return null;
        if (roots.size >= cacheSize) roots.delete(roots.keys().next().value);
        roots.set(folder, { root, at: store.now() });
        return root;
      });
      looking.set(folder, lookup);
    }
    return lookup;
  }

  // Lookups may answer out of order; results apply in the order of the tool calls.
  function worked(tab, id, all) {
    const session = store.sessions.get(id);
    // A tab outside Git would start git for every command it runs.
    const folders = tab.repo === null ? all.filter((folder) => pathKey(folder) !== pathKey(tab.folder)) : all;
    if (session?.tabId !== tab.id || !folders.length) return Promise.resolve();
    const at = store.now();
    const done = Promise.all([Promise.all(folders.map(rootOf)), lastApplied.get(session)]).then(([found]) => {
      // Gone, or run by another tab's claude meanwhile.
      if (store.sessions.get(id) !== session || session.tabId !== tab.id) return;
      let fresh = false;
      for (const root of found) {
        if (root && store.worked(id, root, at) && pathKey(root) !== pathKey(tab.folder)) fresh = true;
      }
      if (fresh) added(tab);
    }).catch(() => {});
    lastApplied.set(session, done);
    return done;
  }

  return { worked };
}

module.exports = { createWorkPlaces };
