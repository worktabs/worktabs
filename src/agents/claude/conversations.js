// Claude Code's rules for the conversation store (conversation-store.js). The store holds the rows
// and passes itself in: nothing is kept here.
const { claudeState, claudeChildren, childEnds, settleChildren, resetClaudeWork, endBackground, claudeBackground, resetBackground } = require('../../conversations/claude-events');
const { AGENT_ID, nameText, metaPath, toolNames, nameRecord, endStatus, trimRecords, recordDisplay, recordTimeline } = require('../../conversations/claude-subagents');
const { STALL_MS, claudeActivity, quietChildren } = require('../../conversations/live-activity');
const { WINDOW_MS } = require('../../conversations/activity-history');
const { isSavedId } = require('../../conversations/conversation-values');
const { pullLinks, earlierPullLinks } = require('./pull-links');
const { workFolders } = require('./work-folders');

function isConversation(input) {
  const event = input.hook_event_name;
  if (event === 'SessionStart') return input.source === 'resume';
  return !['SessionEnd', 'Notification'].includes(event);
}

// What one of Claude's hooks says of its conversation.
function handle(store, tabId, input, procId) {
  const id = input.session_id;
  if (!id) return;
  if (input.hook_event_name === 'SessionEnd') {
    if (procId && store.procs.get(procId) === id) store.procs.delete(procId);
    if (store.drop(id, procId)) store.emit('change', tabId);
    return;
  }
  // Ignore duplicate or late completions before associating a process or recreating a row.
  const previous = store.sessions.get(id);
  if (input.hook_event_name === 'SubagentStop' && !previous?.children?.has(input.agent_id)) return;
  if (input.agent_id && previous?.finishedChildren?.has(input.agent_id)) return;
  // A tool completion without a prompt ID can arrive after Stop.
  if (previous?.lastOutcome && !['working', 'waiting'].includes(previous.state) &&
    ['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'].includes(input.hook_event_name)) return;
  const start = ['SessionStart', 'UserPromptSubmit'].includes(input.hook_event_name);
  if (procId && previous?.retiredOwners?.has(procId) && !start) return;
  if (procId && previous?.owner && procId !== previous.owner && !start) return;
  const turn = typeof input.prompt_id === 'string' ? input.prompt_id : null;
  // A child may outlive the prompt which started it. Its completion still
  // belongs to the session, even after a new prompt supersedes its parent.
  if (turn && previous?.retiredTurns?.has(turn) && !previous.children?.has(input.agent_id)) return;
  if (turn && turn === previous?.lastOutcome?.turnId && !input.agent_id) return;
  if (!start && turn && previous?.turnId && turn !== previous.turnId && !input.agent_id) return;
  // A panel whose claude moves on to another conversation (/clear, say) no longer shows the
  // one before.
  const before = procId && store.procs.get(procId);
  if (before && before !== id) store.drop(before, procId);
  if (procId) store.procs.set(procId, id);

  const now = store.now();
  let session = previous;
  session ??= store.add(id, { tabId, provider: 'claude', state: 'idle', since: now, procs: new Set(), transcript: null, conversation: false, unread: false, archived: false });
  const moved = session.tabId !== tabId;
  if (moved) store.forgetTimeline(session);
  session.tabId = tabId;
  if (procId) {
    session.procs.add(procId);
    session.retiredOwners?.delete(procId);
    // Another claude took the session over: the subagents of the one before went with it.
    if (session.owner && procId !== session.owner) store.forgetSubagents(session);
    store.claim(session, procId);
  }
  store.observeFolder(session, input.cwd, moved);
  // A prompt alone may be the first hook we see for a resumed conversation.
  if (input.hook_event_name === 'SessionStart') {
    session.startedHere = !previous && !input.agent_id && input.source === 'startup' && !!session.cwd;
  }
  const submitted = input.hook_event_name === 'UserPromptSubmit' && !input.agent_id && (!turn || turn !== session.lastPromptId);
  if (submitted) {
    store.submitted(session, now, turn, input);
    session.lastPromptId = turn;
  }
  if (start && turn !== session.turnId) {
    if (session.turnId) (session.retiredTurns ??= new Set()).add(session.turnId);
    session.turnId = turn;
  }
  if (input.transcript_path && !input.agent_id) {
    if (session.transcript && session.transcript !== input.transcript_path) session.startedHere = false;
    session.transcript = input.transcript_path;
  }
  if (!session.conversation && isConversation(input)) {
    session.conversation = true;
    store.emit('observe-claude', session);
  }
  claudeBackground(session, input, now);
  claudeChildren(session, input, now);
  const state = claudeState(session, input);
  track(store, session, input, now);
  if (!input.agent_id && ['Stop', 'StopFailure', 'UserPromptSubmit'].includes(input.hook_event_name)) {
    session.parentEndedAt = input.hook_event_name === 'UserPromptSubmit' ? null : now;
  }
  claudeActivity(session, input, state, now);
  if (state && state !== session.state) {
    if ((state === 'working' || state === 'waiting') && !['working', 'waiting'].includes(session.state)) {
      // Watch for interruptions from here on, so an older one does not count.
      store.emit('observe-claude', session);
      // An archived conversation that works again (a prompt sent from the panel's history)
      // is back on the list.
      session.archived = false;
    }
    store.setState(id, session, state, now);
  } else if (moved && state) store.timeline.observe(session.seq, state, now);
  session.at = now;
  if (!input.agent_id && input.hook_event_name === 'Stop') store.answered(session, turn, input.last_assistant_message, input.cwd);
  if (submitted) store.emit('submitted', tabId, id, procId, input.prompt);
  if (turn && procId && !input.agent_id && ['Stop', 'StopFailure'].includes(input.hook_event_name)) {
    store.emit('assignment-end', tabId, id, procId, turn, input.hook_event_name === 'Stop' ? 'completed' : 'failed',
      input.last_assistant_message);
  }
  store.emit('change', tabId);
  return true;
}

