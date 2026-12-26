const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { git, makeRepo, tempDir } = require('./support');
const {
  commandPaths, folderKey, gitBashPath, worktreeFinder, worktreeLister,
} = require('../src/usage/worktree-paths');
const { claudeToolPaths, toolPaths } = require('../src/agents/claude/logs');
const { codexToolPaths } = require('../src/agents/codex/logs');
const { gitWorktrees } = require('../src/repos/worktrees');

test('Claude Code tool calls give their file, folder and notebook paths and the absolute paths in commands', () => {
  assert.deepEqual(toolPaths({ file_path: 'C:\\repos\\app\\src\\a.js', old_string: 'C:\\elsewhere' }), ['C:\\repos\\app\\src\\a.js']);
  assert.deepEqual(toolPaths({ path: '/home/me/app', pattern: '/home/me/other/**' }), ['/home/me/app']);
  assert.deepEqual(toolPaths({ notebook_path: '/home/me/app/n.ipynb' }), ['/home/me/app/n.ipynb']);
  assert.deepEqual(toolPaths({ command: 'cd /c/repos/app-task && git -C "C:/repos/app task" status > /dev/null', description: '/x' }),
    ['/c/repos/app-task', 'C:/repos/app task', '/dev/null']);
  // Relative paths name no worktree by themselves.
  assert.deepEqual(toolPaths({ file_path: 'src/a.js', path: '.', command: 'npm test -- test/a.test.js' }), []);
  assert.deepEqual(toolPaths(null), []);
  // Only tool calls count, one list each; a subagent's prompt is not a path it works in.
  assert.deepEqual(claudeToolPaths([
    { type: 'text', text: 'C:/repos/app' },
    { type: 'tool_use', name: 'Agent', input: { prompt: 'Work in C:/repos/app-task' } },
    { type: 'tool_use', name: 'Read', input: { file_path: 'C:/repos/app/a.js' } },
    { type: 'tool_use', name: 'Bash', input: { command: 'ls C:/repos/b' } },
  ]), [['C:/repos/app/a.js'], ['C:/repos/b']]);
  assert.deepEqual(claudeToolPaths('text'), []);
});

test('commands give quoted, flag and escaped paths, without trailing punctuation', () => {
  assert.deepEqual(commandPaths('git --git-dir=/srv/app/.git log; cat "/srv/my app/x" | (cd /srv/b)'), ['/srv/app/.git', '/srv/my app/x', '/srv/b']);
  // A path in code or JSON doubles its backslashes; prose ends a path with a period.
  assert.deepEqual(commandPaths('run("C:\\\\repos\\\\app\\\\x") then see C:/repos/b.'), ['C:\\repos\\app\\x', 'C:/repos/b']);
  // A drive path is not read again as a POSIX path from its colon, nor a relative one from a slash.
  assert.deepEqual(commandPaths('ls C:/x/y src/a/b'), ['C:/x/y']);
  assert.deepEqual(commandPaths(42), []);
});

test('Codex tool calls give their workdir first, then the paths in the command', () => {
  const shell = { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'cat /srv/other/a'], workdir: '/srv/app' }) };
  assert.deepEqual(codexToolPaths(shell), ['/srv/app', '/srv/other/a']);
  const exec = { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status', workdir: 'C:\\repos\\app' }) };
  assert.deepEqual(codexToolPaths(exec), ['C:\\repos\\app']);
  // Code mode runs a script that names the folder as `workdir`.
  const code = { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"git diff C:/repos/b/x", workdir:"C:/repos/app"})' };
  assert.deepEqual(codexToolPaths(code), ['C:/repos/app', 'C:/repos/b/x']);
  const patch = { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: /srv/app/a.js\n' };
  assert.deepEqual(codexToolPaths(patch), ['/srv/app/a.js']);
  assert.deepEqual(codexToolPaths({ type: 'local_shell_call', action: { command: ['ls'], working_directory: '/srv/app' } }), ['/srv/app']);
  assert.deepEqual(codexToolPaths({ type: 'function_call', arguments: 'not json /srv/app' }), ['/srv/app']);
  assert.deepEqual(codexToolPaths({ type: 'function_call', arguments: '[1]' }), []);
  assert.deepEqual(codexToolPaths({ type: 'message' }), []);
});

test('Windows paths match whatever their case, slashes or Git Bash spelling, in the longest worktree that holds them', () => {
  assert.equal(gitBashPath('/c/Users/me/app'), 'C:\\Users\\me\\app');
  assert.equal(gitBashPath('/d'), 'D:\\');
  assert.equal(gitBashPath('/home/me'), '/home/me');
  assert.equal(folderKey('C:/Repos/App/', true), 'c:\\repos\\app');
  const find = worktreeFinder([
    { folder: 'C:\\Repos\\App', branch: 'main' },
    { folder: 'C:\\Repos\\App\\.claude\\worktrees\\task', branch: 'task' },
    { folder: 'C:\\Repos\\App-fix', branch: 'fix/a' },
    { folder: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', branch: 'dev' },
  ], { win: true });
  assert.equal(find('c:/repos/app/src/a.js')?.branch, 'main');
  assert.equal(find('/c/repos/app-fix/src')?.branch, 'fix/a');
  assert.equal(find('C:\\Repos\\App\\.claude\\worktrees\\task\\x')?.branch, 'task');
  assert.equal(find('//wsl.localhost/ubuntu/home/me/app/x')?.branch, 'dev');
  // A folder that only shares a worktree's name, or none known, is no worktree's.
  assert.equal(find('C:/repos/app-other/x'), null);
  assert.equal(find('C:/Users/me/.claude/projects/x.jsonl'), null);
  assert.equal(find(''), null);
});

test('the lister asks git for the worktrees of repositories with usage, at most once per TTL, and the side bar for the rest', async (t) => {
  const dir = tempDir(t);
  const repo = makeRepo(dir, 'app');
  const task = path.join(dir, 'app-task');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/task', task);
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  const wsl = '\\\\wsl.localhost\\Ubuntu\\home\\me\\app';
  let clock = 0;
  let reads = 0;
  const list = worktreeLister({
    repos: () => [repo, other, wsl],
    cached: (folder) => (folder === repo ? undefined : [{ path: `${folder}-cached`, branch: null }]),
    read: (folder) => { reads++; return gitWorktrees(folder); },
    now: () => clock, ttl: 1000,
  });
  const used = new Set([repo, other, wsl].map((folder) => folderKey(folder)));
  const found = await list(used);
  assert.deepEqual(found.slice(0, 2).map((item) => [folderKey(item.folder), item.branch]), [[folderKey(repo), 'main'], [folderKey(task), 'feat/task']]);
  // `other` is no repository: git fails and the side bar's list stands. WSL is never asked.
  assert.deepEqual(found.slice(2), [{ folder: `${other}-cached`, branch: '' }, { folder: `${wsl}-cached`, branch: '' }]);
  assert.equal(reads, 2);
  await list(used);
  assert.equal(reads, 3, 'a good answer is kept; the failed one is asked again');
  clock = 2000;
  await list(new Set());
  assert.equal(reads, 3, 'without usage, the side bar\'s list stands, and one it has not listed is asked once an hour');
  await list(used);
  assert.equal(reads, 5);
  // Without usage yet and not listed by the side bar: asked, so a first read knows its worktrees.
  let first = 0;
  const unlisted = worktreeLister({ repos: () => [repo], cached: () => undefined, read: (folder) => { first++; return gitWorktrees(folder); }, now: () => clock });
  assert.equal((await unlisted(new Set())).length, 2);
  await unlisted(new Set());
  assert.equal(first, 1);
});
