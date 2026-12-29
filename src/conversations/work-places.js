// Which worktree each folder a conversation's tool calls worked in is in (#738), for the store.
// git is asked, so that a worktree made a moment ago and one of another repository are found.
// Testable without Electron and without git.

// How many folders' worktrees are remembered.
const CACHE_SIZE = 500;

/**
 * @param {{ repoRoot: (folder: string) => Promise<string | null>,
 *   store: InstanceType<typeof import('./conversation-store').ConversationStore>,
 *   added: (tab: any) => void, cacheSize?: number }} deps
 *   `added(tab)`: a conversation of the tab has worked in a worktree new to it.
 */
function createWorkPlaces({ repoRoot, store, added, cacheSize = CACHE_SIZE }) {
  /** @type {Map<string, string>} folder -> worktree root */
  const roots = new Map();
  /** @type {Map<string, Promise<string | null>>} */
  const looking = new Map();
  // What is left to apply of each conversation's tool calls.
  const queues = new WeakMap();

  // Starting git is slow, so a root found is kept. A folder without one is asked again: it may be
  // a repository by then.
  function rootOf(folder) {
    const known = roots.get(folder);
    if (known) return Promise.resolve(known);
    let lookup = looking.get(folder);
    if (!lookup) {
      lookup = Promise.resolve().then(() => repoRoot(folder)).catch(() => null).then((root) => {
        looking.delete(folder);
        if (!root) return null;
        if (roots.size >= cacheSize) roots.delete(roots.keys().next().value);
        roots.set(folder, root);
        return root;
      });
      looking.set(folder, lookup);
    }
    return lookup;
  }

  // Records that a tool call of the conversation `id` in `tab` worked in `folders`. Lookups may
  // answer out of order; they are applied in the order the calls came.
  function worked(tab, id, folders) {
    const session = store.sessions.get(id);
    if (session?.tabId !== tab.id || !folders.length) return Promise.resolve();
    const at = store.now();
    const done = Promise.all([Promise.all(folders.map(rootOf)), queues.get(session)]).then(([found]) => {
      // Gone, or run by another tab's claude meanwhile.
      if (store.sessions.get(id) !== session || session.tabId !== tab.id) return;
      let fresh = false;
      for (const root of found) if (root && store.worked(id, root, at)) fresh = true;
      if (fresh) added(tab);
    }).catch(() => {});
    queues.set(session, done);
    return done;
  }

  return { worked };
}

module.exports = { createWorkPlaces };
