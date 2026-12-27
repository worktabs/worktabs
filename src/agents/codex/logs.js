// Codex's logs, its rollout files, as the shared modules read them (providers.js): where they
// are, and the token usage and fix rounds in their lines. Only the usage fields, the model, the
// time, the working folder and its git branch, and the worktree the tool calls worked in leave
// these functions, never a prompt, a reply or a tool's input or output. Prompts are only counted.
// Testable without Electron.
const { PARTS, follow, place, count, text, folderOf, branchOf } = require('../../usage/usage-logs');
const { commandPaths, direct, isObject } = require('../../usage/worktree-paths');

const commandText = (value) => (Array.isArray(value) ? value.filter((part) => typeof part === 'string').join(' ') : value);

/**
 * The paths a Codex tool call names, its `workdir` first: a function call's JSON arguments
 * (`shell` with `command` and `workdir`, `exec_command` with `cmd`), a custom tool's input (code
 * mode's script, an apply_patch patch), or a local shell call's action.
 * @param {any} payload a rollout line's payload @returns {string[]}
 */
function codexToolPaths(payload) {
  if (payload?.type === 'function_call') {
    let args;
    try { args = JSON.parse(payload.arguments); } catch { return commandPaths(payload.arguments); }
    if (!isObject(args)) return [];
    return [...direct(args.workdir), ...direct(args.path), ...commandPaths(commandText(args.command ?? args.cmd))];
  }
  if (payload?.type === 'custom_tool_call') return commandPaths(payload.input);
  if (payload?.type === 'local_shell_call') {
    return [...direct(payload.action?.working_directory), ...commandPaths(commandText(payload.action?.command))];
  }
  return [];
}

/**
 * What a rollout file has said so far that later lines need: the model and folder of the
 * turn, the branch the session started on, the session's running total, and the worktree its tool
 * calls work in. Kept per file between reads.
 * @typedef {{ model?: string, cwd?: string, branch?: string, total?: number } & import('../../usage/usage-logs').WorktreeState} CodexState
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
 * @param {import('../../usage/usage-logs').LogChunk} chunk @param {CodexState} state updated in place
 * @param {import('../../usage/usage-logs').Resolve | null} [resolve] without it, calls keep the session's folder and branch
 * @param {import('../../usage/usage-logs').Prompt[]} [prompts] gets the fix rounds
 * @returns {import('../../usage/usage-logs').Call[]}
 */
function codexCalls(chunk, state, resolve = null, prompts = []) {
  const calls = [];
  for (const line of typeof chunk === 'string' ? chunk.split('\n') : chunk) {
    let record;
    if (typeof line !== 'string') record = line;
    else {
      const context = line.includes('"turn_context"') || line.includes('"session_meta"');
      const tool = Boolean(resolve) && (line.includes('"function_call"') || line.includes('"custom_tool_call"') || line.includes('"local_shell_call"'));
      const turn = line.includes('"user_message"') || line.includes('"task_complete"') || line.includes('"turn_aborted"');
      if (!context && !tool && !turn && !line.includes('"token_count"')) continue;
      try { record = JSON.parse(line); } catch { continue; }
    }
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

module.exports = {
  // Where it keeps its files, and the variable that names another folder.
  home: { variable: 'CODEX_HOME', folder: '.codex' },
  // It moves an archived conversation's file to archived_sessions.
  folders: ['sessions', 'archived_sessions'],
  isLog: (name) => /^rollout-.*\.jsonl$/.test(name),
  read: codexCalls,
  // The file keeps its name when it is moved.
  movesLogs: true,
  // Its own worktrees: a folder named after the repository under ~/.codex/worktrees/<id>.
  isOwnWorktree: (key) => /[\\/]\.codex[\\/]worktrees[\\/][^\\/]+[\\/][^\\/]+$/.test(key),
  // Its events count in `codexDays` (harness-record.js).
  harness: { daysKey: 'codexDays', counters: ['codex'] },
  codexCalls, codexToolPaths,
};
