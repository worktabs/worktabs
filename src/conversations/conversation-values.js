// What a row of the conversation store may hold, for the store and the agents' rules for it.

// Most urgent first: a tab shows the first of these that one of its conversations is in.
const PRIORITY = ['waiting', 'error', 'working', 'done', 'idle'];
// The IDs a saved Claude session or Codex thread may have (Claude's are UUIDs).
const SAVED_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** @param {unknown} value @returns {value is string} */
function isSavedId(value) {
  return typeof value === 'string' && SAVED_ID.test(value);
}

// VS Code lowercases the Windows drive letter. Preserve the rest of the
// spelling, including case-sensitive directories.
function sameFolder(cwd, folder) {
  if (typeof folder !== 'string' || !folder) return false;
  if (cwd === folder) return true;
  return process.platform === 'win32' && typeof cwd === 'string' && /^[a-z]:\\/i.test(folder) &&
    cwd[0]?.toLowerCase() === folder[0].toLowerCase() && cwd.slice(1) === folder.slice(1);
}

module.exports = { PRIORITY, isSavedId, sameFolder };
