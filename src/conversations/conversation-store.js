// Conversation state and provider ownership, without timers, files, or process probes.
const { EventEmitter } = require('events');
const { STALL_MS, claudeActivity, codexActivity, codexProgress, describeActivity, estimate, childView, quietChildren, settledParent } = require('./live-activity');
const { nestConversations } = require('../sidebar/model');
const { AGENTS } = require('../agents/agents');
const { ActivityHistory } = require('./activity-history');
const PRIORITY = ['waiting', 'error', 'working', 'done', 'idle'];
// The IDs a saved Claude session or Codex thread may have (Claude's are UUIDs).
const SAVED_ID = /^[A-Za-z0-9_-]{1,200}$/;

const { nextState, claudeState, claudeChildren, childEnds, settleChildren, resetClaudeWork, endBackground, claudeBackground, resetBackground } = require('./claude-events');
const { AGENT_ID, nameText, metaPath, toolNames, nameRecord, endStatus, trimRecords, recordDisplay, recordTimeline } = require('./claude-subagents');
const { WINDOW_MS } = require('./activity-history');

// The existing badges show done/error even after work stops. Callers deciding
// whether work is live also need the explicit outcome, independently of unread.
function activitySnapshot(session) {
  return {
    agent: session.provider,
    threadId: session.threadId || null,
    turnId: session.turnId || null,
    owner: session.owner || null,
    activity: describeActivity(session),
    currentState: ['working', 'waiting'].includes(session.state) ? session.state : 'idle',
    lastOutcome: session.lastOutcome ? { ...session.lastOutcome } : null,
    pendingRequests: [...(session.requests?.values() || [])].map(({ id, kind }) => ({ id, kind })),
  };
}

// Project onto a small set of UI fields. Provider IDs, tool arguments and
// individual requests stay out of summaries. Commands still use the store.
function displayActivity(session, now) {
  const work = describeActivity(session);
  const signal = estimate(session, now);
  const requests = [...(session.requests?.values() || [])];
  const children = childView(session, now);
  const kids = { children: children.active, quietChildren: children.quiet, hiddenChildren: children.hidden, failedChildren: children.failed };
  const common = { background: session.background?.size || 0, outcome: session.lastOutcome?.status, outcomeAt: session.lastOutcome?.at, unread: session.unread };
  if (settledParent(session, children)) {
    // The parent's own result, with what is not known about its children beside it.
    return {
      state: session.parentState, since: session.parentEndedAt ?? session.since, kind: undefined,
      progress: children.heard || null, possibleStall: false, approvals: 0, questions: 0, ...kids, settled: true, ...common,
    };
  }
  const state = session.state === 'done' && !session.unread ? 'idle' : session.state;
  return {
    state, since: session.since, kind: work?.kind,
    progress: work ? Math.max(work.lastProgressAt, signal?.observedAt ?? 0) : null,
    possibleStall: !!signal?.possibleStall,
    approvals: requests.filter((r) => r.kind === 'approval').length,
    questions: requests.filter((r) => r.kind === 'question').length,
    ...kids, settled: false, ...common,
  };
}

// The state the session's badges show: a parent that works only for children nobody has heard
// from shows its own result (displayActivity).
function shownState(session, now) {
  return settledParent(session, childView(session, now)) ? session.parentState : session.state;
}

function recordOutcome(session, status, now) {
  session.lastOutcome = { status, turnId: session.turnId || null, at: now };
}

function claim(session, procId) {
  if (session.owner && procId !== session.owner) {
    (session.retiredOwners ??= new Set()).add(session.owner);
    session.work = null;
    session.rollout = null;
    if (session.provider !== 'codex') {
      resetClaudeWork(session);
      resetBackground(session);
    }
  }
  session.owner = procId;
}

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

function isConversation(input) {
  const event = input.hook_event_name;
  if (event === 'SessionStart') return input.source === 'resume';
  return !['SessionEnd', 'Notification'].includes(event);
}

function titleOf(session) {
  return session.customTitle || session.aiTitle || null;
}

function nextConversation(list, lastId) {
  if (!list.length) return null;
  const at = list.findIndex((conversation) => conversation.id === lastId);
  return list[(at + 1) % list.length];
}