// The claude that ran the conversation is gone, and its turn and background commands with it.
function forgetProcess(session) {
  session.startedHere = false;
  resetClaudeWork(session);
  resetBackground(session);
}

// A claude that lets go of a conversation has no more say in it unless it starts it again: a late
// hook of it would bring the row back to work.
function retireProcess(session, procId) {
  (session.retiredOwners ??= new Set()).add(procId);
}

// Claude reports no outcome of its own: the state its turn ends in says it. Going idle ends the
// turn's children and decisions.
function enterState(session, state) {
  if (state === 'idle') resetClaudeWork(session);
  if (state === 'done') return 'completed';
  if (state === 'error') return 'failed';
}

const transcript = {
  // The session's transcript is let go. What was written since the last read (the attachments
  // of the last turn, say) is read once more first (release-claude, claude-observer.js).
  release(store, session) {
    if (session.transcript) store.emit('release-claude', session, session.transcript);
  },

  // The observer supplies complete title records; the store owns navigation metadata.
  update(session, records) {
    for (const record of records) {
      if (record.type === 'custom-title' && record.customTitle) session.customTitle = record.customTitle;
      else if (record.type === 'ai-title' && record.aiTitle) session.aiTitle = record.aiTitle;
      else if (record.type === 'last-prompt' && record.lastPrompt) session.lastPrompt = record.lastPrompt;
    }
  },

  pulls: pullLinks,
  earlierPulls: earlierPullLinks,

  // The transcript reports background tasks that ended, with the status each ended in. A mid-turn
  // notification sends no hook, so this is the only end signal for it. A background subagent's
  // notification settles that child (#457). When it was the last child of a parent that already
  // finished, the conversation takes the parent's result, as the child's SubagentStop would have
  // done.
  endTasks(store, session, ends) {
    const background = endBackground(session, ends.map((end) => end.id));
    const children = settleChildren(session, ends);
    endSubagents(store, session, ends, store.now());
    // As claudeState would after the child's SubagentStop: its decisions went with it.
    const next = session.requests?.size ? 'waiting' : session.children?.size ? 'working' : session.parentState;
    if (children && next && next !== session.state && ['working', 'waiting'].includes(session.state)) {
      const id = [...store.sessions].find(([, s]) => s === session)?.[0];
      if (id) store.setState(id, session, next);
    }
    if (background || children) store.emit('change', session.tabId);
  },
};

// What a hook says of the session's subagents, for their rows in Activity (#486): a start
// (named by its type until a description is known), a description from the parent's Agent tool
// result, when each was last heard from, whether it waits for a decision, and a confirmed end.
function track(store, session, input, now) {
  const agent = typeof input.agent_id === 'string' && AGENT_ID.test(input.agent_id) ? input.agent_id : null;
  let records = session.subagents;
  if (input.hook_event_name === 'SubagentStart' && agent && session.children?.has(agent)) {
    records = session.subagents ??= new Map();
    let record = records.get(agent);
    if (!record) {
      record = { seq: ++store.subagentSeq, type: null, description: null, metaTries: 0,
        meta: metaPath(session.transcript || input.transcript_path, agent),
        start: now, seen: now, end: null, status: null, state: null, changed: now, dismissed: false };
      records.set(agent, record);
      for (const old of trimRecords(records)) store.subagentTimeline.forget(old.seq);
    } else if (record.end !== null) {
      // A resumed subagent runs again under its ID.
      Object.assign(record, { end: null, status: null, state: null });
    }
    nameRecord(record, { type: nameText(input.agent_type) });
  }
  if (!records) return;
  const named = toolNames(input);
  if (named) nameRecord(records.get(named.id), named);
  const record = agent && records.get(agent);
  if (record && record.end === null) {
    record.seen = now;
    record.dismissed = false;
  }
  const ends = childEnds(input);
  if (input.hook_event_name === 'SubagentStop' && agent) ends.push({ id: agent, status: 'completed' });
  endSubagents(store, session, ends, now);
  for (const [id, child] of records) {
    if (child.end !== null || !session.children?.has(id)) continue;
    const state = [...(session.requests?.values() || [])].some((request) => request.agent === id) ? 'waiting' : 'working';
    if (child.state === state) continue;
    child.state = state;
    child.changed = now;
    store.subagentTimeline.observe(child.seq, state, now);
  }
}

