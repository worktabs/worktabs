// Only closed categories and local observation times leave this module. IDs
// stay in memory to pair overlapping calls, including a parent's children.
const KINDS = new Set(['tool', 'edit', 'command', 'mcp', 'reply', 'general']);

function claudeKind(tool) {
  if (typeof tool !== 'string' || !tool) return 'general';
  if (['Bash', 'PowerShell'].includes(tool)) return 'command';
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) return 'edit';
  return tool.startsWith('mcp__') ? 'mcp' : 'tool';
}

const STALL_MS = 10 * 60 * 1000;

function progressAt(session) {
  return Math.max(session.since, session.work.lastProgressAt, session.work.observedAt ?? 0);
}

function estimate(session, now) {
  if (!session.work) return null;
  return {
    observedAt: session.work.observedAt ?? null,
    possibleStall: session.state === 'working' && !session.requests?.size && now - progressAt(session) >= STALL_MS,
  };
}

function begin(session, now) {
  session.work = { items: new Map(), generalSince: now, lastProgressAt: now };
}

function itemEvent(work, phase, id, kind, agent, now) {
  if (typeof id !== 'string' || !id) return;
  const key = JSON.stringify([agent, id]);
  const item = work.items.get(key);
  if (phase === 'start') {
    if (item || !KINDS.has(kind)) return;
    work.items.set(key, { kind, agent, startedAt: now });
  } else if (phase === 'finish') {
    if (!work.items.delete(key)) return;
    if (!work.items.size) work.generalSince = now;
  } else if (phase !== 'progress' || !item || item.kind !== kind) return;
  work.lastProgressAt = now;
}

function claudeActivity(session, input, state, now) {
  if (!['working', 'waiting'].includes(state)) return;
  if (!session.work) begin(session, now);
  const work = session.work;
  const agent = typeof input.agent_id === 'string' && input.agent_id || null;
  const event = input.hook_event_name;
  if (event === 'UserPromptSubmit') work.observedAt = null;
  // Parent boundaries must preserve work that a background child still owns.
  if (['UserPromptSubmit', 'Stop', 'StopFailure', 'SubagentStop', 'SubagentStart'].includes(event)) {
    for (const [key, item] of work.items) if (item.agent === agent) work.items.delete(key);
    if (!work.items.size) work.generalSince = now;
    work.lastProgressAt = now;
    return;
  }
  if (input.tool_name === 'SubagentHandback') return;
  if (event === 'PreToolUse') {
    itemEvent(work, 'start', input.tool_use_id, claudeKind(input.tool_name), agent, now);
  } else if (['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'].includes(event)) {
    itemEvent(work, 'finish', input.tool_use_id, null, agent, now);
  }
}

function codexActivity(session, input, now, newTurn) {
  if (!['working', 'waiting'].includes(input.state)) return;
  if (newTurn || !session.work) begin(session, now);
  const item = input.activityEvent;
  if (item) itemEvent(session.work, item.phase, item.id, item.kind, null, now);
}

function codexProgress(session, input, now) {
  if (session?.work && input.turnId && input.turnId === session.turnId) {
    itemEvent(session.work, 'progress', input.itemId, input.kind, null, now);
  }
}

function describeActivity(session) {
  const work = session.work;
  if (!work) return null;
  const active = [...work.items.values()].map(({ kind, startedAt }) => ({ kind, startedAt }));
  const current = active.at(-1) || { kind: 'general', startedAt: work.generalSince };
  return { ...current, lastProgressAt: work.lastProgressAt, active };
}

module.exports = { estimate, progressAt, claudeActivity, codexActivity, codexProgress, describeActivity };
