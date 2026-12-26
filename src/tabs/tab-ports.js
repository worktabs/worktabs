// The port each tab's code-server last listened on, kept in tabs.json for closed tabs too, apart
// from Electron so it can be tested. VS Code web keeps the state of its workbench (the open
// editors, the Claude conversations on editor tabs, the views in the side bars, the sizes of the
// panels) in browser storage, one per origin: a tab that starts on its port again comes back as
// it was, and one on another port starts empty. So a port stays with its tab, and no other tab's
// VS Code may take it: on the same origin, the state VS Code keeps for every folder (global)
// would mix with the other tab's.
//
// A port goes when the worktree is removed in the app, when its folder is found gone at start
// (removed outside the app), and when more than KEPT_CLOSED closed tabs were used after it.

const { accountAgents } = require('../agents/providers');

// Closed tabs whose ports are kept: those used last.
const KEPT_CLOSED = 200;

const isPort = (port) => Number.isInteger(port) && port > 0 && port < 65536;

// Each combination of client homes has its own VS Code web storage for this folder.
function accountScope(ids) {
  const chosen = accountAgents().map((agent) => ids?.[agent] || '');
  return chosen.some(Boolean) ? JSON.stringify(chosen) : '';
}

class TabPorts {
  // `idOf(folder)`: the id of the folder's tab. `isOpen(id)`: whether that tab is open; an open
  // tab keeps its port whatever the limit.
  constructor({ idOf, isOpen, accountsOf = (_id) => undefined, limit = KEPT_CLOSED }) {
    this.idOf = idOf;
    this.accountsOf = accountsOf;
    this.isOpen = key => {
      const entry = this.kept.get(key);
      return entry && isOpen(entry.id) && key === this.key(entry.id);
    };
    this.limit = limit;
    this.kept = new Map();
  }

  key(id, ids = this.accountsOf(id)) {
    const scope = accountScope(ids);
    return scope ? id + '\0' + scope : id;
  }

  // Takes the ports in tabs.json (`saved`): the closed tabs' (`ports`, folder -> port) and the
  // open tabs' (`tabs`, [{ folder, port }]). A folder that is gone (`present(folder)` false)
  // loses its port. Returns the ports no tab keeps.
  /** @param {(folder: string) => boolean} [present] */
  load(saved, present = () => true) {
    const closed = saved.ports && typeof saved.ports === 'object' && !Array.isArray(saved.ports) ? Object.entries(saved.ports) : [];
    const scoped = Array.isArray(saved.accountPorts) ? saved.accountPorts : [];
    const open = [...scoped, ...(Array.isArray(saved.tabs) ? saved.tabs : [])]
      .map(entry => [entry?.folder, entry?.port, entry?.accountIds]);
    const gone = [];
    for (const [folder, port, ids] of [...closed, ...open]) {
      if (typeof folder !== 'string' || !isPort(port)) continue;
      const id = this.idOf(folder);
      const key = this.key(id, ids);
      if (!present(folder)) gone.push(port);
      // A port that two tabs had stays with the first: an older version gave a new tab any free
      // port, and that could be the one of a tab that was not running.
      else if (!this.kept.has(key) && !this.holds(port)) this.kept.set(key, { id, folder, port, accountIds: ids });
    }
    return [...new Set(gone)].filter((port) => !this.holds(port));
  }

  // The port the tab's code-server should listen on, or 0 for any.
  port(id) {
    return this.kept.get(this.key(id))?.port || 0;
  }

  // The ports the other tabs keep, which the tab's code-server must not take.
  reserved(id) {
    const key = this.key(id);
    return new Set([...this.kept].filter(([other]) => other !== key).map(([, entry]) => entry.port));
  }

  // The tab's code-server listens on `port` now: the tab keeps it, as the one used last. Returns
  // the port it kept before when it got another one (that one was taken), which no tab keeps now.
  use(id, folder, port) {
    const before = this.port(id);
    const key = this.key(id);
    this.kept.delete(key);
    for (const [other, entry] of this.kept) if (entry.port === port) this.kept.delete(other);
    this.kept.set(key, { id, folder, port, accountIds: this.accountsOf(id) });
    return before && before !== port ? [before] : [];
  }

  // The tab was closed: it keeps its port, as the one used last. Returns the ports of the closed
  // tabs beyond the limit, those used longest ago, which no tab keeps now.
  close(id, ids = undefined) {
    const key = this.key(id, ids);
    const entry = this.kept.get(key);
    if (entry) {
      this.kept.delete(key);
      this.kept.set(key, entry);
    }
    const closed = [...this.kept.keys()].filter((other) => !this.isOpen(other));
    return closed.slice(0, Math.max(0, closed.length - this.limit)).map((other) => {
      const { port } = this.kept.get(other);
      this.kept.delete(other);
      return port;
    });
  }

  // The tab's worktree was removed. Returns its port, which no tab keeps now.
  forget(id) {
    const ports = [];
    for (const [key, entry] of this.kept) {
      if (entry.id !== id) continue;
      this.kept.delete(key);
      ports.push(entry.port);
    }
    return ports;
  }

  // The closed tabs' ports for tabs.json (folder -> port), the one used longest ago first.
  closed() {
    return Object.fromEntries([...this.kept].filter(([key, e]) => !this.isOpen(key) && !accountScope(e.accountIds)).map(([, { folder, port }]) => [folder, port]));
  }

  closedAccounts() {
    return [...this.kept].filter(([key, e]) => !this.isOpen(key) && accountScope(e.accountIds))
      .map(([, { folder, port, accountIds }]) => ({ folder, port, accountIds }));
  }

  holds(port) {
    return [...this.kept.values()].some((entry) => entry.port === port);
  }
}

module.exports = { TabPorts, accountScope };
