// Observes the extension's app-server protocol without making requests or approval decisions.
const path = require('path');
const { CodexQuotaObserver } = require('./codex-quota');
// The wrapper ships separately from the app. Never send a raw item or delta
// to describe activity, even when the protocol adds new item types.
const ACTIVITY = new Map([
  ['agentMessage', 'reply'], ['commandExecution', 'command'], ['fileChange', 'edit'], ['mcpToolCall', 'mcp'],
  ['dynamicToolCall', 'tool'], ['collabAgentToolCall', 'tool'], ['webSearch', 'tool'],
  ['imageView', 'tool'], ['imageGeneration', 'tool'],
]);
// The server Worktabs connects each app-server to (src/mcp/agent-tokens.js serverName).
const WORKTABS_SERVER = 'worktabs-app';
const PROGRESS = new Map([
  ['item/agentMessage/delta', 'reply'], ['item/commandExecution/outputDelta', 'command'],
  ['item/fileChange/outputDelta', 'edit'], ['item/fileChange/patchUpdated', 'edit'],
  ['item/mcpToolCall/progress', 'mcp'],
]);

function activityEvent(thread, method, item) {
  const kind = ACTIVITY.get(item?.type);
  if (!kind || typeof item.id !== 'string' || !item.id) return {};
  const start = method === 'item/started';
  if (start) (thread.pulses ??= new Map()).set(item.id, { kind });
  else thread.pulses?.delete(item.id);
  return { activityEvent: { phase: start ? 'start' : 'finish', id: item.id, kind } };
}

// The pull requests a finished command made: gh prints the address of each on a line of its own.
// Loose, as this file is copied out without pull-url.js: the store checks each address.
function createdPulls(item) {
  if (item?.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0
    || !/\bgh(?:\.exe)?["']?\s+pr\s+create\b/.test(item.command) || typeof item.aggregatedOutput !== 'string') return [];
  return item.aggregatedOutput.match(/^https:\/\/\S{1,280}\/pull\/\d+(?=\s*$)/gm)?.slice(0, 20) || [];
}

// A command's combined output cannot prove which part of a pipeline ran.
// Keep only the file identified by a single successful, non-empty read.
function skillRead(item) {
  if (item.status !== 'completed' || item.exitCode !== 0 || typeof item.aggregatedOutput !== 'string'
    || !item.aggregatedOutput.trim() || !Array.isArray(item.commandActions) || item.commandActions.length !== 1) return;
  const action = item.commandActions[0];
  if (action?.type !== 'read' || typeof action.path !== 'string' || !/(?:^|[\\/])SKILL\.md$/.test(action.path)
    || /[|;&><\r\n]/.test(item.command) || /[|;&><\r\n]/.test(action.command)) return;
  if (path.isAbsolute(action.path)) return action.path;
  if (typeof item.cwd === 'string' && path.isAbsolute(item.cwd)) return path.resolve(item.cwd, action.path);
}

// Cumulative totals include earlier turns on resume. Only the last increment
// is attributable until this live turn has its own baseline.
function tokenParts(usage, previous, change) {
  const delta = (key) => {
    const value = usage?.[key];
    const base = previous ? previous[key] : 0;
    return Number.isSafeInteger(value) && Number.isSafeInteger(base) && base >= 0 ? value - base : NaN;
  };
  const cached = delta('cachedInputTokens');
  const input = delta('inputTokens');
  const output = delta('outputTokens');
  // Reasoning is already in output. Cache writes are already in input.
  if (input + output === change && cached >= 0 && input >= cached && output >= 0) {
    return { cached, other: input - cached, output };
  }
}

function tokenIncrement(thread, usage) {
  const previous = thread.usage;
  const total = usage?.total?.totalTokens;
  if (!Number.isSafeInteger(total) || total < 0) {
    thread.partialUsage = true;
    return;
  }
  if (total === previous?.totalTokens) return;
  // A stale lower snapshot must not cause the same increase to be counted twice.
  // Zero is an explicit counter reset. A new turn also establishes its own baseline.
  if (thread.hasBaseline && total < previous.totalTokens) {
    thread.partialUsage = true;
    if (!total) {
      thread.usage = { totalTokens: 0 };
      thread.hasBaseline = false;
    }
    return;
  }
  const last = usage.last?.totalTokens;
  const first = !thread.hasBaseline;
  const change = first ? last : total - previous.totalTokens;
  thread.usage = { totalTokens: total, inputTokens: usage.total.inputTokens,
    cachedInputTokens: usage.total.cachedInputTokens, outputTokens: usage.total.outputTokens };
  thread.hasBaseline = true;
  if (!Number.isSafeInteger(change) || change <= 0 || change > total || (previous && total > previous.totalTokens && change > total - previous.totalTokens)) {
    if (total) thread.partialUsage = true;
    return;
  }
  // A previous turn can supply the component baseline only when its
  // difference agrees with the new turn's own increment.
  const contiguous = previous && total - previous.totalTokens === change;
  if (first && previous && !contiguous) thread.partialUsage = true;
  const parts = (contiguous && tokenParts(usage.total, previous, change)) ||
    (last === change && tokenParts(usage.last, null, change));
  thread.turnTokens += change;
  return { type: 'codex-harness', kind: 'tokens', name: '', value: change, ...(parts ? { parts } : {}) };
}

const WAITING_REQUESTS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
]);
const WAITING_FLAGS = new Set(['waitingOnApproval', 'waitingOnUserInput']);
const METADATA_SOURCES = new Set(['thread_title', 'thread_description']);

