// Codex's rules for the conversation store (conversation-store.js). A thread is named by its tab
// and thread ID, since one app-server holds several.
const { isSavedId } = require('../../conversations/conversation-values');

const rowId = (tabId, threadId) => `codex:${tabId}:${threadId}`;

// Only the process that holds a thread vouches for the rollout file it named.
function forgetProcess(session) {
  session.rollout = null;
}

function subagentFields(session) {
  return { subagent: true, parentThreadId: session.parentThreadId, agentNickname: session.agentNickname,
    agentRole: session.agentRole, agentPath: session.agentPath };
}

// What a thread's row has beyond any conversation's (store.conversations).
function rowFields(session) {
  return { threadId: session.threadId, turnId: session.turnId || null,
    ...(session.subagent ? subagentFields(session) : {}),
    ...(session.ephemeral ? { ephemeral: true } : {}) };
}

// The row tabs.json keeps for a thread (store.history).
function save(_id, session) {
  return { agent: 'codex', threadId: session.threadId, turnId: session.turnId || null,
    ...(session.lastPromptAt ? { lastPromptAt: session.lastPromptAt } : {}),
    title: session.customTitle || null, cwd: session.cwd || null, archived: session.archived,
    ...(session.subagent ? subagentFields(session) : {}) };
}

// A saved row's ID and what it adds to a restored row, or null when its ID cannot be read.
function restore(tabId, item, text) {
  if (!isSavedId(item.threadId)) return null;
  return { id: rowId(tabId, item.threadId), fields: { threadId: item.threadId, turnId: text('turnId'),
    ...(item.subagent === true ? { subagent: true, parentThreadId: text('parentThreadId'),
      agentNickname: text('agentNickname'), agentRole: text('agentRole'), agentPath: text('agentPath') } : {}),
    customTitle: text('title') } };
}

module.exports = { forgetProcess, rowFields, save, restore };
