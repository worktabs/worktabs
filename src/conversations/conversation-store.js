// Conversation state and provider ownership, without timers, files, or process probes. The rows of
// every agent are kept here; what differs between agents is asked of the row's agent
// (agents/providers.js).
const { EventEmitter } = require('events');
const { describeActivity, estimate, childView, settledParent } = require('./live-activity');
const { nestConversations, pathKey, isInside } = require('../sidebar/model');
const { AGENTS } = require('../agents/agents');
const { providerOf } = require('../agents/providers');
const { ActivityHistory } = require('./activity-history');
const { PRIORITY, sameFolder } = require('./conversation-values');
const { parsePullUrl, pullKey } = require('../repos/pull-url');

const WORKTREES_KEPT = 20;
// Agents go back and forth, so work this recent still counts as working there.
const RECENT_WORK_MS = 10 * 60 * 1000;

const newestFirst = (worktrees) => worktrees.sort((a, b) => b.first - a.first).slice(0, WORKTREES_KEPT);

// The saved file is untrusted: a time ahead of the clock would keep blocking a worktree's removal.
function savedWorktrees(saved, now) {
  const list = new Map();
  const time = (value) => Number.isSafeInteger(value) && value > 0;
  for (const entry of Array.isArray(saved) ? saved.slice(0, 100) : []) {
    const { folder, first, last } = entry || {};
    if (typeof folder !== 'string' || !folder || folder.length > 4096 || !time(first) || !time(last)) continue;
    list.set(pathKey(folder), { folder, first: Math.min(first, now), last: Math.min(last, now) });
  }
  return newestFirst([...list.values()]);
}

const PULLS_KEPT = 100;

// In the order they were linked, each once. The oldest go past PULLS_KEPT.
function joinPullLists(...lists) {
  const pulls = new Map();
  for (const address of lists.flat()) {
    const url = parsePullUrl(address)?.url;
    if (url && !pulls.has(pullKey(url))) pulls.set(pullKey(url), url);
  }
  return [...pulls.values()].slice(-PULLS_KEPT);
}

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

function titleOf(session) {
  return session.customTitle || session.aiTitle || null;
}

// A transcript or thread snapshot can replace a previously verified title on resume.
function hasVerifiedTitle(session) {
  return !!session.verifiedTitle && session.verifiedTitle === titleOf(session);
}

function nextConversation(list, lastId) {
  if (!list.length) return null;
  const at = list.findIndex((conversation) => conversation.id === lastId);
  return list[(at + 1) % list.length];
}