// Ends of subagents that a record confirmed, once the store no longer counts them as running.
/** @param {{ id: string, status: string }[]} ends */
function endSubagents(store, session, ends, now) {
  for (const { id, status } of ends) {
    const record = session.subagents?.get(id);
    if (!record || record.end !== null || session.children?.has(id)) continue;
    record.end = now;
    record.status = endStatus(status);
    record.dismissed = false;
    store.subagentTimeline.observe(record.seq, record.status === 'completed' ? 'done' : record.status === 'failed' ? 'error' : 'idle', now);
  }
}

// When a child was last heard from: by its own hooks, or by transcript records with its agentId
// (activity-recovery.js), which the side bar counts too. Kept in the record, which outlives the
// store's count of running children.
function heardFrom(session, id, record) {
  const seen = session.childSeen?.get(id);
  if (record.end === null && Number.isFinite(seen) && seen > record.seen) {
    record.seen = seen;
    // Heard from again: shown again if dismissed, as in the side bar.
    record.dismissed = false;
  }
  return record.seen;
}

// Names from Claude's own record of a subagent (its meta file, read by claude-observer.js).
// Returns whether a name changed.
function name(session, id, names) {
  return nameRecord(session.subagents?.get(id), names);
}

// The session's subagents as Activity's rows show them, in the order they started. Dismissed
// ones are left out, as in the side bar. Records whose intervals have left the longest period
// are dropped.
function rows(store, session, now) {
  const list = [];
  for (const [id, record] of session.subagents || []) {
    heardFrom(session, id, record);
    const running = record.end === null && !!session.children?.has(id);
    if (!running && (record.end ?? record.seen) < now - WINDOW_MS) {
      store.subagentTimeline.forget(record.seq);
      session.subagents.delete(id);
      continue;
    }
    if (record.dismissed) continue;
    const requests = [...(session.requests?.values() || [])].filter((request) => request.agent === id);
    const items = [...(session.work?.items.values() || [])].filter((item) => item.agent === id);
    const display = recordDisplay(record, {
      running, kind: items.at(-1)?.kind, waitingSince: record.changed,
      approvals: requests.filter((request) => request.kind === 'approval').length,
      questions: requests.filter((request) => request.kind === 'question').length,
    }, now, STALL_MS);
    list.push({ seq: record.seq, type: record.type, description: record.description, display,
      timeline: recordTimeline(store.subagentTimeline.read(record.seq, now), display) });
  }
  return list;
}

// Hides the indicators of the children nobody has heard from for the stall window (#457). It
// stops nothing, settles nothing and keeps the stop warnings: the session still works. A child
// heard from again is shown again (claudeChildren). Returns true when any was hidden.
function dismissQuiet(store, session) {
  const now = store.now();
  const quiet = quietChildren(session, now);
  // Activity's rows of subagents not confirmed to end go too (#486), including those no longer
  // counted as running after an interruption.
  const unconfirmed = [...(session.subagents || [])].filter(([id, record]) => record.end === null && !record.dismissed &&
    (!session.children?.has(id) || now - heardFrom(session, id, record) >= STALL_MS));
  if (!quiet.length && !unconfirmed.length) return false;
  for (const child of quiet) (session.dismissedChildren ??= new Set()).add(child);
  for (const [, record] of unconfirmed) record.dismissed = true;
  store.emit('change', session.tabId);
  return true;
}

// Hides one Activity row of a subagent not confirmed to end, by its record's `seq` (#504). After
// an interruption its parent offers no dismissal in the side bar. Like dismissQuiet it stops,
// settles and counts nothing, and a child heard from again shows again. Its siblings keep their
// rows. Returns true when the row was hidden.
function dismiss(store, session, seq) {
  const now = store.now();
  for (const [id, record] of session.subagents || []) {
    if (record.seq !== seq) continue;
    // Only a row that shows "not confirmed to end" (recordDisplay's quiet state).
    if (record.end !== null || record.dismissed) return false;
    if (session.children?.has(id) && now - heardFrom(session, id, record) < STALL_MS) return false;
    record.dismissed = true;
    store.emit('change', session.tabId);
    return true;
  }
  return false;
}

// The row tabs.json keeps for a session (store.history). The two titles stay apart, so that a
// title given by hand still beats a newer AI one.
function save(id, session) {
  return { agent: 'claude', sessionId: id, title: session.customTitle || null, aiTitle: session.aiTitle || null,
    ...(session.lastPromptAt ? { lastPromptAt: session.lastPromptAt } : {}),
    cwd: session.cwd || null, archived: session.archived };
}

// A saved row's ID and what it adds to a restored row, or null when its ID cannot be read. A
// session is one tab's at a time (the last tab whose claude ran it), so its ID names no tab.
function restore(_tabId, item, text) {
  if (!isSavedId(item.sessionId)) return null;
  return { id: item.sessionId, fields: { customTitle: text('title'), aiTitle: text('aiTitle') } };
}

module.exports = {
  handle, forgetProcess, retireProcess, enterState, transcript,
  subagents: { name, rows, dismissQuiet, dismiss },
  save, restore, workFolders,
};