class ConversationStore extends EventEmitter {
  constructor({ now = () => Date.now() } = {}) {
    super();
    this.now = now;
    // sessionId -> { tabId, state, since, procs, transcript, conversation,
    //                seq, aiTitle, customTitle, lastPrompt, unread, archived, at, cwd }
    this.sessions = new Map();
    this.procs = new Map(); // procId -> the sessionId it runs now
    this.codexProcs = new Map(); // app-server procId -> all the threads it holds
    this.seq = 0;
    this.lastPromptAt = 0;
    this.timeline = new ActivityHistory();
    // Claude subagents' intervals, by their record's `seq` (claude-subagents.js). Apart from the
    // rows', so a burst of children cannot push a conversation's own intervals out.
    this.subagentTimeline = new ActivityHistory();
    this.subagentSeq = 0;
    // The intervals a row had before a restart (ActivityLog.recall), if they are kept.
    /** @type {((id: string) => { spans: { state: string, start: number, end: number }[], completedAt: number | null } | null) | null} */
    this.recall = null;
  }

  // A new row takes back the Activity intervals its conversation had before the restart.
  restoreTimeline(id, session) {
    if (this.recall) this.timeline.restore(session.seq, this.recall(id), this.now());
  }

  // Two provider hooks can arrive in the same millisecond. Keep their order
  // across tabs and restarts without persisting the prompt itself.
  submitted(session, now) {
    this.lastPromptAt = Math.max(this.lastPromptAt + 1, now);
    session.lastPromptAt = this.lastPromptAt;
  }

  handle(tabId, input, procId = null) {
    const id = input.session_id;
    if (!id) return;
    if (input.hook_event_name === 'SessionEnd') {
      if (procId && this.procs.get(procId) === id) this.procs.delete(procId);
      if (this.drop(id, procId)) this.emit('change', tabId);
      return;
    }
    // Ignore duplicate or late completions before associating a process or recreating a row.
    const previous = this.sessions.get(id);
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
    const before = procId && this.procs.get(procId);
    if (before && before !== id) this.drop(before, procId);
    if (procId) this.procs.set(procId, id);

    const now = this.now();
    let session = previous;
    if (!session) {
      session = { tabId, provider: 'claude', state: 'idle', since: now, procs: new Set(), transcript: null, conversation: false, seq: ++this.seq, unread: false, archived: false };
      this.sessions.set(id, session);
      this.restoreTimeline(id, session);
    }
    const moved = session.tabId !== tabId;
    if (moved) this.forgetTimeline(session);
    session.tabId = tabId;
    if (procId) {
      session.procs.add(procId);
      session.retiredOwners?.delete(procId);
      // Another claude took the session over: the subagents of the one before went with it.
      if (session.owner && procId !== session.owner) this.forgetSubagents(session);
      claim(session, procId);
    }
    const submitted = input.hook_event_name === 'UserPromptSubmit' && !input.agent_id && (!turn || turn !== session.lastPromptId);
    if (submitted) {
      this.submitted(session, now);
      session.lastPromptId = turn;
    }
    if (start && turn !== session.turnId) {
      if (session.turnId) (session.retiredTurns ??= new Set()).add(session.turnId);
      session.turnId = turn;
    }
    if (input.transcript_path && !input.agent_id) session.transcript = input.transcript_path;
    // Where Claude works now: it follows a move into another worktree, while the panel stays
    // in the tab's VS Code.
    if (typeof input.cwd === 'string') session.cwd = input.cwd;
    if (!session.conversation && isConversation(input)) {
      session.conversation = true;
      this.emit('observe-claude', session);
    }
    claudeBackground(session, input);
    claudeChildren(session, input, now);
    const state = claudeState(session, input);
    this.trackSubagents(session, input, now);
    if (!input.agent_id && ['Stop', 'StopFailure', 'UserPromptSubmit'].includes(input.hook_event_name)) {
      session.parentEndedAt = input.hook_event_name === 'UserPromptSubmit' ? null : now;
    }
    claudeActivity(session, input, state, now);
    if (state && state !== session.state) {
      if ((state === 'working' || state === 'waiting') && !['working', 'waiting'].includes(session.state)) {
        // Watch for interruptions from here on, so an older one does not count.
        this.emit('observe-claude', session);
        // An archived conversation that works again (a prompt sent from the panel's history)
        // is back on the list.
        session.archived = false;
      }
      this.setState(id, session, state, now);
    } else if (moved && state) this.timeline.observe(session.seq, state, now);
    session.at = now;
    if (submitted) this.emit('submitted', tabId, id, procId, input.prompt);
    if (turn && procId && !input.agent_id && ['Stop', 'StopFailure'].includes(input.hook_event_name)) {
      this.emit('assignment-end', tabId, id, procId, turn, input.hook_event_name === 'Stop' ? 'completed' : 'failed',
        input.last_assistant_message);
    }
    this.emit('change', tabId);
  }

  // A row's intervals and those of its Claude subagents are let go together.
  forgetTimeline(session) {
    this.timeline.forget(session.seq);
    this.forgetSubagents(session);
  }

