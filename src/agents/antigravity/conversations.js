const { isSavedId } = require('../../conversations/conversation-values');
const { AGENTS } = require('../agents');

const rowId = (tabId, threadId) => `antigravity:${tabId}:${threadId}`;

// In Google.google-antigravity 1.14.0, a new run can still carry the previous
// termination reason, and an idle executor can have a command running in the background.
function stateOf(input) {
  if (input.status === 3) return 'working';
  if (input.waiting) return 'waiting';
  if (input.status !== 1 || input.busy) return 'working';
  if (input.interrupted || input.reason === 2) return 'interrupted';
  if (input.reason === 1) return 'error';
  if (input.reason === 4) return 'done';
  return 'idle';
}

function handle(store, tabId, input) {
  if (!isSavedId(input?.threadId) || ![1, 2, 3, 4].includes(input.status)) return;
  const id = rowId(tabId, input.threadId);
  const state = stateOf(input);
  const previous = store.sessions.get(id);
  const active = state === 'working' || state === 'waiting';
  if (!active && !previous) return;
  const now = store.now();
  const session = previous ?? store.add(id, { tabId, provider: 'antigravity', threadId: input.threadId,
    conversation: true, procs: new Set(), state: 'idle', since: now, archived: false, unread: false });
  const renamed = typeof input.title === 'string' && session.customTitle !== input.title;
  if (renamed) session.customTitle = input.title;
  const nested = isSavedId(input.parentThreadId) && session.parentThreadId !== input.parentThreadId;
  if (nested) {
    session.subagent = true;
    session.parentThreadId = input.parentThreadId;
  }
  // Past conversations can be renamed, but only end a run we saw in progress.
  if (!active && session.state !== 'working' && session.state !== 'waiting') {
    if (renamed || nested) store.emit('change', tabId);
    return;
  }
  const requests = new Map();
  if (state === 'waiting' && Array.isArray(input.pending)) {
    for (const kind of input.pending.slice(0, 100)) {
      if (kind === 'question' || kind === 'approval') requests.set(requests.size, { id: requests.size, kind });
    }
  }
  if (!renamed && !nested && session.state === state && !input.submitted && session.requests?.size === requests.size &&
      [...requests].every(([id, request]) => session.requests.get(id)?.kind === request.kind)) return;
  session.requests = requests;
  store.observeFolder(session, input.cwd);
  if (input.submitted && !session.subagent) store.submitted(session, now, null, { cwd: input.cwd });
  if (active) {
    session.archived = false;
    session.unread = false;
    session.lastOutcome = null;
  } else if (state === 'done' || state === 'error') {
    store.recordOutcome(session, state === 'done' ? 'completed' : 'failed', now);
  }
  if (state === 'interrupted') store.interrupt(id, session);
  else if (session.state !== state) store.setState(id, session, state, now);
  store.emit('change', tabId);
}

function childFields({ threadId, parentThreadId }) {
  return isSavedId(parentThreadId) && parentThreadId !== threadId ? { subagent: true, parentThreadId } : {};
}

const conversations = {
  handle, rowId,
  conversationId: row => row.threadId,
  rowFields: session => ({ threadId: session.threadId, ...childFields(session),
    savedLabel: `${AGENTS.antigravity.short} · ${session.threadId.slice(-8)}` }),
  save: (_id, session) => ({ agent: 'antigravity', threadId: session.threadId, archived: session.archived, cwd: session.cwd,
    lastPromptAt: session.lastPromptAt, title: session.customTitle, ...childFields(session) }),
  restore: (tabId, item, text) => isSavedId(item.threadId) ? { id: rowId(tabId, item.threadId),
    fields: { threadId: item.threadId, customTitle: text('title'), ...childFields(item) } } : null,
};

module.exports = { conversations };
