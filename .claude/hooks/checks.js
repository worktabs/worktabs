// Claude Code hooks that check two rules of AGENTS.md with a program instead of the agent's memory
// (.claude/settings.json runs them):
//   node checks.js stop          (Stop) helper-extension/ changed, but its version did not
//   node checks.js post-commit   (PostToolUse on Bash and PowerShell) a commit title has no prefix
// PostToolUse comes after every shell command, so settings.json passes only the inputs that
// mention "commit" on to node: the shell that runs the hook is there anyway, node is not.
// A hook reports a problem on stderr with exit code 2, which Claude Code shows to the agent. Any
// failure of the hook itself (no git, no merge base, input it does not know) exits 0: a broken
// check must never stop the agent's work.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// The prefixes of cliff.toml's commit_parsers, which build the CHANGELOG.
const PREFIXES = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore'];
const PREFIX = new RegExp(`^(${PREFIXES.join('|')})(\\([^)]+\\))?!?: \\S`);
const HELPER = 'helper-extension/';
const HELPER_MANIFEST = 'helper-extension/package.json';

/**
 * The problem with a commit title, or null. Merge commits keep git's own title (cliff.toml skips
 * them).
 * @param {string} subject
 * @returns {string | null}
 */
function commitSubjectProblem(subject) {
  if (!subject || /^Merge /.test(subject) || PREFIX.test(subject)) return null;
  return `The commit title "${subject}" has no Conventional Commits prefix (${PREFIXES.map((p) => `${p}:`).join(', ')}). `
    + 'git-cliff builds the CHANGELOG from it (.github/CONTRIBUTING.md). Amend the commit with a prefixed title.';
}

/**
 * Whether a shell command runs `git commit`, so the title of HEAD is worth reading after it.
 * `git -C <dir> commit` commits elsewhere and is left alone.
 * @param {string} command
 */
function runsGitCommit(command) {
  return /(^|[\s;&|(])git(\s+-c\s+\S+)*\s+commit\b/.test(command || '');
}

/**
 * The problem with the helper's version, or null. The manifest counts as a change too: it declares
 * the activation events, commands, and menus. A bump changes the version, so it passes by itself.
 * @param {{ changedFiles: string[], baseVersion: string | null, version: string | null }} state
 * @returns {string | null}
 */
function helperVersionProblem({ changedFiles, baseVersion, version }) {
  const changed = changedFiles.filter((file) => file.startsWith(HELPER));
  if (!changed.length || !baseVersion || !version || version !== baseVersion) return null;
  const listed = changed.slice(0, 5).join(', ') + (changed.length > 5 ? `, and ${changed.length - 5} more` : '');
  return `This branch changes ${listed}, but "version" in ${HELPER_MANIFEST} is still ${version}. `
    + 'The app reinstalls the helper in each tab only when the version changes (AGENTS.md, Rules). Bump it.';
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function lines(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

function versionOf(json) {
  try {
    return JSON.parse(json).version || null;
  } catch {
    return null;
  }
}

// Where the branch left main: origin/main when it is there, so a stale local main does not count
// changes that are already merged. On main itself, this is HEAD and only uncommitted work counts.
function mergeBase(cwd) {
  for (const ref of ['origin/main', 'main']) {
    try {
      return git(cwd, 'merge-base', 'HEAD', ref);
    } catch {}
  }
  return null;
}

/** @param {string} cwd */
function helperState(cwd) {
  const base = mergeBase(cwd);
  if (!base) return null;
  const root = git(cwd, 'rev-parse', '--show-toplevel');
  let baseManifest = null;
  try {
    baseManifest = git(root, 'show', `${base}:${HELPER_MANIFEST}`);
  } catch {}
  let manifest = null;
  try {
    manifest = fs.readFileSync(path.join(root, HELPER_MANIFEST), 'utf8');
  } catch {}
  return {
    // Committed, staged, and unstaged changes against the merge base, and new files.
    changedFiles: [
      ...lines(git(root, 'diff', '--name-only', base, '--', HELPER)),
      ...lines(git(root, 'ls-files', '--others', '--exclude-standard', '--', HELPER)),
    ],
    baseVersion: baseManifest && versionOf(baseManifest),
    version: manifest && versionOf(manifest),
  };
}

/**
 * Runs one hook on its input (the JSON Claude Code writes to stdin), and gives the message to show
 * the agent, or null.
 * @param {string} name
 * @param {any} input
 * @returns {string | null}
 */
function runHook(name, input) {
  const cwd = input?.cwd || process.cwd();
  if (name === 'stop') {
    // Claude Code sets this when the agent is already continuing because of a Stop hook. Letting
    // it stop then keeps a check the agent cannot satisfy from looping forever.
    if (input?.stop_hook_active) return null;
    const state = helperState(cwd);
    return state && helperVersionProblem(state);
  }
  if (name === 'post-commit') {
    if (!runsGitCommit(input?.tool_input?.command)) return null;
    return commitSubjectProblem(git(cwd, 'log', '-1', '--format=%s'));
  }
  return null;
}

function main() {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (text += chunk));
  process.stdin.on('end', () => {
    let message = null;
    try {
      message = runHook(process.argv[2], JSON.parse(text || '{}'));
    } catch {}
    if (!message) process.exit(0);
    process.stderr.write(`${message}\n`);
    process.exit(2);
  });
}

if (require.main === module) main();

module.exports = { commitSubjectProblem, helperVersionProblem, runsGitCommit, runHook };