  forgetSubagents(session) {
    for (const record of session.subagents?.values() || []) this.subagentTimeline.forget(record.seq);
    session.subagents = null;
  }

  // What a hook says of the session's subagents, for their rows in Activity (#486): a start
  // (named by its type until a description is known), a description from the parent's Agent tool
  // result, when each was last heard from, whether it waits for a decision, and a confirmed end.
  trackSubagents(session, input, now) {
    if (session.provider === 'codex') return;
    const agent = typeof input.agent_id === 'string' && AGENT_ID.test(input.agent_id) ? input.agent_id : null;
    let records = session.subagents;
    if (input.hook_event_name === 'SubagentStart' && agent && session.children?.has(agent)) {
      records = session.subagents ??= new Map();
      let record = records.get(agent);
      if (!record) {
        record = { seq: ++this.subagentSeq, type: null, description: null, metaTries: 0,
          meta: metaPath(session.transcript || input.transcript_path, agent),
          start: now, seen: now, end: null, status: null, state: null, changed: now, dismissed: false };
        records.set(agent, record);
        for (const old of trimRecords(records)) this.subagentTimeline.forget(old.seq);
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
    this.endSubagents(session, ends, now);
    for (const [id, child] of records) {
      if (child.end !== null || !session.children?.has(id)) continue;
      const state = [...(session.requests?.values() || [])].some((request) => request.agent === id) ? 'waiting' : 'working';
      if (child.state === state) continue;
      child.state = state;
      child.changed = now;
      this.subagentTimeline.observe(child.seq, state, now);
    }
  }

  // Ends of subagents that a record confirmed, once the store no longer counts them as running.
  /** @param {{ id: string, status: string }[]} ends */
  endSubagents(session, ends, now) {
    for (const { id, status } of ends) {
      const record = session.subagents?.get(id);
      if (!record || record.end !== null || session.children?.has(id)) continue;
      record.end = now;
      record.status = endStatus(status);
      record.dismissed = false;
      this.subagentTimeline.observe(record.seq, record.status === 'completed' ? 'done' : record.status === 'failed' ? 'error' : 'idle', now);
    }
  }

  // When a child was last heard from: by its own hooks, or by transcript records with its agentId
  // (activity-recovery.js), which the side bar counts too. Kept in the record, which outlives the
  // store's count of running children.
  heardFrom(session, id, record) {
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
  nameSubagent(session, id, names) {
    return nameRecord(session.subagents?.get(id), names);
  }

  // The Claude session's subagents as Activity's rows show them, in the order they started.
  // Dismissed ones are left out, as in the side bar. Records whose intervals have left the
  // longest period are dropped.
  subagentRows(session, now) {
    const rows = [];
    for (const [id, record] of session.subagents || []) {
      this.heardFrom(session, id, record);
      const running = record.end === null && !!session.children?.has(id);
      if (!running && (record.end ?? record.seen) < now - WINDOW_MS) {
        this.subagentTimeline.forget(record.seq);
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
      rows.push({ seq: record.seq, type: record.type, description: record.description, display,
        timeline: recordTimeline(this.subagentTimeline.read(record.seq, now), display) });
    }
    return rows;
  }

  // Moves a session into a state, which it has been in since `now`.
  setState(id, session, state, now = this.now()) {
    if (session.provider !== 'codex') {
      if (state === 'idle') resetClaudeWork(session);
      if (state === 'done' || state === 'error') recordOutcome(session, state === 'done' ? 'completed' : 'failed', now);
    }
    if (!['working', 'waiting'].includes(state)) session.work = null;
    session.state = state;
    session.since = now;
    session.unobserved = false;
    if (!session.archived) this.timeline.observe(session.seq, state, now);
    this.emit('state', session.tabId, id, state);
  }

  interrupt(id, session) {
    recordOutcome(session, 'interrupted', this.now());
    this.setState(id, session, 'idle');
  }

  // One Codex app-server holds several threads at once. Unlike Claude, loading another thread
  // must not release those already held by this process.
  handleCodex(tabId, input, procId) {
    if (!procId || typeof input.threadId !== 'string' || !input.threadId) return;
    const id = `codex:${tabId}:${input.threadId}`;
    const previous = this.sessions.get(id);
    // Stream fragments are evidence only for the existing owner and item.
    // They cannot claim the thread, change decisions or trigger a history save.
    if (input.type === 'codex-progress') {
      if (previous?.owner === procId) codexProgress(previous, input, this.now());
      return;
    }
    if (previous?.retiredOwners?.has(procId) && !input.ended) {
      // A new wrapper can reuse an exited PID. Only a fresh load with no live owner
      // can reattach it. A late status alone cannot take ownership.
      if (previous.owner || !input.loaded) return;
      previous.retiredOwners.delete(procId);
    }
    if (input.restoreFailed) {
      if (this.sessions.has(id)) this.emit('restore-failed', tabId, id);
      return;
    }
    if (input.ended) {
      if (input.reason === 'archived' || input.reason === 'deleted') {
        // These are persisted Codex operations, unlike closing a loaded thread or hiding a row.
        if (previous) this.timeline.forget(previous.seq);
        this.sessions.delete(id);
        for (const [holder, ids] of this.codexProcs) {
          ids.delete(id);
          if (!ids.size) this.codexProcs.delete(holder);
        }
        this.emit('change', tabId);
        return;
      }
      const ids = this.codexProcs.get(procId);
      ids?.delete(id);
      if (ids?.size === 0) this.codexProcs.delete(procId);
      if (this.drop(id, procId)) this.emit('change', tabId);
      return;
    }
    if (!PRIORITY.includes(input.state)) return;
    const turn = typeof input.turnId === 'string' ? input.turnId : null;
    if (previous?.retiredTurns?.has(turn)) return;
    if (previous?.owner === procId && previous.turnId && turn && previous.turnId !== turn && !input.started) return;
    if (turn && previous?.lastOutcome?.turnId === turn && (input.outcome || input.started)) return;
    const now = this.now();
    let session = previous;
    if (!session) {
      session = { tabId, provider: 'codex', threadId: input.threadId, state: 'idle', since: now, procs: new Set(), transcript: null, conversation: false, seq: ++this.seq, unread: false, archived: false };
      this.sessions.set(id, session);
      this.restoreTimeline(id, session);
    }
    if (session.tabId !== tabId) return;
    if (!this.codexProcs.has(procId)) this.codexProcs.set(procId, new Set());
    this.codexProcs.get(procId).add(id);
    session.procs.add(procId);
    const newChat = !session.conversation && !(input.loaded && input.conversation);
    session.conversation ||= Boolean(input.conversation) || input.state !== 'idle';
    if (session.owner && session.owner !== procId && !input.started &&
      (input.loaded || !['working', 'waiting'].includes(input.state))) return;
    if (input.started && session.turnId && turn !== session.turnId) {
      (session.retiredTurns ??= new Set()).add(session.turnId);
    }
    claim(session, procId);
    // Preserve the first visible time when turn/started replaces work created by an active status.
    const pendingPromptAt = newChat && (input.started || !turn)
      ? Math.max(this.lastPromptAt + 1, now) : session.work?.pendingPromptAt;
    codexActivity(session, input, now, input.started && turn !== session.turnId);
    session.requests = codexRequests(input);
    if (typeof input.title === 'string') session.customTitle = input.title;
    if (typeof input.prompt === 'string' && (input.promptSource !== 'preview' || !session.lastPrompt)) session.lastPrompt = input.prompt;
    if (typeof input.cwd === 'string') session.cwd = input.cwd;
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
    if (input.submitted === true && !input.loaded && !session.subagent) this.submitted(session, now);
    if (session.work && pendingPromptAt) {
      session.work.pendingPromptAt = session.lastPromptAt || session.subagent ? null : pendingPromptAt;
    }
    if (['completed', 'failed', 'interrupted'].includes(input.outcome)) {
      recordOutcome(session, input.outcome, now);
    }
    if (input.state !== session.state) {
      if (input.state === 'working' || input.state === 'waiting') session.archived = false;
      this.setState(id, session, input.state, now);
    }
    session.at = now;
    if (input.submitted && !input.loaded && !session.subagent) this.emit('submitted', tabId, id, procId, input.prompt);
    if (turn && !input.loaded && !session.subagent && input.outcome) {
      this.emit('assignment-end', tabId, id, procId, turn, input.outcome, input.report);
    }
    this.emit('change', tabId);
  }

  // Takes a process off a session. Without a process id, or when no process holds the
  // session any more, the session ends. Returns true when it ended.
  drop(sessionId, procId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (procId) {
      session.procs.delete(procId);
      if (session.provider !== 'codex') (session.retiredOwners ??= new Set()).add(procId);
    }
    if (session.procs.size && session.owner !== procId) return false;
    if (this.resumable(session)) {
      // An ended claude or a closed app-server deletes neither the stored conversation nor the
      // persisted thread. Keep a row that resumes it when clicked.
      this.rest(session);
      return true;
    }
    this.release(session);
    this.forgetTimeline(session);
    this.sessions.delete(sessionId);
    return true;
  }

  // Whether a session keeps a row once nothing runs it: a conversation that its agent stores
  // (a Claude session, a Codex thread that is not ephemeral).
  resumable(session) {
    return session.conversation && !session.ephemeral;
  }

  // An idle row with nothing running it, which carries no busy state or unread result into the
  // next process. Its transcript is not read until a hook names it again: nothing writes to it,
  // and reading one in WSL would wake the distribution.
  rest(session) {
    this.release(session);
    if (session.provider !== 'codex') {
      resetClaudeWork(session);
      resetBackground(session);
      // Its subagents went with the process.
      this.forgetSubagents(session);
    }
    session.requests = null;
    session.work = null;
    session.rollout = null;
    session.owner = null;
    session.state = 'idle';
    session.since = this.now();
    // Nothing reports this row's state until a hook or the extension names it again.
    session.unobserved = true;
    this.timeline.observe(session.seq, 'idle', session.since);
    session.unread = false;
    session.transcript = null;
  }

  // The session's transcript is let go. What was written since the last read (the attachments
  // of the last turn, say) is read once more first (release-claude, claude-observer.js).
  release(session) {
    if (session.transcript && session.provider !== 'codex') this.emit('release-claude', session, session.transcript);
  }

  // A wrapper process ended. Returns the tab whose conversations ended with it, if any.
  procEnded(procId) {
    const codex = this.codexProcs.get(procId);
    if (codex) {
      this.codexProcs.delete(procId);
      let tabId;
      for (const id of codex) {
        const session = this.sessions.get(id);
        if (session) (session.retiredOwners ??= new Set()).add(procId);
        if (this.drop(id, procId)) tabId = session?.tabId;
      }
      return tabId;
    }
    const sessionId = this.procs.get(procId);
    if (!sessionId) return undefined;
    this.procs.delete(procId);
    const tabId = this.sessions.get(sessionId)?.tabId;
    return this.drop(sessionId, procId) ? tabId : undefined;
  }

  // A claude process that poll cannot see ended: one in WSL, which the distribution's agent
  // watches.
  endProc(procId) {
    const tabId = this.procEnded(procId);
    if (tabId) this.emit('change', tabId);
  }


  // The transcript reports background tasks that ended (claude-observer.js). A mid-turn
  // notification sends no hook, so this is the only end signal for it.
  endBackground(session, ids) {
    this.endTasks(session, ids.map((id) => ({ id, status: 'completed' })));
  }

  // The same for tasks with the status each ended in. A background subagent's notification
  // settles that child (#457). When it was the last child of a parent that already finished,
  // the conversation takes the parent's result, as the child's SubagentStop would have done.
  /** @param {{ id: string, status: string }[]} ends */
  endTasks(session, ends) {
    if (!ends.length || session.provider === 'codex') return;
    const background = endBackground(session, ends.map((end) => end.id));
    const children = settleChildren(session, ends);
    this.endSubagents(session, ends, this.now());
    // As claudeState would after the child's SubagentStop: its decisions went with it.
    const next = session.requests?.size ? 'waiting' : session.children?.size ? 'working' : session.parentState;
    if (children && next && next !== session.state && ['working', 'waiting'].includes(session.state)) {
      const id = [...this.sessions].find(([, s]) => s === session)?.[0];
      if (id) this.setState(id, session, next);
    }
    if (background || children) this.emit('change', session.tabId);
  }

  // Hides the indicators of the children nobody has heard from for the stall window (#457). It
  // stops nothing, settles nothing and keeps the stop warnings: the session still works. A child
  // heard from again is shown again (claudeChildren). Returns true when any was hidden.
  dismissQuietChildren(tabId, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId || session.provider === 'codex') return false;
    const now = this.now();
    const quiet = quietChildren(session, now);
    // Activity's rows of subagents not confirmed to end go too (#486), including those no longer
    // counted as running after an interruption.
    const rows = [...(session.subagents || [])].filter(([id, record]) => record.end === null && !record.dismissed &&
      (!session.children?.has(id) || now - this.heardFrom(session, id, record) >= STALL_MS));
    if (!quiet.length && !rows.length) return false;
    for (const child of quiet) (session.dismissedChildren ??= new Set()).add(child);
    for (const [, record] of rows) record.dismissed = true;
    this.emit('change', tabId);
    return true;
  }

  // Hides one Activity row of a Claude subagent not confirmed to end, by its record's `seq`
  // (#504). After an interruption its parent offers no dismissal in the side bar. Like
  // dismissQuietChildren it stops, settles and counts nothing, and a child heard from again
  // shows again. Its siblings keep their rows. Returns true when the row was hidden.
  dismissSubagent(tabId, sessionId, seq) {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId || session.provider === 'codex' || !Number.isSafeInteger(seq)) return false;
    const now = this.now();
    for (const [id, record] of session.subagents || []) {
      if (record.seq !== seq) continue;
      // Only a row that shows "not confirmed to end" (recordDisplay's quiet state).
      if (record.end !== null || record.dismissed) return false;
      if (session.children?.has(id) && now - this.heardFrom(session, id, record) < STALL_MS) return false;
      record.dismissed = true;
      this.emit('change', tabId);
      return true;
    }
    return false;
  }

  // The observer supplies complete title records; the store owns navigation metadata.
  updateTranscript(session, records) {
    for (const record of records) {
      if (record.type === 'custom-title' && record.customTitle) session.customTitle = record.customTitle;
      else if (record.type === 'ai-title' && record.aiTitle) session.aiTitle = record.aiTitle;
      else if (record.type === 'last-prompt' && record.lastPrompt) session.lastPrompt = record.lastPrompt;
    }
  }

  // The tab's processes are gone. `keepRows`: the tab stays open (suspended, stopped for an
  // update, or restarting), so its conversations stay as idle rows; closing it removes them.
  clearTab(tabId, { keepRows = false } = {}) {
    for (const [id, session] of this.sessions) {
      if (session.tabId !== tabId) continue;
      const keep = keepRows && this.resumable(session);
      if (!keep) {
        this.release(session);
        this.forgetTimeline(session);
        this.sessions.delete(id);
      }
      for (const procId of session.procs) this.procs.delete(procId);
      for (const procId of session.procs) {
        if (keep) (session.retiredOwners ??= new Set()).add(procId);
        const ids = this.codexProcs.get(procId);
        ids?.delete(id);
        if (ids?.size === 0) this.codexProcs.delete(procId);
      }
      session.procs.clear();
      if (keep) this.rest(session);
    }
    this.emit('change', tabId);
  }

  // The most urgent state among the tab's sessions. An archived one does not count: the tab
  // would show an error that no row explains.
  tabState(tabId) {
    let best = null;
    const now = this.now();
    for (const session of this.sessions.values()) {
      if (session.tabId !== tabId || session.archived) continue;
      const state = shownState(session, now);
      if (best === null || PRIORITY.indexOf(state) < PRIORITY.indexOf(best)) best = state;
    }
    return best;
  }

  // The tab's conversations that are not archived, in the order they started: { id, title,
  // prompt, state, since, unread, cwd }. title is the one the extension shows on the
  // conversation's tab (null before it has one); since is when it came into its state (ms); cwd is
  // the folder Claude works in (null before a hook has told it).
  conversations(tabId) {
    return [...this.sessions]
      .filter(([, session]) => session.tabId === tabId && session.conversation && !session.archived)
      .sort(([, a], [, b]) => a.seq - b.seq)
      .map(([id, session]) => ({
        id,
        title: titleOf(session),
        ...(session.restored && !session.subagent && !titleOf(session) && !session.lastPrompt
          ? { savedLabel: `${AGENTS[session.provider].short} · ${(session.threadId || id).slice(-8)}` } : {}),
        prompt: session.lastPrompt || null,
        state: session.state,
        since: session.since,
        unread: session.unread,
        cwd: session.cwd || null,
        ...(session.background?.size ? { background: session.background.size } : {}),
        agent: session.provider,
        ...(session.provider === 'codex' ? { threadId: session.threadId, turnId: session.turnId || null,
          ...(session.subagent ? { subagent: true, parentThreadId: session.parentThreadId,
            agentNickname: session.agentNickname, agentRole: session.agentRole, agentPath: session.agentPath } : {}),
          ...(session.ephemeral ? { ephemeral: true } : {}) } : {}),
      }));
  }

  // A parent remains the navigation target. A pending child takes priority
  // over incidental parent activity, even when the parent already finished.
  displayRows(tabId, { timeline = false } = {}) {
    const now = this.now();
    const rows = this.conversations(tabId).map((row) => {
      const session = this.sessions.get(row.id);
      return {
        ...row, lastPromptAt: session.lastPromptAt || 0, display: displayActivity(session, now),
        ...(session.work?.pendingPromptAt ? { pendingPromptAt: session.work.pendingPromptAt } : {}),
        ...(timeline ? { timeline: this.timeline.read(session.seq, now) } : {}),
        // Activity's rows for the Claude session's subagents, which are no conversations of their own.
        ...(timeline && session.subagents?.size ? { subagents: this.subagentRows(session, now) } : {}),
      };
    });
    let parent;
    for (const { conversation, depth } of nestConversations(rows)) {
      const current = conversation.display;
      if (!depth) {
        parent = current;
        continue;
      }
      if (current.state === 'error' && !['waiting', 'working', 'error'].includes(parent.state)) {
        parent.state = 'error';
        parent.since = current.since;
        parent.unread = current.unread;
      }
      if (current.state !== 'working' && current.state !== 'waiting') continue;
      parent.children++;
      parent.approvals += current.approvals;
      parent.questions += current.questions;
      if (current.state === 'waiting') {
        parent.since = parent.state === 'waiting' ? Math.min(parent.since, current.since) : current.since;
        parent.state = 'waiting';
        parent.possibleStall = false;
      } else if (parent.state !== 'waiting') {
        if (parent.state !== 'working') {
          parent.since = current.since;
          parent.state = 'working';
          parent.kind = 'general';
          parent.possibleStall = current.possibleStall;
        }
        parent.progress = Math.max(parent.progress ?? 0, current.progress ?? 0);
        parent.possibleStall &&= current.possibleStall;
      }
    }
    return rows;
  }

  // One entry per conversation family on Activity's list: its ID, the parent's working folder and
  // tab, and its state as Activity shows it (a waiting member first, then a working one, then the
  // parent's own state). null while the parent is not observed (a row resting or restored) and no
  // member works or waits. A child adds no time of its own (activity-log.js).
  families() {
    const families = [];
    for (const tabId of new Set([...this.sessions.values()].map((session) => session.tabId))) {
      let family = null;
      for (const { conversation, depth } of nestConversations(this.conversations(tabId))) {
        const session = this.sessions.get(conversation.id);
        if (!depth || !family) {
          family = { id: conversation.id, tabId, cwd: conversation.cwd, state: session.unobserved ? null : session.state };
          families.push(family);
        } else if (!session.unobserved && session.state === 'waiting') family.state = 'waiting';
        else if (!session.unobserved && session.state === 'working' && family.state !== 'waiting') family.state = 'working';
      }
    }
    return families;
  }

  // Every row's Activity intervals, by row ID, for ActivityLog to keep across a restart.
  timelines() {
    const now = this.now();
    return [...this.sessions].filter(([, session]) => !session.archived)
      .map(([id, session]) => ({ id, ...this.timeline.read(session.seq, now) }))
      .filter((row) => row.spans.length || row.completedAt !== null);
  }

  // When the user last prompted in any of the tab's conversations, archived ones too; 0 if never.
  tabPromptAt(tabId) {
    let latest = 0;
    for (const session of this.sessions.values()) {
      if (session.tabId === tabId) latest = Math.max(latest, session.lastPromptAt || 0);
    }
    return latest;
  }

  // The tab's rows for tabs.json, in the order they started. Store only navigation metadata,
  // never process IDs, live state, unread marks, transcripts, or credentials. A Claude row keeps
  // its two titles apart, so that a title given by hand still beats a newer AI one.
  history(tabId) {
    return [...this.sessions]
      .filter(([, s]) => s.tabId === tabId && this.resumable(s))
      .sort(([, a], [, b]) => a.seq - b.seq)
      .map(([id, s]) => (s.provider === 'codex'
        ? { agent: 'codex', threadId: s.threadId, turnId: s.turnId || null,
          ...(s.lastPromptAt ? { lastPromptAt: s.lastPromptAt } : {}),
          title: titleOf(s), cwd: s.cwd || null, archived: s.archived,
          ...(s.subagent ? { subagent: true, parentThreadId: s.parentThreadId,
            agentNickname: s.agentNickname, agentRole: s.agentRole, agentPath: s.agentPath } : {}) }
        : { agent: 'claude', sessionId: id, title: s.customTitle || null, aiTitle: s.aiTitle || null,
          ...(s.lastPromptAt ? { lastPromptAt: s.lastPromptAt } : {}),
          cwd: s.cwd || null, archived: s.archived }));
  }

  // Brings back what history() saved, as idle rows that run nothing until one is clicked.
  restoreHistory(tabId, history) {
    if (!Array.isArray(history)) return;
    for (const item of history) {
      if (!item || typeof item !== 'object') continue;
      const text = (key) => typeof item[key] === 'string' ? item[key] : null;
      const lastPromptAt = Number.isSafeInteger(item.lastPromptAt) && item.lastPromptAt > 0
        ? Math.min(item.lastPromptAt, this.now()) : 0;
      this.lastPromptAt = Math.max(this.lastPromptAt, lastPromptAt);
      const row = { tabId, lastPromptAt, restored: true, lastPrompt: text('prompt'), cwd: text('cwd'), archived: item.archived === true,
        state: 'idle', since: this.now(), procs: new Set(), transcript: null, conversation: true, unread: false, unobserved: true };
      // A saved row that names no agent is Claude's. This is the one place that reads one so.
      // eslint-disable-next-line no-restricted-syntax -- saved data is the one place to fill it in
      const agent = item.agent ?? 'claude';
      if (agent === 'codex' && typeof item.threadId === 'string' && SAVED_ID.test(item.threadId)) {
        const id = `codex:${tabId}:${item.threadId}`;
        if (this.sessions.has(id)) continue;
        this.sessions.set(id, { ...row, provider: 'codex', threadId: item.threadId, turnId: text('turnId'),
          ...(item.subagent === true ? { subagent: true, parentThreadId: text('parentThreadId'),
            agentNickname: text('agentNickname'), agentRole: text('agentRole'), agentPath: text('agentPath') } : {}),
          customTitle: text('title'), seq: ++this.seq });
        this.restoreTimeline(id, this.sessions.get(id));
      } else if (agent === 'claude' && typeof item.sessionId === 'string' && SAVED_ID.test(item.sessionId)) {
        // A Claude session is one tab's at a time: the last tab whose claude ran it.
        if (this.sessions.has(item.sessionId)) continue;
        this.sessions.set(item.sessionId, { ...row, provider: agent, customTitle: text('title'), aiTitle: text('aiTitle'), seq: ++this.seq });
        this.restoreTimeline(item.sessionId, this.sessions.get(item.sessionId));
      }
    }
    this.emit('change', tabId);
  }

  // The conversations in a state ('waiting', 'working'), tab by tab in `tabOrder`, each tab's in
  // the order they started: [{ tabId, id }]. The badges at the top of the side bar count them,
  // and go through them in this order.
  inState(state, tabOrder) {
    const now = this.now();
    return tabOrder.flatMap((tabId) => this.conversations(tabId)
      .filter((conversation) => shownState(this.sessions.get(conversation.id), now) === state)
      .map((conversation) => ({ tabId, id: conversation.id })));
  }

  markUnread(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session && !session.subagent) session.unread = true;
  }

  isSubagent(sessionId) {
    return this.sessions.get(sessionId)?.subagent === true;
  }

  // An unknown conversation must keep every result unread. Returns true when it was unread.
  markSeen(tabId, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId || !session.unread) return false;
    session.unread = false;
    return true;
  }

