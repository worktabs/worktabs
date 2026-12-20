// The token counts in the agents' own logs: Claude Code's transcripts and Codex's rollout files.
// Only the usage fields, the model, the time, the working folder and its git branch, and the
// worktree the tool calls worked in (worktree-paths.js) leave these functions, never a prompt, a
// reply or a tool's input or output. Prompts are only counted: the fields that say a line is one
// the user sent and that a turn ended are read, never its text. Testable without Electron.
const { claudeToolPaths, codexToolPaths } = require('./worktree-paths');

const PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'];

/**
 * An API call. `cwd` and `branch` are the log's; `worktree`: the worktree its conversation works
 * in, as the app spells it, with that worktree's branch, once a tool call named a path in it.
 * @typedef {{ time: number, cwd: string, branch: string, model: string, input: number, output: number,
 *   cacheRead: number, cacheWrite: number, key?: string, worktree?: import('./worktree-paths').Worktree }} Call
 */
/**
 * The worktree a log's conversation works in, kept per file between reads: the last one a tool
 * call pointed into (sticky until another is), unset before any. `ended`: whether the agent's
 * last turn had ended, for counting fix rounds (Prompt).
 * @typedef {{ worktree?: string, worktreeBranch?: string, ended?: boolean }} WorktreeState
 */
/**
 * A fix round: a prompt the user sent in a conversation after the agent's turn had ended, placed
 * as calls are (`worktree`). `key` names it once, for copies of the log. Nothing of its text.
 * @typedef {{ time: number, cwd: string, branch: string, key: string,
 *   worktree?: import('./worktree-paths').Worktree }} Prompt
 */
/** @typedef {(paths: string[]) => import('./worktree-paths').Worktree | null} Resolve the worktree of the first path in one */

/**
 * Follows a tool call's paths: the first one in a known worktree makes it the conversation's.
 * @param {WorktreeState} state @param {string[][]} calls the paths of each tool call
 * @param {Resolve | null} resolve
 */
function follow(state, calls, resolve) {
  if (!resolve) return;
  for (const paths of calls) {
    const found = resolve(paths);
    if (found) {
      state.worktree = found.folder;
      state.worktreeBranch = found.branch;
    }
  }
}

// A call with the worktree followed, if any.
function place(call, state) {
  return state.worktree ? { ...call, worktree: { folder: state.worktree, branch: state.worktreeBranch || '' } } : call;
}

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
const text = (value) => (typeof value === 'string' && value ? value.slice(0, 200) : '');
// A folder is kept whole: a cut one would land in another folder or none. The cap only guards
// against a broken line.
const folderOf = (value) => (typeof value === 'string' && value.length <= 32768 ? value : '');
// A branch name as git keeps it; '' outside git or on a detached HEAD, which Claude Code writes
// as "HEAD". Longer names are not branches git makes, so they are dropped rather than cut.
const branchOf = (value) => (typeof value === 'string' && value !== 'HEAD' && value.length <= 255 ? value : '');

/**
 * Whether a Claude Code transcript line is a prompt the user typed: Claude Code marks those with
 * origin.kind "human". Its own lines (meta lines, tool results, task notifications, messages from
 * other sessions, a compaction's summary) have another origin or none, and a subagent's lines are
 * a sidechain, its delegation prompt included. Older Claude Code versions write no origin: their
 * prompts are not counted.
 * @param {any} record
 */
function claudePrompt(record) {
  if (record?.type !== 'user' || record.origin?.kind !== 'human') return false;
  if (record.isMeta || record.isSidechain || record.isCompactSummary || record.isVisibleInTranscriptOnly) return false;
  const content = record.message?.content;
  return !Array.isArray(content) || !content.some((block) => block?.type === 'tool_result');
}

/**
 * The API calls in complete lines of a Claude Code transcript. Claude Code writes one line per
 * content block of a reply, each with the whole call's usage, so the calls carry `key` (the
 * message and request IDs) to be counted once. The lines of one reply come together: they make
 * one call, which goes where its last tool call worked (follow).
 * The prompts the user sent after a reply that ended its turn (stop_reason other than tool_use)
 * go to `prompts`, where the conversation works then: the first prompt, and one sent while the
 * agent works, are not fix rounds.
 * @param {string} chunk @param {WorktreeState} [state] updated in place
 * @param {Resolve | null} [resolve] without it, calls keep the transcript's folder and branch
 * @param {Prompt[]} [prompts] gets the fix rounds
 * @returns {Call[]}
 */
