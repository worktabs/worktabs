// What the readers of the agents' logs share (each agent's logs.js): a call and a fix round, and
// the worktree a log's conversation works in. Only the usage fields, the model, the time, the
// working folder and its git branch, and the worktree the tool calls worked in
// (worktree-paths.js) leave the readers, never a prompt, a reply or a tool's input or output.
// Prompts are only counted: the fields that say a line is one the user sent and that a turn ended
// are read, never its text. Testable without Electron.

/**
 * A chunk of complete log lines, or the core's parsed usage fields with any lines left for the
 * provider's own reader at their original position.
 * @typedef {string | (string | Record<string, any>)[]} LogChunk
 */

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

module.exports = { PARTS, follow, place, count, text, folderOf, branchOf };
