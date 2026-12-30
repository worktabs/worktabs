const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { commandFolders, workFolders } = require('../src/agents/claude/work-folders');

const { posix, win32 } = path;
const from = (command, cwd = '/src/app') => commandFolders(command, cwd, posix);

test('a command works in the folders it changes to, each from the one before', () => {
  assert.deepEqual(from('cd ../app-fix && npm test'), ['/src/app-fix']);
  assert.deepEqual(from('cd ../app-fix\ncd src; pushd ../test | cat'), ['/src/app-fix', '/src/app-fix/src', '/src/app-fix/test']);
  assert.deepEqual(from('(cd "/tmp/my repo" && make) || { Set-Location -LiteralPath \'/srv/x\'; }'), ['/tmp/my repo', '/srv/x']);
  assert.deepEqual(from('sl -Path /a; chdir -- b'), ['/a', '/a/b']);
  assert.deepEqual(from('cd /src/app/.claude/worktrees/task'), ['/src/app/.claude/worktrees/task']);
  assert.deepEqual(from('cd my\\ repo'), ['/src/app/my repo']);
});

test('cd - and popd go back', () => {
  assert.deepEqual(from('pushd wt/a; make; popd; (cd wt/b && make)'), ['/src/app/wt/a', '/src/app', '/src/app/wt/b']);
  assert.deepEqual(from('pushd /a; pushd b; popd; popd; cd c'), ['/a', '/a/b', '/src/app', '/src/app/c']);
  assert.deepEqual(from('cd /a; (cd b; cd -; cd c); cd -; cd d'), ['/a', '/a/b', '/a/c', '/src/app', '/src/app/d']);
  assert.deepEqual(from('pushd /a; popd +1; cd b'), ['/a']);
});

test('a subshell changes no folder for what follows it', () => {
  assert.deepEqual(from('(cd wt/a && make); (cd wt/b && make)'), ['/src/app/wt/a', '/src/app/wt/b']);
  assert.deepEqual(from('cd /w; (cd a; (cd b); cd c); n=$(cd d && ls); cd e'), ['/w', '/w/a', '/w/a/b', '/w/a/c', '/w/d', '/w/e']);
  assert.deepEqual(from('(cd $X; cd a); cd b'), ['/src/app/b']);
  assert.deepEqual(from('case $1 in a) cd x;; esac; cd y'), ['/src/app/x', '/src/app/x/y']);
});

test('git -C names a folder, and reading a path does not', () => {
  assert.deepEqual(from('git -C ../app-fix status'), ['/src/app-fix']);
  assert.deepEqual(from('git -c core.quotepath=false --no-pager -C "/a b" log'), ['/a b']);
  assert.deepEqual(from('cd /w && git -C sub diff'), ['/w', '/w/sub']);
  assert.deepEqual(from('cat /src/other/file; ls /src/other; git log -C /src/other'), []);
});

test('quoted text, comments and here-documents change no folder', () => {
  assert.deepEqual(from('echo "a; cd /quoted" \'(cd /single)\' # ; cd /comment'), []);
  assert.deepEqual(from('git commit -m "$(cat <<\'EOF\'\nfix: it\'s "done\n\ncd /body\nEOF\n)"\ncd /after'), ['/after']);
  assert.deepEqual(from('# don\'t\ncd /real'), ['/real']);
  assert.deepEqual(from('cat > f <<\\EOF\ncd /body\nEOF\ncat <<"END X"\ncd /body\nEND X\ncd /after'), ['/after']);
  assert.deepEqual(from('echo $((1<<n))\ncd /after'), ['/after']);
});

test('a command counts after what may stand before its name', () => {
  assert.deepEqual(from('GIT_EDITOR=true git -C ../x rebase --continue'), ['/src/x']);
  assert.deepEqual(from('for t in a; do cd ../x; done; if ! cd ../y; then time git -C /z log; fi'), ['/src/x', '/src/y', '/z']);
});

test('a folder the shell would expand is skipped, with what is relative to it', () => {
  assert.equal(from('cd $ROOT && cd src'), null);
  assert.equal(from('cd ~/x; cd `pwd`; cd ${HOME}/y; cd'), null);
  assert.deepEqual(from('cd $ROOT; cd sub; cd /known; cd sub'), ['/known', '/known/sub']);
});

test('Windows commands take Windows and Git Bash paths', () => {
  const windows = (command) => commandFolders(command, 'C:\\src\\app', win32);
  assert.deepEqual(windows('cd ../app-fix && git status'), ['C:\\src\\app-fix']);
  assert.deepEqual(windows('cd /c/src/app-two; cd /d D:\\work'), ['C:\\src\\app-two', 'D:\\work']);
  assert.deepEqual(windows('git -C "C:/src/app three" log'), ['C:\\src\\app three']);
  assert.deepEqual(windows('cd C:\\Users\\RUNNER~1\\x'), ['C:\\Users\\RUNNER~1\\x']);
});

test('only a finished tool call that edits or runs a command counts', () => {
  const call = (tool_name, tool_input, hook_event_name = 'PostToolUse') =>
    workFolders({ hook_event_name, tool_name, tool_input, cwd: '/src/app' }, { win: false });
  assert.deepEqual(call('Edit', { file_path: '/src/app-fix/lib/a.js' }), ['/src/app-fix/lib']);
  assert.deepEqual(call('Write', { file_path: 'docs/a.md' }, 'PostToolUseFailure'), ['/src/app/docs']);
  assert.deepEqual(call('NotebookEdit', { notebook_path: '/src/nb/a.ipynb' }), ['/src/nb']);
  assert.deepEqual(call('Bash', { command: 'npm test' }), ['/src/app']);
  assert.deepEqual(call('PowerShell', { command: 'cd /w' }), ['/w']);
  for (const tool of ['Read', 'Grep', 'Glob']) assert.deepEqual(call(tool, { file_path: '/src/other/a', path: '/src/other' }), []);
  assert.deepEqual(call('Bash', { command: 'cd /w' }, 'PreToolUse'), []);
  assert.deepEqual(call('Bash', null), []);
});

// Recorded from Claude Code 2.1.358: PreToolUse has the cwd before the command, PostToolUse the one
// after it, which goes back when the folder is outside those Claude may use.
test('a relative folder is read from where the command began', () => {
  const ran = (command, startedIn, cwd) =>
    workFolders({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, cwd }, { win: false, startedIn });
  assert.deepEqual(ran('cd .claude/worktrees/task && ls', '/app', '/app/.claude/worktrees/task'), ['/app/.claude/worktrees/task']);
  assert.deepEqual(ran('cd ../../.. && ls', '/app/.claude/worktrees/task', '/app'), ['/app']);
  assert.deepEqual(ran('cd ../app-fix && ls', '/app', '/app'), ['/app-fix']);
  assert.deepEqual(ran('cd "$TASK" && ls', '/app', '/app/task'), ['/app/task']);
  assert.deepEqual(ran('cd "$TASK" && ls', '/app', '/app'), []);
});

test('a very long command is parsed in one pass', () => {
  const start = performance.now();
  from(`${'<<x '.repeat(5000)}\nx\n${'"'.repeat(100001)}${' cd'.repeat(100000)}`);
  from('cd '.repeat(100000) + 'git -C '.repeat(100000));
  from('pushd a;('.repeat(20000));
  assert.ok(performance.now() - start < 3000);
});
