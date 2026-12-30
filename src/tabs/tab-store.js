// tabs.json: the open tabs, the port each tab last used (closed ones too, so a tab's VS Code
// workbench state survives), when each repository was last used and last prompted,
// the widths of the chat and the side bar that the tabs share, and whether Chat, Review or Code is
// chosen.
const fs = require('fs');
const { setTimeout: delay } = require('node:timers/promises');
const { replaceFile } = require('../replace-file');
const { VIEWS } = require('../views');

// Repositories whose times are kept, for each kind; older ones sort by name like those never opened.
const REPO_USED_LIMIT = 200;

// How long to wait (ms) before each further try to read the file. The window waits too: about 1.3 s in all.
const READ_WAITS = [10, 20, 40, 80, 160, 320, 640];

// `lifecycle`: the TabLifecycle whose snapshot is kept. `panelWidths`: createPanelWidths().
// `present`: whether a saved tab's folder is still there.
function createTabStore({ file, lifecycle, panelWidths, present, write = replaceFile, onError = console.error, wait = delay }) {
  // When the user last used each repository, and last prompted in it (lowercase path -> ms): the
  // New chat picker lists the recent ones first. Kept here as conversation rows go with their tab.
  let repoUsed = new Map();
  let repoPrompted = new Map();

  // Chat, Review or Code in the header, one choice for all tabs (immersive-chat.js).
  let view = 'code';

  function chooseView(next) {
    view = next;
    return save();
  }

  // A tab counts for the repository the side bar groups it under (view-state.js); outside git,
  // for its own folder, which is how the side bar lists a ghq checkout of another version control
  // system. Nothing while the repository is still being looked up.
  function mark(times, tab, at) {
    const repo = tab.sidebarRepo ?? tab.repo;
    if (!at || repo === undefined) return;
    const key = (repo || tab.folder).toLowerCase();
    times.set(key, Math.max(times.get(key) || 0, at));
  }

  // `tab.usedAt`: when the user last opened, activated or closed it (tab-lifecycle.js); unset for
  // a tab restored in the background.
  function markTabUsed(tab) {
    mark(repoUsed, tab, tab.usedAt);
  }

  function markTabPrompted(tab, at) {
    mark(repoPrompted, tab, at);
  }

  const latest = (times) => Object.fromEntries([...times].sort((a, b) => b[1] - a[1]).slice(0, REPO_USED_LIMIT));
  const savedTimes = (saved) => new Map(Object.entries(saved || {}).filter(([, at]) => Number.isFinite(at)));

  // Capture each snapshot now. Only one writer may replace tabs.json at a time.
  let pending = Promise.resolve();
  function save() {
    // Direct saves from conversation timers and quit bypass lifecycle notifications.
    if (lifecycle.restoreIncomplete || unreadable) return pending;
    const data = {
      ...lifecycle.snapshot(),
      repoUsed: latest(repoUsed),
      repoPrompted: latest(repoPrompted),
      panelWidths: panelWidths.toJSON(),
      view,
    };
    const text = `${JSON.stringify(data, null, 2)}\n`;
    pending = pending.then(() => write(file, text)).catch(onError);
    return pending;
  }

  // The window needs its starting width before it is shown. Opening tabs still
  // waits until the window's pages are attached and the first agent is chosen.
  let session;
  // The file could not be read, but may hold saved tabs. Nothing is saved then, so that the next
  // start can still find them (#771).
  let unreadable = false;

  // null: there is no file, as on the first start, or it stayed refused (`unreadable`).
  async function readText() {
    unreadable = false;
    for (const ms of [0, ...READ_WAITS]) {
      if (ms) await wait(ms);
      try {
        const text = fs.readFileSync(file, 'utf8');
        unreadable = false;
        return text;
      } catch (error) {
        // A file that was refused before may be missing because it is being replaced.
        if (error.code === 'ENOENT' && !unreadable) return null;
        unreadable = true;
      }
    }
    return null;
  }

  async function readSession() {
    const text = await readText();
    try {
      session = JSON.parse(text);
    } catch {
      session = null;
    }
    view = VIEWS.includes(session?.view) ? session.view : 'code';
  }

  function restore() {
    // Starting empty would let the next save replace the list.
    if (session === undefined) throw new Error('tabs.json has not been read yet');
    const saved = session;
    session = undefined;
    if (!saved) return;
    repoUsed = savedTimes(saved.repoUsed);
    repoPrompted = savedTimes(saved.repoPrompted);
    panelWidths.load(saved.panelWidths, saved.chatWidths);
    lifecycle.restore(saved, present);
  }

  return {
    save, readSession, restore, markTabUsed, markTabPrompted, chooseView, view: () => view,
    unreadable: () => unreadable,
    repoUsed: () => Object.fromEntries(repoUsed), repoPrompted: () => Object.fromEntries(repoPrompted),
  };
}

module.exports = { REPO_USED_LIMIT, createTabStore };