// Keep only the start of each text in memory. Never add this to a row, snapshot or saved history.
function excerpt(text) {
  if (typeof text !== 'string' || !text) return null;
  return { text: text.slice(0, 16384), truncated: text.length > 16384 };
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
    this.exchanges = null;
    this.timeline = new ActivityHistory();
    // Subagents' intervals, by their record's `seq`. Apart from the rows', so a burst of children
    // cannot push a conversation's own intervals out.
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

  // A tool call worked in the worktree at `folder` (work-places.js). `at`: when the call came, not
  // when git answered. Returns true when the worktree is new to the conversation.
  worked(id, folder, at) {
    const session = this.sessions.get(id);
    if (!session) return false;
    const known = session.worktrees?.find((entry) => pathKey(entry.folder) === pathKey(folder));
    if (known) {
      known.last = Math.max(known.last, at);
      return false;
    }
    session.worktrees = newestFirst([{ folder, first: at, last: at }, ...(session.worktrees || [])]);
    this.emit('change', session.tabId);
    return true;
  }

  // Whether the conversation worked last, or just now, in the worktree at `folder` or in a repository
  // inside it. Having worked there once is not enough, or a long conversation would block removing
  // every worktree it has finished with.
  worksIn(id, folder) {
    const worktrees = this.sessions.get(id)?.worktrees || [];
    const latest = Math.max(...worktrees.map((entry) => entry.last));
    return worktrees.some((entry) => isInside(entry.folder, folder)
      && (entry.last === latest || entry.last >= this.now() - RECENT_WORK_MS));
  }

  // The agent recorded these pull requests (addresses) as the conversation's (#739). `earlier`: they
  // were linked before those already known.
  linked(session, urls, { earlier = false } = {}) {
    const known = session.pulls || [];
    const pulls = earlier ? joinPullLists(urls, known) : joinPullLists(known, urls);
    if (pulls.length === known.length && pulls.every((url, i) => url === known[i])) return;
    session.pulls = pulls;
    this.emit('change', session.tabId);
  }

  // The pull requests of the tab's listed conversations.
  linkedPulls(tabId) {
    return [...this.sessions.values()].filter((session) => session.tabId === tabId && session.conversation && !session.archived)
      .flatMap((session) => session.pulls || []);
  }

  // Those that a conversation's row shows, with its subagents'.
  pullsOf(tabId, id) {
    /** @type {any[]} */
    const rows = this.displayRows(tabId);
    return rows.find((row) => row.id === id)?.pullUrls || [];
  }

  // Only the local MCP listener needs these texts. They live at most as long as the session.
  trackExchanges() {
    this.exchanges = new WeakMap();
    return () => { this.exchanges = null; };
  }

  // A panel can follow work into a different folder without changing tabs.
  // Never reattach a cached turn on the way back. Saved titles and times may
  // span both folders, so remember the ambiguity across restarts.
  observeFolder(session, cwd, movedTab = false) {
    if (movedTab || (typeof cwd === 'string' && !sameFolder(session.cwd, cwd))) {
      this.exchanges?.delete(session);
      if (session.cwd || titleOf(session) || session.lastPromptAt) session.mixedFolders = true;
    }
    if (typeof cwd === 'string') session.cwd = cwd;
  }

  // Two provider hooks can arrive in the same millisecond. Keep their order
  // across tabs and restarts without persisting the prompt itself.
  submitted(session, now, turnId, { prompt, cwd }) {
    this.lastPromptAt = Math.max(this.lastPromptAt + 1, now);
    session.lastPromptAt = this.lastPromptAt;
    if (!sameFolder(cwd, session.cwd)) {
      if (session.cwd) session.mixedFolders = true;
      this.exchanges?.delete(session);
      return;
    }
    this.exchanges?.set(session, { turnId, cwd, tabId: session.tabId, owner: session.owner,
      prompt: excerpt(prompt), response: null });
  }

  // A completion may belong to a turn before the latest submission, or another process.
  answered(session, turnId, text, cwd) {
    const exchange = this.exchanges?.get(session);
    if (exchange && !sameFolder(cwd, exchange.cwd)) this.exchanges.delete(session);
    else if (turnId && exchange?.turnId === turnId && exchange.owner === session.owner && exchange.tabId === session.tabId) {
      exchange.response = excerpt(text);
    }
  }

  recentExchange(tabId, id, folder) {
    const session = this.sessions.get(id);
    const exchange = this.exchanges?.get(session);
    const pending = session?.state === 'working' || session?.state === 'waiting';
    const status = pending ? 'pending' : 'unknown';
    if (!exchange || exchange.tabId !== tabId || session.turnId !== exchange.turnId ||
        !sameFolder(exchange.cwd, folder)) return { status };
    const { prompt, response } = exchange;
    return { status: response ? 'answered' : status,
      lastPromptAt: session.lastPromptAt, prompt, response };
  }

  // What an agent reports of its conversations, applied by that agent's rules: Claude's reports
  // are its hooks, Codex's the events of its app-server.
  report(agent, tabId, input, procId) {
    return providerOf(agent).conversations.handle(this, tabId, input, procId);
  }

  handle(tabId, input, procId = null) {
    return this.report('claude', tabId, input, procId);
  }

  handleCodex(tabId, input, procId) {
    return this.report('codex', tabId, input, procId);
  }

  // Gives a conversation to the process that runs it now. The one before is retired, and what was
  // known of its work goes with it.
  claim(session, procId) {
    if (session.owner && procId !== session.owner) {
      (session.retiredOwners ??= new Set()).add(session.owner);
      session.work = null;
      rulesOf(session).forgetProcess?.(session);
    }
    session.owner = procId;
  }

  // The explicit result of a turn, which the state and the unread mark do not say.
  recordOutcome(session, status, now) {
    session.lastOutcome = { status, turnId: session.turnId || null, at: now };
  }

  // A row's intervals and those of its subagents are let go together.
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
    if (outcome) this.recordOutcome(session, outcome, now);
    if (!['working', 'waiting'].includes(state)) session.work = null;
    session.state = state;
    session.since = now;
    session.unobserved = false;
    if (!session.archived) this.timeline.observe(session.seq, state, now);
    this.emit('state', session.tabId, id, state);
  }

  interrupt(id, session) {
    this.recordOutcome(session, 'interrupted', this.now());
    this.setState(id, session, 'idle');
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
    const rules = rulesOf(session).transcript;
    rules?.update(session, records);
    if (session.startedHere) session.verifiedTitle = titleOf(session);
    const pulls = rules?.pulls(records);
    if (pulls?.length) this.linked(session, pulls);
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
    let root;
    // A Codex subagent has a session of its own; its worktrees and pull requests count for its
    // family's top row.
    const families = new Map();
    const linked = new Map();
    for (const { conversation, depth } of nestConversations(rows)) {
      if (!depth) root = conversation;
      const session = this.sessions.get(conversation.id);
      if (session.pulls) linked.set(root, linked.has(root) ? joinPullLists(linked.get(root), session.pulls) : session.pulls);
      for (const { folder, first } of session.worktrees || []) {
        const worktrees = families.get(root) || new Map();
        const key = pathKey(folder);
        worktrees.set(key, { folder, first: Math.min(first, worktrees.get(key)?.first ?? first) });
        families.set(root, worktrees);
      }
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
    for (const [row, worktrees] of families) {
      row.workFolders = [...worktrees.values()].sort((a, b) => b.first - a.first).map((entry) => entry.folder);
    }
    for (const [row, pulls] of linked) row.pullUrls = pulls;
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
      .flatMap(([id, s]) => {
        const row = rulesOf(s).save?.(id, s);
        if (!row) return [];
        const saved = { ...row, ...(s.worktrees?.length && { worktrees: s.worktrees.map((entry) => ({ ...entry })) }),
          ...(s.pulls?.length && { pulls: [...s.pulls] }) };
        if (!s.cwd || s.mixedFolders) return saved;
        return { ...saved, singleFolder: true, ...(hasVerifiedTitle(s) && { verifiedTitle: true }) };
      });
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
      // Older rows only recorded the last cwd. A matching folder cannot
      // prove that the title and prompt time came from that folder.
      const mixedFolders = item.singleFolder !== true || !text('cwd') || item.mixedFolders === true;
      const row = { tabId, lastPromptAt, mixedFolders, restored: true,
        lastPrompt: text('prompt'), cwd: text('cwd'), archived: item.archived === true,
        state: 'idle', since: this.now(), procs: new Set(), transcript: null, conversation: true, unread: false, unobserved: true };
      // A saved row that names no agent is Claude's. This is the one place that reads one so.
      // eslint-disable-next-line no-restricted-syntax -- saved data is the one place to fill it in
      const agent = item.agent ?? 'claude';
      // A row of an unknown agent, or one whose ID its agent cannot read, is left out.
      const saved = providerOf(agent)?.conversations.restore?.(tabId, item, text);
      if (!saved || this.sessions.has(saved.id)) continue;
      const session = this.add(saved.id, { ...row, provider: agent, ...saved.fields });
      const worktrees = savedWorktrees(item.worktrees, this.now());
      if (worktrees.length) session.worktrees = worktrees;
      const pulls = Array.isArray(item.pulls) ? joinPullLists(item.pulls) : [];
      if (pulls.length) session.pulls = pulls;
      if (!mixedFolders && item.verifiedTitle === true) session.verifiedTitle = titleOf(session);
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
    return { seq: session.seq, ...(session.mixedFolders && { mixedFolders: true }),
      ...(hasVerifiedTitle(session) && { verifiedTitle: true }), ...activitySnapshot(session) };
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

module.exports = { ConversationStore, PRIORITY, nextConversation, titleOf };
