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
    session.children.delete(agent);
    (session.finishedChildren ??= new Set()).add(agent);
  } else if (state && !session.children?.has(agent)) {
    session.parentState = state === 'waiting' ? 'working' : state;
  }
  if (session.requests.size) return 'waiting';
  if (session.children?.size) return 'working';
  return session.parentState;
}

function resetClaudeWork(session) {
  session.children = null;
  session.finishedChildren = null;
  session.requests = null;
  session.parentState = null;
}

module.exports = { nextState, claudeState, resetClaudeWork };
