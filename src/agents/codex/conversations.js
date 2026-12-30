// Codex's rules for the conversation store (conversation-store.js). A thread is named by its tab
// and thread ID, since one app-server holds several.
const { codexActivity, codexProgress } = require('../../conversations/live-activity');
const { PRIORITY, isSavedId } = require('../../conversations/conversation-values');

const rowId = (tabId, threadId) => `codex:${tabId}:${threadId}`;

function codexRequests(input) {
  const requests = new Map();
  if (input.state !== 'waiting' || !Array.isArray(input.pending)) return requests;
  for (const request of input.pending) {
    if (!['question', 'approval'].includes(request?.kind)) continue;
    const id = typeof request.id === 'string' || Number.isSafeInteger(request.id) ? request.id : null;
    requests.set(JSON.stringify([id, request.kind]), { id, kind: request.kind });
  }
  return requests;
}

// What one of the app-server's events says of a thread. One app-server holds several threads at
// once. Unlike Claude, loading another thread must not release those already held by this process.
function handle(store, tabId, input, procId) {
  if (!procId || typeof input.threadId !== 'string' || !input.threadId) return;
  const id = rowId(tabId, input.threadId);
  const previous = store.sessions.get(id);
  // Stream fragments are evidence only for the existing owner and item.
  // They cannot claim the thread, change decisions or trigger a history save.
  if (input.type === 'codex-progress') {
    if (previous?.owner === procId) codexProgress(previous, input, store.now());
    return;
  }
  if (previous?.retiredOwners?.has(procId) && !input.ended) {
    // A new wrapper can reuse an exited PID. Only a fresh load with no live owner
    // can reattach it. A late status alone cannot take ownership.
    if (previous.owner || !input.loaded) return;
    previous.retiredOwners.delete(procId);
  }
  if (input.restoreFailed) {
    if (store.sessions.has(id)) store.emit('restore-failed', tabId, id);
    return;
  }
  if (input.ended) {
    if (input.reason === 'archived' || input.reason === 'deleted') {
      // These are persisted Codex operations, unlike closing a loaded thread or hiding a row.
      if (previous) store.timeline.forget(previous.seq);
      store.sessions.delete(id);
      for (const [holder, ids] of store.codexProcs) {
        ids.delete(id);
        if (!ids.size) store.codexProcs.delete(holder);
      }
      store.emit('change', tabId);
      return;
    }
    const ids = store.codexProcs.get(procId);
    ids?.delete(id);
    if (ids?.size === 0) store.codexProcs.delete(procId);
    if (store.drop(id, procId)) store.emit('change', tabId);
    return;
  }
  if (!PRIORITY.includes(input.state)) return;
  const turn = typeof input.turnId === 'string' ? input.turnId : null;
  if (previous?.retiredTurns?.has(turn)) return;
  if (previous?.owner === procId && previous.turnId && turn && previous.turnId !== turn && !input.started) return;
  if (turn && previous?.lastOutcome?.turnId === turn && (input.outcome || input.started)) return;
  const now = store.now();
  let session = previous;
  session ??= store.add(id, { tabId, provider: 'codex', threadId: input.threadId, state: 'idle', since: now, procs: new Set(), transcript: null, conversation: false, unread: false, archived: false });
  if (session.tabId !== tabId) return;
  if (!store.codexProcs.has(procId)) store.codexProcs.set(procId, new Set());
  store.codexProcs.get(procId).add(id);
  session.procs.add(procId);
  const newChat = !session.conversation && !(input.loaded && input.conversation);
  session.conversation ||= Boolean(input.conversation) || input.state !== 'idle';
  if (session.owner && session.owner !== procId && !input.started &&
    (input.loaded || !['working', 'waiting'].includes(input.state))) return;
  if (input.started && session.turnId && turn !== session.turnId) {
    (session.retiredTurns ??= new Set()).add(session.turnId);
  }
  store.claim(session, procId);
  // Preserve the first visible time when turn/started replaces work created by an active status.
  const pendingPromptAt = newChat && (input.started || !turn)
    ? Math.max(store.lastPromptAt + 1, now) : session.work?.pendingPromptAt;
  codexActivity(session, input, now, input.started && turn !== session.turnId);
  session.requests = codexRequests(input);
  store.observeFolder(session, input.cwd);
  if (Array.isArray(input.pulls)) store.linked(session, input.pulls);
  if (typeof input.title === 'string') {
    session.customTitle = input.title;
    if (input.verifiedTitle === true && input.cwd) session.verifiedTitle = input.title;
  }
  if (typeof input.prompt === 'string' && (input.promptSource !== 'preview' || !session.lastPrompt)) session.lastPrompt = input.prompt;
  if (typeof input.turnId === 'string') session.turnId = input.turnId;
  if (typeof input.ephemeral === 'boolean') session.ephemeral = input.ephemeral;
  if (typeof input.rollout === 'string' && !session.ephemeral) session.rollout = input.rollout;
  if (input.subagent === true) {
    session.subagent = true;
    session.unread = false;
    for (const key of ['parentThreadId', 'agentNickname', 'agentRole', 'agentPath']) {
      if (typeof input[key] === 'string' && input[key]) session[key] = input[key];
    }
  }
  if (input.submitted === true && !input.loaded && !session.subagent) store.submitted(session, now, turn, input);
  if (input.outcome === 'completed' && !input.loaded && !session.subagent) store.answered(session, turn, input.response, input.cwd);
  if (session.work && pendingPromptAt) {
    session.work.pendingPromptAt = session.lastPromptAt || session.subagent ? null : pendingPromptAt;
  }
  if (['completed', 'failed', 'interrupted'].includes(input.outcome)) {
    store.recordOutcome(session, input.outcome, now);
  }
  if (input.state !== session.state) {
    if (input.state === 'working' || input.state === 'waiting') session.archived = false;
    store.setState(id, session, input.state, now);
  }
  session.at = now;
  if (input.submitted && !input.loaded && !session.subagent) store.emit('submitted', tabId, id, procId, input.prompt);
  if (turn && !input.loaded && !session.subagent && input.outcome) {
    store.emit('assignment-end', tabId, id, procId, turn, input.outcome, input.report);
  }
  store.emit('change', tabId);
  return true;
}

// `cwd` is the folder of the last command, or the thread's before any. A thread only loaded or idle
// has not worked there just now.
function workFolders(input) {
  const live = !input.loaded && (['working', 'waiting'].includes(input.state) || Boolean(input.outcome));
  return live && typeof input.cwd === 'string' && input.cwd ? [input.cwd] : [];
}

// Only the process that holds a thread vouches for the rollout file it named.
function forgetProcess(session) {
  session.rollout = null;
}

function subagentFields(session) {
  return { subagent: true, parentThreadId: session.parentThreadId, agentNickname: session.agentNickname,
    agentRole: session.agentRole, agentPath: session.agentPath };
}

// A thread is addressed by its thread ID: its row's ID names the tab too.
const conversationId = (row) => row.threadId;

// The file Codex writes a thread to as it goes, which activity-recovery.js reads to see that a
// quiet turn still works.
const rolloutOf = (session) => session.rollout;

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

module.exports = { handle, forgetProcess, conversationId, rolloutOf, rowFields, save, restore, rowId, workFolders };
