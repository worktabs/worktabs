// Claude Code's logs, its transcripts, as the shared modules read them (providers.js): where they
// are, and the token usage and fix rounds in their lines. Only the usage fields, the model, the
// time, the working folder and its git branch, and the worktree the tool calls worked in leave
// these functions, never a prompt, a reply or a tool's input or output. Prompts are only counted.
// Testable without Electron.
const { PARTS, follow, place, count, text, folderOf, branchOf } = require('../../usage/usage-logs');
const { commandPaths, direct, isObject } = require('../../usage/worktree-paths');

/**
 * The paths a Claude Code tool call names: `file_path` (Read, Edit, Write), `path` (Grep, Glob),
 * `notebook_path`, and the absolute paths in a shell `command` (Bash, PowerShell, Monitor).
 * @param {unknown} input @returns {string[]}
 */
function toolPaths(input) {
  if (!isObject(input)) return [];
  const item = /** @type {Record<string, unknown>} */ (input);
  return [...direct(item.file_path), ...direct(item.notebook_path), ...direct(item.path), ...commandPaths(item.command)];
}

/**
 * The paths of each tool call in a Claude Code assistant message's content, one list per call.
 * @param {unknown} content @returns {string[][]}
 */
function claudeToolPaths(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((block) => block?.type === 'tool_use').map((block) => toolPaths(block.input)).filter((list) => list.length);
}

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
 * @param {import('../../usage/usage-logs').LogChunk} chunk @param {import('../../usage/usage-logs').WorktreeState} [state] updated in place
 * @param {import('../../usage/usage-logs').Resolve | null} [resolve] without it, calls keep the transcript's folder and branch
 * @param {import('../../usage/usage-logs').Prompt[]} [prompts] gets the fix rounds
 * @returns {import('../../usage/usage-logs').Call[]}
 */
function claudeCalls(chunk, state = {}, resolve = null, prompts = []) {
  /** @type {import('../../usage/usage-logs').Call[]} */
  const calls = [];
  for (const line of typeof chunk === 'string' ? chunk.split('\n') : chunk) {
    let record;
    if (typeof line !== 'string') record = line;
    else {
      // Most lines are tool results and attachments: skip them without parsing.
      const reply = line.includes('"usage"') && line.includes('"assistant"');
      if (!reply && !line.includes('"human"')) continue;
      try { record = JSON.parse(line); } catch { continue; }
      if (!reply && record?.type === 'assistant') continue;
    }
    if (record?.type !== 'assistant') {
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

module.exports = {
  // Where it keeps its files, and the variable that names another folder.
  home: { variable: 'CLAUDE_CONFIG_DIR', folder: '.claude' },
  folders: ['projects'],
  // A conversation's transcript, and its subagents' under <session>/subagents/.
  isLog: (name) => name.endsWith('.jsonl'),
  read: claudeCalls,
  // It writes a line for each content block of a reply, and a later read can get the rest of them.
  splitsReplies: true,
  // The hooks and the transcript's attachments count in `days` (harness-record.js).
  harness: { daysKey: 'days', counters: ['turns', 'tools'] },
  claudeCalls, claudeToolPaths, toolPaths,
};
