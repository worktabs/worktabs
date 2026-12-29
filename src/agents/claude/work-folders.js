// The folders a finished tool call of Claude's worked in (#738): where it edited a file, or
// where its command changed to. Only reading a file elsewhere does not count. The paths are
// those of the system the agent runs on. Pure, so it is tested without a shell.
const path = require('node:path');
const { gitBashPath } = require('../../usage/worktree-paths');

const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const CHANGE_FOLDER = /^(cd|pushd|chdir|set-location|sl)$/i;
const FOLDER_FLAGS = /^(\/d|--|-path|-literalpath)$/i;
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/g;
// Each folder costs a git process, so a long script gives its last ones only.
const MAX_FOLDERS = 10;

// The lines of a command without the text of its here-documents, which is data: a commit message
// or a script written to a file may mention any folder.
function withoutHeredocs(command) {
  const ends = [];
  return command.split('\n').filter((line) => {
    if (ends.length) {
      if (line.trim() === ends[0]) ends.shift();
      return false;
    }
    for (const match of line.matchAll(HEREDOC)) ends.push(match[2]);
    return true;
  }).join('\n');
}

// The commands of a shell line, each as its words without their quotes. Quoted text and comments
// start no command. One pass, as commands can be long.
function commandsOf(line) {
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
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const next = line[i + 1];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '\\' && next === '"') word += line[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === '\\' && (next === '"' || next === "'" || next === ' ')) {
      // Elsewhere a backslash is a Windows path's.
      word = (word ?? '') + line[++i];
    } else if (c === '#' && word === null) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++;
    } else if ('\n;&|(){}'.includes(c)) endCommand();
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
 * The folders a command changes into, and those it gives git with -C, in order.
 * @param {string} command @param {unknown} cwd the folder it started in
 * @param {typeof import('path').posix} paths
 */
function commandFolders(command, cwd, paths) {
  let current = typeof cwd === 'string' && paths.isAbsolute(cwd) ? cwd : null;
  /** @type {string[]} */
  const folders = [];
  for (const [name, ...args] of commandsOf(withoutHeredocs(command))) {
    if (CHANGE_FOLDER.test(name)) {
      // Unknown after `cd` alone, `cd -` or `cd $X`: what follows is not relative to the last.
      current = resolveFrom(paths, current, args.find((arg) => !FOLDER_FLAGS.test(arg)));
      if (current) folders.push(current);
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
      if (given && folder) folders.push(folder);
    }
  }
  return [...new Set(folders)].slice(-MAX_FOLDERS);
}

/**
 * The folders a hook's tool call worked in, in order. `win`: whether the agent runs on Windows.
 * @param {any} input @param {{ win: boolean }} system
 * @returns {string[]}
 */
function workFolders(input, { win }) {
  if (!['PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) return [];
  const paths = win ? path.win32 : path.posix;
  const tool = input.tool_input || {};
  if (EDITS.has(input.tool_name)) {
    const file = tool.file_path ?? tool.notebook_path;
    const target = typeof file === 'string' ? resolveFrom(paths, input.cwd, file) : null;
    return target ? [paths.dirname(target)] : [];
  }
  if (typeof tool.command !== 'string') return [];
  const folders = commandFolders(tool.command, input.cwd, paths);
  // A command that changes to none worked where the conversation is.
  if (folders.length) return folders;
  return typeof input.cwd === 'string' && input.cwd ? [input.cwd] : [];
}

module.exports = { commandFolders, workFolders };