function excludedThread(value) {
  const source = value?.source?.subAgent || value?.source?.subagent;
  return METADATA_SOURCES.has(value?.threadSource)
    || typeof source === 'string' || Boolean(source?.other)
    || ((value?.source === 'subAgent' || source) && !subagentOf(value));
}

function subagentOf(value) {
  const spawn = (value?.source?.subAgent || value?.source?.subagent)?.thread_spawn;
  const parentThreadId = value?.parentThreadId || spawn?.parent_thread_id;
  if (typeof parentThreadId !== 'string' || !parentThreadId) return null;
  const result = { subagent: true, parentThreadId };
  for (const [key, candidate] of [['agentNickname', value.agentNickname || spawn?.agent_nickname],
    ['agentRole', value.agentRole || spawn?.agent_role], ['agentPath', spawn?.agent_path]]) {
    if (typeof candidate === 'string' && candidate) result[key] = candidate;
  }
  return result;
}

const IDLE_STATUSES = new Set(['idle', 'notLoaded']);

// A status this observer does not know may come from a newer extension. Calling it idle would
// let an update stop a turn in progress, so it counts as working until a known status replaces it.
function runtimeState(status) {
  if (status?.type === 'active') return status.activeFlags?.some((flag) => WAITING_FLAGS.has(flag)) ? 'waiting' : 'working';
  if (status?.type === 'systemError') return 'error';
  if (status?.type === undefined || IDLE_STATUSES.has(status.type)) return 'idle';
  return 'working';
}

// Keep only the decision type and provider ID. Never forward tool arguments or answers.
function decisions(thread) {
  const pending = [...thread.pending].map(([id, request]) => ({ id, kind: request.kind }));
  for (const flag of thread.waitFlags || []) {
    const kind = flag === 'waitingOnApproval' ? 'approval' : 'question';
    if (!pending.some((request) => request.kind === kind)) pending.push({ id: null, kind });
  }
  return pending;
}

function waitFlags(status) {
  return status?.type === 'active' ? (status.activeFlags || []).filter((flag) => WAITING_FLAGS.has(flag)) : [];
}

function promptOf(content) {
  return Array.isArray(content) ? content.filter((item) => item.type === 'text').map((item) => item.text).join('\n') : '';
}

