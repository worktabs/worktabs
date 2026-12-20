// The token counts in the agents' own logs: Claude Code's transcripts and Codex's rollout files.
// Only the usage fields, the model, the time, the working folder and its git branch leave these
// functions, never a prompt, a reply or a tool's input or output. Testable without Electron.

const PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'];

/** @typedef {{ time: number, cwd: string, branch: string, model: string, input: number, output: number, cacheRead: number, cacheWrite: number, key?: string }} Call */

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
const text = (value) => (typeof value === 'string' && value ? value.slice(0, 200) : '');
// A folder is kept whole: a cut one would land in another folder or none. The cap only guards
// against a broken line.
const folderOf = (value) => (typeof value === 'string' && value.length <= 32768 ? value : '');
// A branch name as git keeps it; '' outside git or on a detached HEAD, which Claude Code writes
// as "HEAD". Longer names are not branches git makes, so they are dropped rather than cut.
const branchOf = (value) => (typeof value === 'string' && value !== 'HEAD' && value.length <= 255 ? value : '');

/**
 * The API calls in complete lines of a Claude Code transcript. Claude Code writes one line per
 * content block of a reply, each with the whole call's usage, so the calls carry `key` (the
 * message and request IDs) to be counted once.
 * @param {string} chunk
 * @returns {Call[]}
 */
function claudeCalls(chunk) {
  const calls = [];
  for (const line of chunk.split('\n')) {
    // Most lines are prompts, tool results and attachments: skip them without parsing.
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const usage = record?.message?.usage;
    if (record?.type !== 'assistant' || !usage || typeof usage !== 'object') continue;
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
    calls.push(id ? { ...call, key: `${id}:${text(record.requestId)}` } : call);
  }
  return calls;
}

/**
 * What a Codex rollout file has said so far that later lines need: the model and folder of the
 * turn, the branch the session started on, and the session's running total. Kept per file
 * between reads.
 * @typedef {{ model?: string, cwd?: string, branch?: string, total?: number }} CodexState
 */

/**
 * The calls in complete lines of a Codex rollout file. A token_count event carries the last
 * call's usage and the session's running total; Codex repeats the event with an unchanged total
 * (when only the rate limits changed), which is not another call. The calls carry `key`, their
 * time and totals, so a rollout read again under another name (moved to archived_sessions, or
 * copied into a forked session) is not counted twice. The branch is the one session_meta gives
 * (`git.branch`) when the session started: Codex does not write it again for later turns, and
 * older rollouts have none.
 * @param {string} chunk @param {CodexState} state updated in place
 * @returns {Call[]}
 */
function codexCalls(chunk, state) {
  const calls = [];
  for (const line of chunk.split('\n')) {
    const context = line.includes('"turn_context"') || line.includes('"session_meta"');
    if (!context && !line.includes('"token_count"')) continue;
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
    if (PARTS.some((part) => call[part])) calls.push({ ...call, key: `codex:${record.timestamp}:${total}:${call.input}:${call.output}` });
  }
  return calls;
}

module.exports = { PARTS, claudeCalls, codexCalls };