function claudeCalls(chunk, state = {}, resolve = null, prompts = []) {
  /** @type {Call[]} */
  const calls = [];
  for (const line of chunk.split('\n')) {
    // Most lines are tool results and attachments: skip them without parsing.
    const reply = line.includes('"usage"') && line.includes('"assistant"');
    if (!reply && !line.includes('"human"')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!reply || record?.type !== 'assistant') {
      if (!claudePrompt(record)) continue;
      const time = Date.parse(record.timestamp);
      const id = text(record.uuid);
      if (state.ended && Number.isFinite(time) && id) {
        prompts.push(place({ time, cwd: folderOf(record.cwd), branch: branchOf(record.gitBranch), key: `prompt:${id}` }, state));
      }
      state.ended = false;
      continue;
    }
    const usage = record?.message?.usage;
    if (!usage || typeof usage !== 'object') continue;
    // A reply's lines all carry how it stopped; a subagent's lines in its parent's file do not
    // end the parent's turn.
    const stop = record.message.stop_reason;
    if (typeof stop === 'string' && !record.isSidechain) state.ended = stop !== 'tool_use';
    follow(state, claudeToolPaths(record.message.content), resolve);
    const model = text(record.message.model);
    const time = Date.parse(record.timestamp);
    // Claude Code writes <synthetic> replies itself (an interrupted turn, an API error) without a call.
    if (!model || model === '<synthetic>' || !Number.isFinite(time)) continue;
    const call = {
      time, cwd: folderOf(record.cwd), branch: branchOf(record.gitBranch), model,
      input: count(usage.input_tokens), output: count(usage.output_tokens),
      cacheRead: count(usage.cache_read_input_tokens), cacheWrite: count(usage.cache_creation_input_tokens),
    };
    if (!PARTS.some((part) => call[part])) continue;
    const id = text(record.message.id);
    const key = id ? `${id}:${text(record.requestId)}` : undefined;
    const last = calls.at(-1);
    // Another block of the reply before: its tool calls move the reply, as counted once.
    if (key && last?.key === key) calls[calls.length - 1] = { ...place(last, state), key };
    else calls.push(place(key ? { ...call, key } : call, state));
  }
  return calls;
}

/**
 * What a Codex rollout file has said so far that later lines need: the model and folder of the
 * turn, the branch the session started on, the session's running total, and the worktree its tool
 * calls work in. Kept per file between reads.
 * @typedef {{ model?: string, cwd?: string, branch?: string, total?: number } & WorktreeState} CodexState
 */

/**
 * The calls in complete lines of a Codex rollout file. A token_count event carries the last
 * call's usage and the session's running total; Codex repeats the event with an unchanged total
 * (when only the rate limits changed), which is not another call. The calls carry `key`, their
 * time and totals, so a rollout read again under another name (moved to archived_sessions, or
 * copied into a forked session) is not counted twice. The branch is the one session_meta gives
 * (`git.branch`) when the session started: Codex does not write it again for later turns, and
 * older rollouts have none. A tool call's paths move the calls after it (follow), the call that
 * made it included: its token_count comes after it.
 * A user_message event after a turn ended (task_complete or turn_aborted) is a fix round, sent to
 * `prompts`. Codex writes user_message only for what the user sent, not in a subagent's rollout.
 * @param {string} chunk @param {CodexState} state updated in place
 * @param {Resolve | null} [resolve] without it, calls keep the session's folder and branch
 * @param {Prompt[]} [prompts] gets the fix rounds
 * @returns {Call[]}
 */
function codexCalls(chunk, state, resolve = null, prompts = []) {
  const calls = [];
  for (const line of chunk.split('\n')) {
    const context = line.includes('"turn_context"') || line.includes('"session_meta"');
    const tool = Boolean(resolve) && (line.includes('"function_call"') || line.includes('"custom_tool_call"') || line.includes('"local_shell_call"'));
    const turn = line.includes('"user_message"') || line.includes('"task_complete"') || line.includes('"turn_aborted"');
    if (!context && !tool && !turn && !line.includes('"token_count"')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const payload = record?.payload;
    if (!payload || typeof payload !== 'object') continue;
    if (record.type === 'session_meta') {
      state.cwd ||= folderOf(payload.cwd);
      state.branch ||= branchOf(payload.git?.branch);
      continue;
    }
    if (record.type === 'turn_context') {
      state.model = text(payload.model) || state.model;
      state.cwd = folderOf(payload.cwd) || state.cwd;
      continue;
    }
    if (record.type === 'response_item') {
      follow(state, [codexToolPaths(payload)], resolve);
      continue;
    }
    if (record.type === 'event_msg' && (payload.type === 'task_complete' || payload.type === 'turn_aborted')) {
      state.ended = true;
      continue;
    }
    if (record.type === 'event_msg' && payload.type === 'user_message') {
      const time = Date.parse(record.timestamp);
      if (state.ended && Number.isFinite(time)) {
        prompts.push(place({ time, cwd: state.cwd || '', branch: state.branch || '', key: `codex-prompt:${text(record.timestamp)}` }, state));
      }
      state.ended = false;
      continue;
    }
    if (record.type !== 'event_msg' || payload.type !== 'token_count') continue;
    const total = payload.info?.total_token_usage?.total_tokens;
    const last = payload.info?.last_token_usage;
    if (!Number.isSafeInteger(total) || !last || typeof last !== 'object' || total === state.total) continue;
    state.total = total;
    const time = Date.parse(record.timestamp);
    if (!Number.isFinite(time)) continue;
    // Cached input and cache writes are part of input_tokens; reasoning is part of output_tokens.
    const cacheRead = count(last.cached_input_tokens);
    const cacheWrite = count(last.cache_write_input_tokens);
    const call = {
      time, cwd: state.cwd || '', branch: state.branch || '', model: state.model || '',
      input: Math.max(0, count(last.input_tokens) - cacheRead - cacheWrite), output: count(last.output_tokens), cacheRead, cacheWrite,
    };
    if (PARTS.some((part) => call[part])) calls.push(place({ ...call, key: `codex:${record.timestamp}:${total}:${call.input}:${call.output}` }, state));
  }
  return calls;
}

module.exports = { PARTS, claudeCalls, codexCalls, claudePrompt };
