// What a row of the conversation store may hold, for the store and the agents' rules for it.

// Most urgent first: a tab shows the first of these that one of its conversations is in.
const PRIORITY = ['waiting', 'error', 'working', 'done', 'idle'];
// The IDs a saved Claude session or Codex thread may have (Claude's are UUIDs).
const SAVED_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** @param {unknown} value @returns {value is string} */
function isSavedId(value) {
  return typeof value === 'string' && SAVED_ID.test(value);
}

module.exports = { PRIORITY, isSavedId };
