// Which worktree a conversation works in, from the paths in its tool calls (#450). Claude Code
// writes the folder a conversation started in as `cwd` and `gitBranch` on every line, and Codex
// its `cwd`, so a conversation in the main worktree that edits another worktree by its path, `cd`
// or `git -C` would put all its tokens on the main worktree's branch. token-usage.js follows the
// paths instead: the worktree the latest tool call pointed into, among the worktrees known.
// Only the folder and branch found leave this module, never a tool's input.
// Testable without Electron.
const path = require('node:path');
const { mapLimit } = require('../util');
const { parseLinuxPath, windowsPath } = require('../wsl/wsl');

/** @typedef {{ folder: string, branch: string }} Worktree a worktree as the app spells it, with its branch ('' for none) */

// How long a repository's `git worktree list` is used before git is asked again.
const LIST_TTL = 5 * 60 * 1000;
// The same for a repository without usage yet that the side bar has not listed.
const UNLISTED_TTL = 60 * 60 * 1000;

/**
 * One spelling of a folder for comparisons, as keyOf in usage-view.js: WSL folders as
 * \\wsl.localhost\..., others resolved, in lower case. `win` picks Windows' rules on another
 * platform, for the tests.
 * @param {string} folder @param {boolean} [win]
 */
function folderKey(folder, win = process.platform === 'win32') {
  const wsl = parseLinuxPath(folder);
  if (wsl) return windowsPath(wsl.distro, wsl.path).toLowerCase();
  return (win ? path.win32 : path).resolve(folder).toLowerCase();
}

// Whether `child` is `parent` or inside it. Both are keys (folderKey).
function within(child, parent) {
  if (!parent || !child.startsWith(parent)) return false;
  return child.length === parent.length || /[\\/]$/.test(parent) || /[\\/]/.test(child[parent.length]);
}

// Git Bash's spelling of a Windows path (/c/Users/...) as Windows spells it (C:\Users\...).
function gitBashPath(p) {
  const match = /^\/([a-z])(?:\/(.*))?$/i.exec(p);
  return match ? `${match[1].toUpperCase()}:\\${(match[2] || '').replace(/\//g, '\\')}` : p;
}

// A drive (C:\ or C:/), a UNC path (\\wsl.localhost\...) or a POSIX root (also Git Bash's /c/).
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/])/;
const START = String.raw`(?:[A-Za-z]:[\\/]|[\\/])`;
// A quoted path, which may hold spaces; a bare one ends at a space or a shell or code delimiter.
// A bare path starts a word: after a space, `=` (--flag=/x), or an opening bracket or operator.
const QUOTED = new RegExp(String.raw`(["'\`])(${START}[^"'\`\r\n]*)\1`, 'g');
const BARE = new RegExp(String.raw`(?<![^\s=(,;|&<>{[])${START}[^\s"'\`;|&<>(),\]}]*`, 'g');
// Codex's code mode passes the folder of a command as `workdir: "..."` in the code it runs.
const WORKDIR = /\bworkdir["']?\s*:\s*(["'`])([^"'`\r\n]+)\1/g;

// A path as the agent meant it: a string in code or JSON doubles its backslashes, and prose
// ends a path with a period or colon.
function cleanPath(p) {
  const unescaped = p.slice(2).includes('\\\\') ? p.replace(/\\\\/g, '\\') : p;
  return unescaped.replace(/[.:,]+$/, '');
}

/**
 * The absolute paths in a shell command or in code, in the order they come: `cd X`, `git -C X`
 * and any other absolute path.
 * @param {unknown} text @returns {string[]}
 */
function commandPaths(text) {
  if (typeof text !== 'string' || !text) return [];
  /** @type {[number, string][]} */
  const found = [];
  for (const match of text.matchAll(QUOTED)) found.push([match.index + 1, match[2]]);
  for (const match of text.matchAll(BARE)) found.push([match.index, match[0]]);
  // A `workdir` names the command's folder: it comes first.
  const paths = [...[...text.matchAll(WORKDIR)].map((match) => match[2]), ...found.sort((a, b) => a[0] - b[0]).map(([, p]) => p)];
  return [...new Set(paths.map(cleanPath))].filter((p) => ABSOLUTE.test(p));
}

const direct = (value) => (typeof value === 'string' && ABSOLUTE.test(value) ? [cleanPath(value)] : []);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const commandText = (value) => (Array.isArray(value) ? value.filter((part) => typeof part === 'string').join(' ') : value);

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
 * Finds the worktree a folder lies in: the longest of `worktrees` that holds it, so a nested
 * worktree (.claude/worktrees/<task>) wins over the main worktree around it.
 * @param {Worktree[]} worktrees @param {{ win?: boolean }} [options]
 * @returns {(folder: string) => Worktree | null}
 */
function worktreeFinder(worktrees, { win } = {}) {
  const sorted = worktrees.filter((item) => item.folder)
    .map((item) => ({ item, key: folderKey(item.folder, win) })).sort((a, b) => b.key.length - a.key.length);
  return (folder) => {
    if (!folder) return null;
    const key = folderKey(win ? gitBashPath(folder) : folder, win);
    return sorted.find((entry) => within(key, entry.key))?.item || null;
  };
}

/**
 * The worktrees of the listed repositories with their branches, for worktreeFinder. A repository
 * on this machine with token usage (`used`, keys) is asked with `git worktree list` (`read`) at most
 * once per LIST_TTL. One without usage gives the side bar's last list (`cached`), or, when the side
 * bar has none, is asked at most once per UNLISTED_TTL, so a conversation's first reads already
 * know its worktrees. Those in WSL or on SSH hosts always give the side bar's list, so reading
 * usage starts no distribution.
 * @param {{ repos: () => string[], cached: (repo: string) => { path: string, branch?: string | null }[] | undefined,
 *   read: (repo: string) => Promise<{ path: string, branch?: string | null }[]>, now?: () => number, ttl?: number }} options
 * @returns {(used: Set<string>) => Promise<Worktree[]>}
 */
function worktreeLister({ repos, cached, read, now = Date.now, ttl = LIST_TTL }) {
  /** @type {Map<string, { at: number, items: { path: string, branch?: string | null }[] }>} */
  const fresh = new Map();
  return async (used) => {
    const lists = await mapLimit(repos(), 4, async (repo) => {
      const key = folderKey(repo);
      const listed = cached(repo);
      if (parseLinuxPath(repo) || (!used.has(key) && listed)) return listed || [];
      const known = fresh.get(key);
      if (known && now() - known.at < (used.has(key) ? ttl : UNLISTED_TTL)) return known.items;
      try {
        const items = await read(repo);
        fresh.set(key, { at: now(), items });
        return items;
      } catch {
        return cached(repo) || [];
      }
    });
    return lists.flat().filter((item) => item?.path).map((item) => ({ folder: item.path, branch: item.branch || '' }));
  };
}

module.exports = {
  claudeToolPaths, codexToolPaths, commandPaths, folderKey, gitBashPath, toolPaths, within, worktreeFinder, worktreeLister,
};
