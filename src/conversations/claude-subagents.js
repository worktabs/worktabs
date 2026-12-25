// Records of a Claude session's subagents, for their rows in Dashboard's Activity (#486). They
// live in memory with the session and go with its claude process: no name, description or
// interval of a subagent is written to disk (activity-log.js keeps one entry per family).
// The store keeps which children run and which ended (claude-events.js). A record adds what a row
// needs: a name, when the child started and was last heard from, and how it ended.

// The IDs Claude gives subagents, as task IDs (claude-events.js). Also guards the file name below.
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The longest name or type a row shows, as for Codex subagents.
const NAME_LIMIT = 100;
// Records one session keeps. The oldest that ended goes first, so a running child keeps its row.
const MAX_RECORDS = 64;
// How often the observer tries a subagent's meta file before giving up on it (one try per poll).
const META_TRIES = 5;
// A meta file holds a few short fields. A larger read is not Claude's record.
const META_BYTES = 64 * 1024;
const FAILED = new Set(['failed', 'error']);

/**
 * @typedef {{
 *   seq: number, type: string | null, description: string | null, meta: string | null,
 *   metaTries: number, start: number, seen: number, end: number | null,
 *   status: 'completed' | 'failed' | 'stopped' | null, state: string | null, dismissed: boolean,
 * }} SubagentRecord
 * status: how a confirmed end went; null while no end is confirmed. A status other than a success
 * or a failure (killed, stopped) is only an end.
 * state: the state last written to the child's intervals (working or waiting).
 */

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, NAME_LIMIT) : null;
}

/**
 * Where Claude keeps its record of a subagent: `<session folder>/subagents/agent-<id>.meta.json`,
 * next to the session's transcript `<session folder>.jsonl`. Claude does not document the file,
 * so it is read best effort. null when the path cannot be made safely.
 * @param {string | null | undefined} transcript
 * @param {string} id
 */
function metaPath(transcript, id) {
  if (typeof transcript !== 'string' || !transcript.endsWith('.jsonl') || !AGENT_ID.test(id)) return null;
  const sep = transcript.includes('\\') ? '\\' : '/';
  return `${transcript.slice(0, -'.jsonl'.length)}${sep}subagents${sep}agent-${id.replace(/^agent-/, '')}.meta.json`;
}

/**
 * The names in a meta file: `agentType` and `description`. null when it is not one.
 * @param {string | Buffer} content
 * @returns {{ type: string | null, description: string | null } | null}
 */
function parseMeta(content) {
  try {
    const meta = JSON.parse(String(content));
    if (!meta || typeof meta !== 'object') return null;
    return { type: text(meta.agentType), description: text(meta.description) };
  } catch {
    return null;
  }
}

/**
 * The child a parent's Agent (or older Task) tool result names, with its description and type:
 * right after the launch for a child in the background (`async_launched`), at its end for one in
 * the foreground.
 * @param {any} input a hook's input
 * @returns {{ id: string, description: string | null, type: string | null } | null}
 */
function toolNames(input) {
  if (input.agent_id || !['PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) return null;
  if (!['Agent', 'Task'].includes(input.tool_name)) return null;
  const response = input.tool_response;
  const id = response && typeof response === 'object' ? response.agentId : null;
  if (typeof id !== 'string' || !AGENT_ID.test(id)) return null;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  return { id, description: text(response.description) ?? text(toolInput.description), type: text(toolInput.subagent_type) };
}

/**
 * Takes names for a child: each of type and description from the first source that has it.
 * Returns whether a name changed.
 * @param {SubagentRecord | undefined} record
 * @param {{ type?: string | null, description?: string | null } | null} names
 */
function nameRecord(record, names) {
  if (!record || !names) return false;
  let changed = false;
  if (!record.type && names.type) { record.type = names.type; changed = true; }
  if (!record.description && names.description) { record.description = names.description; changed = true; }
  return changed;
}

/**
 * How a confirmed end went.
 * @param {string} status the status a record of the end gave
 * @returns {'completed' | 'failed' | 'stopped'}
 */
function endStatus(status) {
  return status === 'completed' ? 'completed' : FAILED.has(status) ? 'failed' : 'stopped';
}

/**
 * Drops records over MAX_RECORDS, the oldest ended ones first. Returns the dropped ones.
 * @param {Map<string, SubagentRecord>} records
 */
function trimRecords(records) {
  const dropped = [];
  while (records.size > MAX_RECORDS) {
    const ended = [...records].find(([, record]) => record.end !== null);
    const [id, record] = ended || records.entries().next().value;
    records.delete(id);
    dropped.push(record);
  }
  return dropped;
}

/**
 * A child's row as Activity shows it: its state and how its interval ends.
 * - done, error (failed) or idle with an `interrupted` outcome (stopped): a confirmed end.
 * - working or waiting: running and heard from within the stall window.
 * - quiet: no end confirmed and not heard from for the stall window, or no longer counted as
 *   running (an interrupted parent clears its children). Its end is not known.
 * @param {SubagentRecord} record
 * @param {{ running: boolean, approvals: number, questions: number, kind?: string, waitingSince?: number }} live
 * @param {number} now
 * @param {number} stallMs
 */
function recordDisplay(record, live, now, stallMs) {
  if (record.end !== null) {
    if (record.status === 'stopped') return { state: 'idle', since: record.end, outcome: 'interrupted', outcomeAt: record.end, subagent: true };
    return { state: record.status === 'failed' ? 'error' : 'done', since: record.end, settled: true, subagent: true };
  }
  if (!live.running || now - record.seen >= stallMs) return { state: 'quiet', since: record.start, progress: record.seen, subagent: true };
  if (live.approvals + live.questions) {
    return { state: 'waiting', since: live.waitingSince ?? record.seen, approvals: live.approvals, questions: live.questions, subagent: true };
  }
  return { state: 'working', since: record.start, kind: live.kind || 'general', progress: record.seen, possibleStall: false, subagent: true };
}

/**
 * A child's intervals as Activity draws them. An end that is not known cuts the open interval at
 * the time the child was last heard from, and `unknownFrom` marks the rest up to now.
 * @param {{ spans: { state: string, start: number, end: number | null }[], completedAt: number | null }} track
 * @param {{ state: string, progress?: number | null }} display
 */
function recordTimeline(track, display) {
  if (display.state !== 'quiet' || !Number.isFinite(display.progress)) return track;
  const heard = /** @type {number} */ (display.progress);
  const spans = track.spans.filter((span) => span.start < heard)
    .map((span) => ({ ...span, end: span.end === null ? heard : Math.min(span.end, heard) }));
  return { spans, completedAt: null, unknownFrom: heard };
}

module.exports = {
  AGENT_ID, NAME_LIMIT, MAX_RECORDS, META_TRIES, META_BYTES, nameText: text,
  metaPath, parseMeta, toolNames, nameRecord, endStatus, trimRecords, recordDisplay, recordTimeline,
};
