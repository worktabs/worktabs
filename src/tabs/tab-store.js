// tabs.json: the open tabs, the port each tab last used (closed ones too, so a tab's VS Code
// workbench state survives), when each repository last had a tab open, and the width of the chat
// in each repository's primary.
const fs = require('fs');
const { randomUUID } = require('crypto');

// Keep the previous session readable until its replacement is complete.
async function replaceSession(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(temp, file);
  } catch (error) {
    if (error.code !== 'EEXIST') await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// Repositories whose last use is kept; older ones sort by name like those never opened.
const REPO_USED_LIMIT = 200;

// `lifecycle`: the TabLifecycle whose snapshot is kept. `chatWidths`: ChatWidths. `present`:
// whether a saved tab's folder is still there.
function createTabStore({ file, lifecycle, chatWidths, present, now = Date.now, write = replaceSession, onError = console.error }) {
  // When each repository last had a tab open (lowercase path -> ms): the side bar lists the
  // repositories without one most recent first.
  let repoUsed = new Map();

  function markRepoUsed(repo) {
    if (repo) repoUsed.set(repo.toLowerCase(), now());
  }

  // A tab's use counts for its repository; outside git, for its own folder, which is how the
  // side bar lists a ghq checkout of another version control system. Nothing while the
  // repository is still being looked up.
  function markTabUsed(tab) {
    if (tab.repo !== undefined) markRepoUsed(tab.repo || tab.folder);
  }

  // Capture each snapshot now. Only one writer may replace tabs.json at a time.
  let pending = Promise.resolve();
  function save() {
    // Direct saves from conversation timers and quit bypass lifecycle notifications.
    if (lifecycle.restoreIncomplete) return pending;
    const used = [...repoUsed].sort((a, b) => b[1] - a[1]).slice(0, REPO_USED_LIMIT);
    const data = {
      ...lifecycle.snapshot(),
      repoUsed: Object.fromEntries(used),
      chatWidths: chatWidths.toJSON(),
    };
    const text = `${JSON.stringify(data, null, 2)}\n`;
    pending = pending.then(() => write(file, text)).catch(onError);
    return pending;
  }

  // Reopens last session's tabs. Only the active one starts; the rest start when selected.
  function restore() {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    repoUsed = new Map(Object.entries(saved.repoUsed || {}).filter(([, at]) => Number.isFinite(at)));
    chatWidths.load(saved.chatWidths);
    lifecycle.restore(saved, present);
  }

  return { save, restore, markTabUsed, repoUsed: () => Object.fromEntries(repoUsed) };
}

module.exports = { REPO_USED_LIMIT, createTabStore };
