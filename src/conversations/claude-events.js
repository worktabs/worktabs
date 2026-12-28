const WAITING_NOTIFICATIONS = new Set(['permission_prompt', 'elicitation_dialog']);

function nextState(input) {
  switch (input.hook_event_name) {
    case 'SessionStart':
      return 'idle';
    case 'UserPromptSubmit':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied':
    case 'SubagentStart':
      return 'working';
    case 'PreToolUse':
      return ['AskUserQuestion', 'ExitPlanMode'].includes(input.tool_name) ? 'waiting' : 'working';
    case 'PermissionRequest':
      return 'waiting';
    case 'Notification':
      return WAITING_NOTIFICATIONS.has(input.notification_type) ? 'waiting' : undefined;
    case 'Stop':
      return 'done';
    case 'StopFailure':
      return 'error';
    default:
      return undefined;
  }
}

// Claude may report a decision twice, first as a tool request and later as a
// notification with no tool ID. A notification cannot identify a second request.
function updateRequests(session, input, agent, state) {
  const event = input.hook_event_name;
  const requests = session.requests ??= new Map();
  const id = typeof input.tool_use_id === 'string' && input.tool_use_id || null;
  const key = JSON.stringify([agent, id]);
  const fallback = JSON.stringify([agent, null]);
  if (state === 'waiting') {
    if (!id && [...requests.values()].some((entry) => entry.agent === agent)) return;
    const question = input.tool_name === 'AskUserQuestion' || input.notification_type === 'elicitation_dialog';
    requests.delete(fallback);
    requests.set(key, { agent, id, tool: input.tool_name, kind: question ? 'question' : 'approval' });
  } else if (['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'].includes(event)) {
    // Older hooks may omit the ID on one side. Never guess between two tools.
    if (!requests.delete(key)) {
      const matches = [...requests].filter(([, request]) => request.agent === agent &&
        (!id || !request.id) && (!request.tool || !input.tool_name || request.tool === input.tool_name));
      if (matches.length === 1) requests.delete(matches[0][0]);
    }
  } else if (['UserPromptSubmit', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStop'].includes(event)) {
    for (const [name, request] of requests) if (request.agent === agent) requests.delete(name);
  }
}

// The parent's result becomes visible only after every child finishes. Decisions
// are tracked by owner so one tool or child cannot answer a sibling's question.
function claudeState(session, input) {
  const event = input.hook_event_name;
  const agent = typeof input.agent_id === 'string' && input.agent_id || null;
  const state = nextState(input);
  if (input.tool_name === 'SubagentHandback' && ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(event)) return;
  if (event === 'UserPromptSubmit') session.finishedChildren?.clear();
  updateRequests(session, input, agent, state);
  if (event === 'SubagentStart' && agent) {
    (session.children ??= new Set()).add(agent);
    session.parentState ??= 'working';
  } else if (event === 'SubagentStop') {
    forgetChild(session, agent);
    (session.finishedChildren ??= new Set()).add(agent);
  } else if (state && !session.children?.has(agent)) {
    session.parentState = state === 'waiting' ? 'working' : state;
  }
  if (session.requests.size) return 'waiting';
  if (session.children?.size) return 'working';
  return session.parentState;
}

function forgetChild(session, agent) {
  session.children?.delete(agent);
  // A decision a settled child waited for can no longer be answered, as on SubagentStop.
  for (const [key, request] of session.requests || []) if (request.agent === agent) session.requests.delete(key);
  session.childSeen?.delete(agent);
  session.dismissedChildren?.delete(agent);
}

// Statuses of a subagent's end that count as a failure. Any other end (killed, stopped) is only
// an end: it is neither a success nor a failure.
const FAILED = new Set(['failed', 'error']);

// The ends of subagents that a record other than their own SubagentStop reports (#457). A
// SubagentStop can go missing, and a child that never stops keeps its parent working for good.
// Only a record that names the same child counts: the parent's Agent tool result for a child
// that ran in the foreground, and a task notification for one that ran in the background (its
// task ID is the agent ID). A retry under another ID settles nothing.
function childEnds(input) {
  const ends = [];
  const response = input.tool_response;
  if (!input.agent_id && ['Agent', 'Task'].includes(input.tool_name) && response && typeof response === 'object') {
    const id = response.agentId;
    // A child started in the background reports `async_launched` here, and its end later.
    if (typeof id === 'string' && TASK_ID.test(id)) {
      if (input.hook_event_name === 'PostToolUse' && typeof response.status === 'string' && response.status !== 'async_launched') {
        ends.push({ id, status: response.status });
      } else if (input.hook_event_name === 'PostToolUseFailure') ends.push({ id, status: 'failed' });
    }
  }
  if (input.hook_event_name === 'UserPromptSubmit' && !input.agent_id) ends.push(...taskEnds(input.prompt));
  return ends;
}

// Takes the ends of children that were still running. Returns whether any was.
function settleChildren(session, ends) {
  let changed = false;
  for (const { id, status } of ends) {
    if (!session.children?.has(id)) continue;
    forgetChild(session, id);
    (session.finishedChildren ??= new Set()).add(id);
    if (FAILED.has(status)) (session.failedChildren ??= new Set()).add(id);
    changed = true;
  }
  return changed;
}

// Tracks what a hook says of the session's children before claudeState: when each was last
// heard from, which ended according to another record, and which the user dismissed. A child
// heard from again is shown again.
function claudeChildren(session, input, now) {
  const agent = typeof input.agent_id === 'string' && input.agent_id || null;
  if (input.hook_event_name === 'UserPromptSubmit' && !agent) session.failedChildren = null;
  settleChildren(session, childEnds(input));
  if (agent && (input.hook_event_name === 'SubagentStart' || session.children?.has(agent))) {
    (session.childSeen ??= new Map()).set(agent, now);
    session.dismissedChildren?.delete(agent);
  }
}

function resetClaudeWork(session) {
  session.children = null;
  session.finishedChildren = null;
  session.failedChildren = null;
  session.childSeen = null;
  session.dismissedChildren = null;
  session.parentEndedAt = null;
  session.requests = null;
  session.parentState = null;
}

// Background shell commands and Monitor watches outlive the turn that started them, and Claude
// Code sends no hook when they end. Claude queues a task notification instead. It goes to the
// transcript (`queue-operation`) and, when the conversation is idle, becomes the prompt of
// the next turn. A notification with a <status> means the task has ended. A Monitor also sends
// one without a status for each line it reports, and another when its time runs out (#659).
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g;
// Ended IDs are kept so a start reported after its end cannot leave a marker.
const ENDED_LIMIT = 200;

// The tasks whose end `text` reports, with the status each ended in.
function taskEnds(text) {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return [];
  const ends = [];
  for (const [, body] of text.matchAll(NOTIFICATION)) {
    const id = /<task-id>([^<]*)<\/task-id>/.exec(body)?.[1];
    const status = /<status>([a-z_]+)<\/status>/.exec(body)?.[1];
    if (id && TASK_ID.test(id) && status) ends.push({ id, status });
  }
  return ends;
}

// The IDs of the tasks whose end `text` reports.
function endedTasks(text) {
  return taskEnds(text).map((end) => end.id);
}

// The background task a tool result started, if any, and when it ends at the latest (null when
// nothing limits it). Subagents are tracked by their own hooks, and a subagent's tasks report to
// that subagent, so only the main agent's tasks count.
function startedTask(input, now) {
  if (input.hook_event_name !== 'PostToolUse' || input.agent_id || input.tool_name === 'Agent') return null;
  const response = input.tool_response;
  if (!response || typeof response !== 'object') return null;
  const monitor = input.tool_name === 'Monitor';
  const id = monitor ? response.taskId : response.backgroundTaskId;
  if (typeof id !== 'string' || !TASK_ID.test(id)) return null;
  // Claude stops a Monitor after this time, unless it is persistent.
  const limited = monitor && !response.persistent && Number.isFinite(response.timeoutMs) && response.timeoutMs > 0;
  return { id, endsAt: limited ? now + response.timeoutMs : null };
}

// Marks tasks ended. Returns whether the session's set of running tasks changed.
function endBackground(session, ids) {
  let changed = false;
  for (const id of ids) {
    const ended = session.endedTasks ??= new Set();
    ended.delete(id);
    ended.add(id);
    if (ended.size > ENDED_LIMIT) ended.delete(ended.values().next().value);
    if (session.background?.delete(id)) changed = true;
  }
  if (changed && !session.background.size) session.background = null;
  return changed;
}

// Ends the Monitors whose time has run out. The notification of it has no <status>, and says so
// only in words that differ between cases, so the time decides. Returns whether any ended.
function expireBackground(session, now) {
  const expired = [...session.background || []].filter(([, endsAt]) => endsAt !== null && endsAt <= now);
  return endBackground(session, expired.map(([id]) => id));
}

// Takes what a hook says of background tasks: a start, a TaskStop, or the notification that
// started this turn. `session.background`: the running tasks, id -> when each ends at the latest.
function claudeBackground(session, input, now) {
  const started = startedTask(input, now);
  if (started && !session.endedTasks?.has(started.id)) (session.background ??= new Map()).set(started.id, started.endsAt);
  if (input.hook_event_name === 'PostToolUse' && input.tool_name === 'TaskStop' && !input.agent_id) {
    const id = input.tool_input?.task_id;
    if (typeof id === 'string' && TASK_ID.test(id)) endBackground(session, [id]);
  }
  if (input.hook_event_name === 'UserPromptSubmit' && !input.agent_id) endBackground(session, endedTasks(input.prompt));
}

// The process that ran the tasks has gone, and the tasks went with it.
function resetBackground(session) {
  session.background = null;
  session.endedTasks = null;
}

module.exports = { nextState, claudeState, claudeChildren, childEnds, settleChildren, resetClaudeWork, taskEnds, endedTasks, endBackground, expireBackground, claudeBackground, resetBackground };