  hasUnread(tabId) {
    return [...this.sessions.values()].some((session) => session.tabId === tabId && session.unread);
  }

  // Takes one of the tab's conversations off the list, and marks its result as seen. Its claude
  // goes on, as the extension's own archive leaves it; it is back on the list once it works or
  // waits again (see handle). One that works or waits now stays: the list is there to watch
  // those. Returns true when it was taken off.
  // A Codex conversation's subagents (and theirs) go with it, whatever state they show: a child
  // whose completion never arrived would show as working for good, with no way to archive it. They
  // are set idle, so that a turn they start later brings them back, as for any archived row.
  archive(tabId, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId || session.archived) return false;
    if (session.state === 'working' || session.state === 'waiting') return false;
    // An archived row leaves the stop risks, and its background commands would stop unwarned.
    if (session.background?.size) return false;
    session.archived = true;
    this.forgetTimeline(session);
    session.unread = false;
    const parents = new Set(session.threadId ? [session.threadId] : []);
    for (let added = true; added;) {
      added = false;
      for (const [id, child] of this.sessions) {
        if (child.tabId !== tabId || !child.subagent || child.archived || !parents.has(child.parentThreadId)) continue;
        child.archived = true;
        this.timeline.forget(child.seq);
        child.unread = false;
        if (child.state === 'working' || child.state === 'waiting') this.setState(id, child, 'idle');
        if (child.threadId) parents.add(child.threadId);
        added = true;
      }
    }
    return true;
  }

  // Keep process ownership and raw turn IDs on the main-process side.
  identity(tabId, id) {
    const session = this.sessions.get(id);
    if (!session || session.tabId !== tabId || session.archived || !session.conversation) return null;
    return { seq: session.seq, ...activitySnapshot(session) };
  }

  snapshot() {
    const now = this.now();
    return [...this.sessions].map(([id, s]) => ({
      id,
      tabId: s.tabId,
      state: s.state,
      since: s.since,
      ...activitySnapshot(s),
      estimate: estimate(s, now),
      procs: [...s.procs],
      conversation: s.conversation,
      title: titleOf(s),
      unread: s.unread,
      archived: s.archived,
      at: s.at,
    }));
  }
}

module.exports = { ConversationStore, PRIORITY, nextState, nextConversation, titleOf };
