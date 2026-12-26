// Conversation state and provider ownership, without timers, files, or process probes. The rows of
// every agent are kept here; what differs between agents is asked of the row's agent
// (agents/providers.js).
const { EventEmitter } = require('events');
const { claudeActivity, codexActivity, codexProgress, describeActivity, estimate, childView, settledParent } = require('./live-activity');
const { nestConversations } = require('../sidebar/model');
const { AGENTS } = require('../agents/agents');
const { providerOf } = require('../agents/providers');
const { ActivityHistory } = require('./activity-history');
const { PRIORITY } = require('./conversation-values');

const { nextState, claudeState, claudeChildren, claudeBackground } = require('./claude-events');

// The rules of the agent whose conversation `session` is (agents/providers.js).
const rulesOf = (session) => providerOf(session.provider).conversations;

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
    rulesOf(session).forgetProcess?.(session);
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

  // Adds a conversation's row, numbered in the order rows start. It takes back the Activity
  // intervals its conversation had before the restart.
  add(id, session) {
    session.seq = ++this.seq;
    this.sessions.set(id, session);
    if (this.recall) this.timeline.restore(session.seq, this.recall(id), this.now());
    return session;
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
    session ??= this.add(id, { tabId, provider: 'claude', state: 'idle', since: now, procs: new Set(), transcript: null, conversation: false, unread: false, archived: false });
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
    rulesOf(session).subagents?.track(this, session, input, now);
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

  // Names a subagent from the agent's own record of it. Returns whether a name changed.
  nameSubagent(session, id, names) {
    return rulesOf(session).subagents?.name(session, id, names) ?? false;
  }

  // Moves a session into a state, which it has been in since `now`.
  setState(id, session, state, now = this.now()) {
    const outcome = rulesOf(session).enterState?.(session, state);
    if (outcome) recordOutcome(session, outcome, now);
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
    session ??= this.add(id, { tabId, provider: 'codex', threadId: input.threadId, state: 'idle', since: now, procs: new Set(), transcript: null, conversation: false, unread: false, archived: false });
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
      rulesOf(session).retireProcess?.(session, procId);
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
    rulesOf(session).forgetProcess?.(session);
    // Its subagents went with the process.
    this.forgetSubagents(session);
    session.requests = null;
    session.work = null;
    session.owner = null;
    session.state = 'idle';
    session.since = this.now();
    // Nothing reports this row's state until a hook or the extension names it again.
    session.unobserved = true;
    this.timeline.observe(session.seq, 'idle', session.since);
    session.unread = false;
    session.transcript = null;
  }

  // The session lets go of its transcript, if its agent follows one.
  release(session) {
    rulesOf(session).transcript?.release(this, session);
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

  // The same for tasks with the status each ended in.
  /** @param {{ id: string, status: string }[]} ends */
  endTasks(session, ends) {
    if (ends.length) rulesOf(session).transcript?.endTasks(this, session, ends);
  }

  // Hides the subagents of a conversation that nobody has heard from. Returns true when any was
  // hidden.
  dismissQuietChildren(tabId, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId) return false;
    return rulesOf(session).subagents?.dismissQuiet(this, session) ?? false;
  }

  // Hides one Activity row of a subagent, by its record's `seq`. Returns true when it was hidden.
  dismissSubagent(tabId, sessionId, seq) {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== tabId || !Number.isSafeInteger(seq)) return false;
    return rulesOf(session).subagents?.dismiss(this, session, seq) ?? false;
  }

  // The observer supplies the records; the agent knows which of them name the conversation.
  updateTranscript(session, records) {
    rulesOf(session).transcript?.update(session, records);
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
        ...rulesOf(session).rowFields?.(session),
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
        // Activity's rows for the session's subagents, which are no conversations of their own.
        ...(timeline && session.subagents?.size ? { subagents: rulesOf(session).subagents.rows(this, session, now) } : {}),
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
  // never process IDs, live state, unread marks, transcripts, or credentials. Each agent writes
  // its own rows.
  history(tabId) {
    return [...this.sessions]
      .filter(([, s]) => s.tabId === tabId && this.resumable(s))
      .sort(([, a], [, b]) => a.seq - b.seq)
      .flatMap(([id, s]) => rulesOf(s).save?.(id, s) ?? []);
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
      // A row of an unknown agent, or one whose ID its agent cannot read, is left out.
      const saved = providerOf(agent)?.conversations.restore?.(tabId, item, text);
      if (!saved || this.sessions.has(saved.id)) continue;
      this.add(saved.id, { ...row, provider: agent, ...saved.fields });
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