class CodexObserver {
  constructor(onEvent, onHarness = null, reports = false) {
    this.reports = reports;
    this.onHarness = onHarness;
    this.onEvent = onEvent;
    this.quota = new CodexQuotaObserver(onEvent);
    this.threads = new Map();
    this.requests = new Map();
    // The newest turn the extension listed for a thread. The panel resumes a thread without its
    // turns (excludeTurns) and asks for the newest one separately.
    this.latest = new Map();
    this.ignored = new Set();
    this.excluded = new Set();
    this.deferred = new Map();
    this.collabCalls = new Map();
    this.initializeId = undefined;
    this.observed = false;
  }

  client(message) {
    this.quota.client(message);
    if (message?.id !== undefined && message.method === 'initialize') this.initializeId = message.id;
    // Conversation responses are separate from the quota observer's strict projection.
    // Full auth responses never go to Worktabs; thread/list must not create live rows.
    if (message?.id !== undefined && ['thread/start', 'thread/resume', 'thread/fork'].includes(message.method)) {
      const { threadId, threadSource, ephemeral, excludeTurns } = message.params || {};
      this.requests.set(message.id, { method: message.method, threadId, threadSource, ephemeral, excludeTurns: excludeTurns === true });
      // Notifications may precede the resume response.
      if (message.method === 'thread/resume' && this.threads.has(threadId)) this.threads.get(threadId).startedHere = false;
    }
    // Only the first page from the newest end starts with the thread's newest turn.
    const list = message?.params;
    if (message?.id !== undefined && message.method === 'thread/turns/list' && typeof list?.threadId === 'string' &&
        list.cursor == null && list.sortDirection === 'desc') {
      this.requests.set(message.id, { method: message.method, threadId: list.threadId });
    }
  }

  server(message) {
    this.quota.server(message);
    this.observe(message);
  }

