// The folders a finished tool call of Claude's worked in (#738): an edited file's, those a command
// changes to or gives git -C, else the command's own. Only reading a file elsewhere does not count.
const path = require('node:path');
const { gitBashPath } = require('../../usage/worktree-paths');

const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const CHANGE_FOLDER = /^(cd|pushd|chdir|set-location|sl)$/i;
const FOLDER_FLAGS = /^(\/d|--|-path|-literalpath)$/i;
// Not a shift, as in $((1<<n)).
const HEREDOC = /(?<![<\d])<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w-]*))/g;
// What may stand before a command's name.
const PREFIX = /^(if|then|elif|else|while|until|do|!|time|command|env|[A-Za-z_]\w*=.*)$/s;
// Each folder costs a git process, so a long script gives its last ones only.
const MAX_FOLDERS = 10;

// A command without the text of its here-documents, which is data: a commit message may mention any
// folder.
function withoutHeredocs(command) {
  const ends = [];
  return command.split('\n').filter((line) => {
    if (ends.length) {
      if (line.trim() === ends[0]) ends.shift();
      return false;
    }
    for (const match of line.matchAll(HEREDOC)) ends.push(match[1] ?? match[2] ?? match[3]);
    return true;
  }).join('\n');
}

// The commands of a shell script, each as its words without their quotes, with ['('] and [')'] around
// those of a subshell. One pass, as scripts can be long.
function commandsOf(script) {
  /** @type {string[][]} */
  const commands = [];
  /** @type {string[]} */
  let words = [];
  /** @type {string | null} */
  let word = null;
  let quote = '';
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    const next = script[i + 1];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '\\' && next === '"') word += script[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === '\\' && (next === '"' || next === "'" || next === ' ')) {
      // Elsewhere a backslash is a Windows path's.
      word = (word ?? '') + script[++i];
    } else if (c === '#' && word === null) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if ('\n;&|(){}'.includes(c)) {
      endCommand();
      if (c === '(' || c === ')') commands.push([c]);
    }
    else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else word = (word ?? '') + c;
  }
  endCommand();
  return commands;
}

// `target` as an absolute path, from `current`. Null when it cannot be told: the shell would
// expand it, or it is relative to a folder that is not known.
function resolveFrom(paths, current, target) {
  if (!target || target === '-' || /^~|[$`]/.test(target)) return null;
  const spelled = paths === path.win32 ? gitBashPath(target) : target;
  if (paths.isAbsolute(spelled)) return paths.resolve(current || spelled, spelled);
  return current ? paths.resolve(current, spelled) : null;
}

/**
 * The folders a command changes into, and those it gives git with -C, in order. Null when it names
 * some but none can be told.
 * @param {string} command @param {unknown} cwd the folder it started in
 * @param {typeof import('path').posix} paths
 */
function commandFolders(command, cwd, paths) {
  let current = typeof cwd === 'string' && paths.isAbsolute(cwd) ? cwd : null;
  /** @type {string[]} */
  const folders = [];
  let unknown = false;
  // Where each open subshell began: its changes end with it.
  /** @type {(string | null)[]} */
  const outer = [];
  const add = (folder) => {
    if (folder) folders.push(folder);
    else unknown = true;
  };
  for (const words of commandsOf(withoutHeredocs(command))) {
    if (words[0] === '(') outer.push(current);
    // A `case` pattern closes none.
    else if (words[0] === ')' && outer.length) current = outer.pop() ?? null;
    const start = words.findIndex((word) => !PREFIX.test(word));
    if (start < 0) continue;
    const [name, ...args] = words.slice(start);
    if (CHANGE_FOLDER.test(name)) {
      current = resolveFrom(paths, current, args.find((arg) => !FOLDER_FLAGS.test(arg)));
      add(current);
    } else if (/^git(\.exe)?$/i.test(name)) {
      let folder = current;
      let given = false;
      for (let i = 0; i < args.length && args[i].startsWith('-'); i++) {
        if (args[i] === '-c') i++;
        else if (args[i] === '-C') {
          folder = resolveFrom(paths, folder, args[++i]);
          given = true;
        }
      }
      if (given) add(folder);
    }
  }
  if (unknown && !folders.length) return null;
  return [...new Set(folders)].slice(-MAX_FOLDERS);
}

/**
 * The folders a hook's tool call worked in, in order. `startedIn`: the cwd of its PreToolUse, as
 * PostToolUse carries the one the command left behind.
 * @param {any} input @param {{ win: boolean, startedIn?: unknown }} system
 * @returns {string[]}
 */
function workFolders(input, { win, startedIn = input.cwd }) {
  if (!['PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) return [];
  const paths = win ? path.win32 : path.posix;
  const tool = input.tool_input || {};
  if (EDITS.has(input.tool_name)) {
    const file = tool.file_path ?? tool.notebook_path;
    const target = typeof file === 'string' ? resolveFrom(paths, input.cwd, file) : null;
    return target ? [paths.dirname(target)] : [];
  }
  if (typeof tool.command !== 'string') return [];
  const folders = commandFolders(tool.command, startedIn, paths);
  // Where a command that changed folder ends is known even when its text does not say.
  const own = typeof input.cwd === 'string' && input.cwd && (input.cwd !== startedIn || folders?.length === 0);
  return [...new Set([...(folders || []), ...(own ? [input.cwd] : [])])];
}

module.exports = { commandFolders, workFolders };