  observe(message) {
    if (!message || typeof message !== 'object') return;
    // The app-server answering the extension's initialize shows that this proxy sits on the pipe
    // the extension actually talks over, so the turns that follow are visible.
    if (!this.observed && this.initializeId !== undefined && !message.method && message.id === this.initializeId && message.result) {
      this.observed = true;
      this.onEvent({ type: 'codex-observer' });
      return;
    }
    const request = this.requests.get(message.id);
    if (request && !message.method) {
      this.requests.delete(message.id);
      if (request.method === 'thread/turns/list') return this.listed(request.threadId, message.result?.data?.[0]);
      if (message.result?.thread) this.load(message.result.thread, request.method !== 'thread/start', request);
      else if (message.error && request.method === 'thread/resume' && typeof request.threadId === 'string'
        && !this.excluded.has(request.threadId) && !excludedThread(request)) {
        this.onEvent({ threadId: request.threadId, restoreFailed: true });
      }
      this.flushDeferred();
      return;
    }
    const { method, params: p } = message;
    if (!p || typeof p !== 'object') return;
    // One app-server runs many threads, so a call to Worktabs tools does not say which thread
    // asks. Codex passes the call's ID to the tool as well, which ties the call to its thread.
    if (method === 'item/started' && p.item?.type === 'mcpToolCall' && p.item.server === WORKTABS_SERVER &&
        typeof p.item.id === 'string' && p.item.id && typeof p.threadId === 'string' && p.threadId &&
        typeof p.turnId === 'string' && p.turnId) {
      this.onEvent({ type: 'codex-tool-call', threadId: p.threadId, turnId: p.turnId, callId: p.item.id });
    }
    if (method === 'thread/started') {
      if (this.excluded.has(p.thread?.id)) return;
      if (!excludedThread(p.thread) && this.defer(message, p.thread?.id)) return;
      return this.load(p.thread, false);
    }
    const id = p.threadId;
    if (typeof id !== 'string' || !id || this.ignored.has(id) || this.excluded.has(id)) return;
    if (['thread/closed', 'thread/archived', 'thread/deleted'].includes(method)) {
      if (this.defer(message, id)) return;
      this.threads.delete(id);
      this.latest.delete(id);
      this.clearCollaborations(id);
      if (method !== 'thread/closed') this.ignored.add(id);
      this.onEvent({ threadId: id, ended: true, reason: method.slice('thread/'.length) });
      return;
    }
    const known = this.threads.get(id);
    if (PROGRESS.has(method)) {
      if (!known?.started || known.terminal || !p.turnId || p.turnId !== known.turnId ||
        typeof p.itemId !== 'string' || !p.itemId) return;
      const payload = method === 'item/mcpToolCall/progress' ? p.message : p.delta;
      if (method === 'item/fileChange/patchUpdated' ? !Array.isArray(p.changes) || !p.changes.length :
        typeof payload !== 'string' || !payload) return;
      // One pulse per second per item is enough to distinguish silence from
      // streaming. Leave the unmodified extension stream at its original rate.
      const now = Date.now();
      const pulse = known.pulses?.get(p.itemId);
      if (!pulse || pulse.kind !== PROGRESS.get(method)) return;
      if (pulse.last != null && now >= pulse.last && now - pulse.last < 1000) return;
      pulse.last = now;
      this.onEvent({ type: 'codex-progress', threadId: id, turnId: p.turnId, itemId: p.itemId, kind: PROGRESS.get(method) });
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      if (known && !known.terminal && known.liveTurn && known.liveTurn === p.turnId) {
        this.measure(known, method, p, message.id);
      }
      return;
    }
    const relevant = ['turn/started', 'turn/completed', 'thread/status/changed', 'thread/name/updated',
      'item/started', 'item/completed', 'serverRequest/resolved', 'error'].includes(method) || WAITING_REQUESTS.has(method);
    if (!relevant) return;
    // A list made before a turn started or ended no longer tells its newest turn.
    if (method === 'turn/started' || method === 'turn/completed') this.latest.delete(id);
    if (this.defer(message, id)) return;
    const thread = known || this.create(id);
    // Late item/approval events from an interrupted turn must not revive it or end a newer turn.
    const turnId = p.turnId || p.turn?.id;
    if (thread.retired.has(turnId)) return;
    if (thread.terminal && (method === 'turn/completed' || method === 'error' ||
      (method === 'turn/started' && turnId === thread.turnId))) return;
    if (method !== 'turn/started' && turnId && thread.turnId && turnId !== thread.turnId) return;
    if (method === 'turn/started' || !thread.terminal) this.measure(thread, method, p, message.id);
    if (method === 'turn/started') {
      if (!p.turn?.id) return;
      if (thread.turnId !== p.turn.id) {
        thread.pulses?.clear();
        thread.promptItems?.clear();
        if (thread.turnId) thread.retired.add(thread.turnId);
        this.clearTurnWaits(thread);
      }
      thread.report = undefined;
      thread.response = undefined;
      thread.turnId = p.turn.id;
      thread.started = true;
      thread.terminal = false;
      thread.conversation = true;
      thread.state = this.waiting(thread) ? 'waiting' : 'working';
    } else if (method === 'turn/completed') {
      const state = { completed: 'done', failed: 'error', interrupted: 'idle' }[p.turn?.status];
      if (!state) return;
      this.clearTurnWaits(thread);
      thread.terminal = true;
      thread.state = state;
      thread.turnId ||= turnId;
      thread.conversation = true;
      const report = turnId && thread.report;
      const response = turnId && p.turn.status === 'completed' && thread.response;
      thread.report = undefined;
      thread.response = undefined;
      return this.emit(thread, { outcome: p.turn.status, ...(report ? { report } : {}), ...(response ? { response } : {}) });
    } else if (WAITING_REQUESTS.has(method)) {
      if (message.id === undefined || thread.terminal) return;
      thread.pending.set(message.id, { itemId: p.itemId, kind: method.endsWith('/requestApproval') ? 'approval' : 'question' });
      thread.conversation = true;
      thread.state = 'waiting';
    } else if (method === 'serverRequest/resolved') {
      if (!thread.pending.delete(p.requestId)) return;
      if (!thread.terminal) thread.state = this.waiting(thread) ? 'waiting' : 'working';
    } else if (method === 'thread/status/changed') {
      const state = runtimeState(p.status);
      // A delayed active status for a finished turn is not a new turn. Only turn/started
      // can revive a terminal thread; otherwise a background child can spin forever.
      if (thread.terminal) return;
      thread.waitFlags = waitFlags(p.status);
      // The runtime can go idle before the turn result. Keep protecting the tab
      // until the protocol sends a terminal event or releases the thread.
      thread.state = this.waiting(thread) ? 'waiting' : state === 'idle' && thread.started ? 'working' : state;
      if (thread.state === 'error') {
        thread.terminal = true;
        return this.emit(thread, { outcome: 'failed' });
      }
      if (thread.state === 'working' || thread.state === 'waiting') thread.conversation = true;
    } else if (method === 'thread/name/updated') {
      if (typeof p.threadName === 'string') {
        thread.title = p.threadName;
        if (thread.startedHere && thread.cwd) return this.emit(thread, { verifiedTitle: true });
      }
    } else if (method === 'error') {
      // A transient network failure can retry within the same turn.
      if (p.willRetry) return;
      thread.terminal = true;
      this.clearTurnWaits(thread);
      thread.state = 'error';
      thread.conversation = true;
      return this.emit(thread, { outcome: 'failed' });
    } else {
      // Only the final assistant item can carry an assignment report.
      if (this.reports && thread.started && !thread.terminal && method === 'item/completed' &&
          p.item?.type === 'agentMessage' && p.turnId === thread.turnId) {
        const text = p.item.text;
        // The wrapper sends at most one character beyond the store's limit so it can flag truncation.
        thread.response = !thread.subagent && !thread.ephemeral && p.item.phase !== 'commentary' &&
          typeof text === 'string' ? text.slice(0, 16385) : undefined;
        thread.report = p.item.phase !== 'commentary' && typeof text === 'string' &&
          /^Worktabs [a-f0-9-]{36} (result|question|failure): .{1,512}$/.test(text) ? text : undefined;
      }
      if (!thread.terminal && p.item?.type === 'collabAgentToolCall') this.collaboration(thread, p.item, method === 'item/completed');
      if (p.item?.type === 'subAgentActivity') this.subAgentActivity(thread, p.item);
      let submitted = false;
      if (p.item?.type === 'userMessage') {
        // A resume can carry the exact same prompt as a live message. Only
        // live items count, once across start and finish, including steering.
        const itemId = p.item.id;
        const items = thread.promptItems ??= new Set();
        if (!thread.terminal && !thread.subagent && (itemId ? !items.has(itemId) : method === 'item/started')) {
          if (itemId) items.add(itemId);
          submitted = true;
          thread.response = undefined;
        }
        thread.prompt = promptOf(p.item.content);
        thread.promptSource = 'user';
        thread.conversation = true;
      }
      if (typeof p.item?.cwd === 'string') thread.cwd = p.item.cwd;
      // Older servers resolve tool approvals only by completing the associated item.
      if (method === 'item/completed' && p.item?.id) {
        for (const [requestId, { itemId }] of thread.pending) if (itemId === p.item.id) thread.pending.delete(requestId);
      }
      if (!thread.terminal && thread.state !== 'idle') {
        thread.state = this.waiting(thread) ? 'waiting' : 'working';
        const pulls = method === 'item/completed' ? createdPulls(p.item) : [];
        return this.emit(thread, submitted ? { submitted }
          : { ...activityEvent(thread, method, p.item), ...(pulls.length ? { pulls } : {}) });
      }
      if (submitted) return this.emit(thread, { submitted });
    }
    this.emit(thread, method === 'turn/started' ? { started: true } : {});
  }

  // Only live turns reach the record. A resume snapshot can contain every past
  // message, and the first usage notification may include their entire cost.
  measure(thread, method, p, request) {
    if (!this.onHarness || thread.ephemeral) return;
    const send = (kind, name = '', value = 1) => this.onHarness({ type: 'codex-harness', kind, name, value });
    if (method === 'turn/started' && p.turn?.id && p.turn.id !== thread.liveTurn) {
      thread.liveTurn = p.turn.id;
      thread.measured = new Set();
      thread.turnTokens = 0;
      thread.partialUsage = false;
      thread.hasBaseline = false;
      if (!thread.counted) send('sessions');
      thread.counted = true;
      return;
    }
    // Some servers omit turnId on item events. The active thread still
    // identifies their live turn. A restored snapshot has no liveTurn.
    const turnId = p.turnId || p.turn?.id;
    if (!thread.liveTurn || (turnId && thread.liveTurn !== turnId)) return;
    if (method === 'item/started' || method === 'item/completed') {
      const item = p.item;
      const spawned = item?.type === 'subAgentActivity' && item.kind === 'started' ? [item.agentThreadId]
        : method === 'item/completed' && item?.type === 'collabAgentToolCall' && item.tool === 'spawnAgent'
          && item.status === 'completed' && Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
      for (const child of spawned) {
        if (typeof child !== 'string' || !child || child === thread.threadId || this.excluded.has(child) || this.ignored.has(child)) continue;
        // A child can be reported by both protocols and again on a later turn.
        thread.spawned ||= new Set();
        if (thread.spawned.has(child)) continue;
        thread.spawned.add(child);
        send('agents', 'spawnAgent');
      }
    }
    if (method === 'turn/completed') {
      if (['completed', 'failed', 'interrupted'].includes(p.turn?.status)) {
        if (thread.turnTokens && !thread.partialUsage) {
          this.onHarness({ type: 'codex-harness', kind: 'turns', name: '', value: 1, turnTokens: thread.turnTokens });
        } else send('turns');
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const increment = tokenIncrement(thread, p.tokenUsage);
      if (increment) this.onHarness(increment);
    } else if (WAITING_REQUESTS.has(method) && request !== undefined) {
      const key = 'request:' + request;
      if (thread.measured.has(key)) return;
      thread.measured.add(key);
      send(method.endsWith('/requestApproval') ? 'permissions' : 'questions', method.split('/')[1]);
    } else if (method === 'item/completed') {
      const item = p.item;
      if (!item?.id || thread.measured.has(item.id)) return;
      thread.measured.add(item.id);
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
        'webSearch', 'imageView', 'imageGeneration'].includes(item.type)) send('tools', item.type);
      if (item.type === 'commandExecution') {
        const file = skillRead(item);
        if (file) send('skillReads', file);
      }
      if (item.type === 'mcpToolCall' && typeof item.server === 'string' && /^[\w.-]{1,128}$/.test(item.server)) send('mcp', item.server);
      if (item.type === 'userMessage' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type !== 'skill' || typeof part.name !== 'string' || !/^[\w.-]{1,128}$/.test(part.name)) continue;
          if (typeof part.path === 'string' && path.isAbsolute(part.path) && path.basename(part.path) === 'SKILL.md') {
            this.onHarness({ type: 'codex-harness', kind: 'skills', name: part.name, value: 1, file: part.path });
          } else send('skills', part.name);
        }
      }
    }
  }

  create(id) {
    const thread = { threadId: id, state: 'idle', conversation: false, terminal: false, pending: new Map(), retired: new Set() };
    this.threads.set(id, thread);
    return thread;
  }

  collaboration(parent, item, completed) {
    if (typeof item.id !== 'string' || !item.id) return;
    const key = `${parent.threadId}:${item.id}`;
    if (!completed) {
      this.collabCalls.set(key, new Map((item.receiverThreadIds || []).map((id) => [id, this.threads.get(id)?.turnId])));
      return;
    }
    const turns = this.collabCalls.get(key);
    this.collabCalls.delete(key);
    // Target states, rather than the tool's own completion, tell whether a child finished.
    // A completed spawn or a timed-out wait can still leave the target running.
    for (const id of item.receiverThreadIds || []) {
      if (typeof id !== 'string' || !id || id === parent.threadId || this.excluded.has(id) || this.ignored.has(id)) continue;
      const existing = this.threads.get(id);
      if (!existing && item.tool !== 'spawnAgent') continue;
      // A message can target an ancestor or peer. Only spawn/wait identifies an otherwise
      // unknown child; messages must not turn an ordinary parent into its own descendant.
      if (existing && !existing.subagent && !['spawnAgent', 'wait'].includes(item.tool)) continue;
      const child = existing || this.create(id);
      child.subagent = true;
      // sendInput can target a sibling; it does not change the child's original parent.
      child.parentThreadId ||= item.senderThreadId || parent.threadId;
      child.conversation = true;
      const status = item.agentsStates?.[id]?.status;
      const state = { pendingInit: 'working', running: 'working', completed: 'done', errored: 'error',
        interrupted: 'idle', shutdown: 'idle', notFound: 'idle' }[status] || (status || !existing ? 'working' : null);
      const sameTurn = !turns?.has(id) || turns.get(id) === child.turnId;
      if (state && sameTurn && !(child.terminal && state === 'working')) {
        child.state = state === 'working' && this.waiting(child) ? 'waiting' : state;
        if (!['working', 'waiting'].includes(state)) {
          child.pending.clear();
          child.waitFlags = [];
          child.terminal = true;
        }
      }
      this.emit(child);
    }
  }

  // Newer servers report a spawned child as subAgentActivity in its parent's turn rather than as a
  // spawnAgent call. Only "started" identifies an unknown child: later activity can target an ancestor.
  subAgentActivity(parent, item) {
    const id = item.agentThreadId;
    if (typeof id !== 'string' || !id || id === parent.threadId || this.excluded.has(id) || this.ignored.has(id)) return;
    const existing = this.threads.get(id);
    if (item.kind !== 'started' && !existing?.subagent) return;
    if (existing?.subagent && (existing.agentPath || typeof item.agentPath !== 'string')) return;
    const child = existing || this.create(id);
    child.subagent = true;
    child.parentThreadId ||= parent.threadId;
    if (typeof item.agentPath === 'string' && item.agentPath) child.agentPath ||= item.agentPath;
    child.conversation = true;
    if (!existing) child.state = 'working';
    this.emit(child);
  }

  clearTurnWaits(thread) {
    thread.pending.clear();
    this.clearCollaborations(thread.threadId);
    thread.waitFlags = [];
  }

  clearCollaborations(id) {
    for (const key of this.collabCalls.keys()) if (key.startsWith(`${id}:`)) this.collabCalls.delete(key);
  }

  waiting(thread) {
    return thread.pending.size > 0 || thread.waitFlags?.length > 0;
  }

  pendingCreation() {
    return [...this.requests.values()].some((request) => ['thread/start', 'thread/fork'].includes(request.method));
  }

  defer(message, id) {
    // A notification can precede the response that gives a new thread its request's source.
    // Do not guess which pending start/fork owns it, or publish a transient internal row.
    if (typeof id !== 'string' || !id || this.threads.has(id) || !this.pendingCreation()) return false;
    if (!this.deferred.has(id)) this.deferred.set(id, []);
    this.deferred.get(id).push(message);
    return true;
  }

  flushDeferred() {
    for (const [id, messages] of this.deferred) {
      if (!this.threads.has(id) && this.pendingCreation()) continue;
      this.deferred.delete(id);
      for (const message of messages) this.observe(message);
    }
  }

  load(value, resumed, request = {}) {
    if (typeof value?.id !== 'string' || !value.id) return;
    // Exclusion survives close and later snapshots that omit the source. Ephemeral alone
    // does not identify metadata generation: user-created temporary chats stay visible.
    if (this.excluded.has(value.id) || excludedThread(value) || excludedThread(request)) {
      this.excluded.add(value.id);
      this.threads.delete(value.id);
      this.deferred.delete(value.id);
      return;
    }
    const thread = this.threads.get(value.id) || this.create(value.id);
    // Only a start response proves creation. A thread/started notification
    // can also precede a resume or a fork that inherits an old title.
    const created = request.method === 'thread/start';
    if (created || resumed) thread.startedHere = created;
    const subagent = subagentOf(value);
    if (subagent) Object.assign(thread, subagent);
    this.ignored.delete(value.id);
    const ephemeral = typeof value.ephemeral === 'boolean' ? value.ephemeral : request.ephemeral;
    if (typeof ephemeral === 'boolean') thread.ephemeral = ephemeral;
    // Replay live events before applying the response's possibly older snapshot. Set the
    // request's ephemeral flag first so temporary conversations cannot enter saved history.
    const messages = this.deferred.get(value.id);
    this.deferred.delete(value.id);
    if (messages) {
      for (const message of messages) this.observe(message);
      if (this.threads.get(value.id) !== thread) return;
    }
    if (typeof value.path === 'string' && !thread.ephemeral) thread.rollout = value.path;
    if (typeof value.cwd === 'string') thread.cwd = value.cwd;
    if (typeof value.name === 'string') thread.title = value.name;
    const turns = Array.isArray(value.turns) ? value.turns : [];
    const lastTurn = turns.length || !request.excludeTurns ? turns.at(-1) : this.latest.get(value.id);
    // A preview is often the first prompt, not the last one. Loaded turns take precedence,
    // and an idle resume snapshot must not overwrite an already observed live turn.
    if (!thread.terminal && !['working', 'waiting'].includes(thread.state)) {
      if (typeof lastTurn?.id === 'string') thread.turnId = lastTurn.id;
      const messages = turns.flatMap((turn) => Array.isArray(turn.items) ? turn.items : [])
        .filter((item) => item.type === 'userMessage');
      const prompt = messages.length ? promptOf(messages.at(-1).content) : null;
      if (prompt !== null) {
        thread.prompt = prompt;
        thread.promptSource = 'user';
      } else if (!thread.prompt && typeof value.preview === 'string' && value.preview) {
        thread.prompt = value.preview;
        thread.promptSource = 'preview';
      }
    }
    if (resumed || thread.prompt) thread.conversation = true;
    if (!thread.terminal && value.status) {
      const state = runtimeState(value.status);
      if (state === 'waiting') thread.waitFlags = waitFlags(value.status);
      // A resume response can arrive while its live turn emits events. Its idle snapshot
      // must not clear a newer turn or an approval request already observed on the stream.
      if (state !== 'idle' || !['working', 'waiting'].includes(thread.state)) {
        thread.state = this.waiting(thread) ? 'waiting' : state;
      }
    }
    // A thread started or opened in the chat: the app reads which one the chat shows.
    this.emit(thread, { loaded: true,
      ...(created && value.cwd && typeof value.name === 'string' && { verifiedTitle: true }) });
  }

  // The newest turn of a thread, from a list the extension asked for. A thread that is not
  // running takes it as its turn, as from a resume snapshot.
  listed(threadId, turn) {
    if (typeof turn?.id !== 'string' || !turn.id || this.excluded.has(threadId)) return;
    this.latest.set(threadId, { id: turn.id, status: turn.status });
    const thread = this.threads.get(threadId);
    if (!thread || thread.terminal || ['working', 'waiting'].includes(thread.state) || thread.turnId === turn.id) return;
    thread.turnId = turn.id;
    this.emit(thread, { loaded: true });
  }

  emit(thread, extra = {}) {
    if (thread.terminal) thread.pulses?.clear();
    const { threadId, turnId, state, conversation, title, prompt, promptSource, cwd, ephemeral,
      subagent, parentThreadId, agentNickname, agentRole, agentPath } = thread;
    this.onEvent({ threadId, turnId, state, pending: decisions(thread), conversation, title, prompt, promptSource, cwd, ephemeral,
      ...(thread.rollout && !thread.ephemeral ? { rollout: thread.rollout } : {}),
      ...(subagent ? { subagent, parentThreadId, agentNickname, agentRole, agentPath } : {}), ...extra });
  }
}

module.exports = { CodexObserver, promptOf, runtimeState };
