const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { commitSubjectProblem, helperVersionProblem, runsGitCommit, runHook } = require('../.claude/hooks/checks');
const { git, makeRepo, tempDir } = require('./support');

const SCRIPT = path.join(__dirname, '..', '.claude', 'hooks', 'checks.js');

// A repository whose main has the helper at 1.0.0, on a branch made from it.
function helperRepo(t) {
  const repo = makeRepo(tempDir(t));
  fs.mkdirSync(path.join(repo, 'helper-extension'));
  writeManifest(repo, '1.0.0');
  fs.writeFileSync(path.join(repo, 'helper-extension', 'extension.js'), 'exports.activate = () => {};\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'feat: add the helper');
  git(repo, 'switch', '-q', '-c', 'feat/change');
  return repo;
}

function writeManifest(repo, version) {
  fs.writeFileSync(path.join(repo, 'helper-extension', 'package.json'), `${JSON.stringify({ name: 'helper', version }, null, 2)}\n`);
}

// Runs the script as Claude Code does: the hook input on stdin.
function run(name, input) {
  return spawnSync(process.execPath, [SCRIPT, name], { input: JSON.stringify(input), encoding: 'utf8' });
}

test('commit titles need a prefix from cliff.toml', () => {
  for (const subject of ['feat: add a thing', 'fix(sidebar): keep the row', 'feat!: drop the old key', 'chore(release): v1.2.3', 'Merge branch main']) {
    assert.equal(commitSubjectProblem(subject), null, subject);
  }
  for (const subject of ['add a thing', 'Feat: add a thing', 'feature: add a thing', 'fix:no space', 'wip']) {
    assert.match(commitSubjectProblem(subject), /no Conventional Commits prefix/, subject);
  }
});

test('only commands that run git commit are checked', () => {
  assert.ok(runsGitCommit('git commit -m "feat: x"'));
  assert.ok(runsGitCommit('git add . && git commit --amend --no-edit'));
  assert.ok(runsGitCommit('git -c user.name=a commit -q'));
  assert.ok(!runsGitCommit('git log --grep commit'));
  assert.ok(!runsGitCommit('git -C ../other commit -m x'));
  assert.ok(!runsGitCommit('echo commit'));
  assert.ok(!runsGitCommit(undefined));
});

test('the helper version must change with the helper', () => {
  const state = (changedFiles, version) => ({ changedFiles, baseVersion: '1.0.0', version });
  assert.match(helperVersionProblem(state(['helper-extension/extension.js'], '1.0.0')), /extension\.js.*still 1\.0\.0/);
  assert.equal(helperVersionProblem(state(['helper-extension/extension.js'], '1.0.1')), null);
  // The manifest declares commands and menus, so changing it needs a bump too; the bump alone passes.
  assert.match(helperVersionProblem(state(['helper-extension/package.json'], '1.0.0')), /package\.json.*still 1\.0\.0/);
  assert.equal(helperVersionProblem(state(['helper-extension/package.json'], '1.0.1')), null);
  assert.equal(helperVersionProblem(state(['src/main.js'], '1.0.0')), null);
  // Without a version at the merge base (a new helper), there is nothing to compare.
  assert.equal(helperVersionProblem({ changedFiles: ['helper-extension/a.js'], baseVersion: null, version: '1.0.0' }), null);
  const many = Array.from({ length: 7 }, (_, i) => `helper-extension/f${i}.js`);
  assert.match(helperVersionProblem(state(many, '1.0.0')), /and 2 more/);
});

test('the Stop hook blocks a helper change without a bump, then lets the agent stop', (t) => {
  const repo = helperRepo(t);
  assert.equal(run('stop', { cwd: repo }).status, 0, 'nothing changed yet');

  fs.appendFileSync(path.join(repo, 'helper-extension', 'extension.js'), '// changed\n');
  const blocked = run('stop', { cwd: repo });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /helper-extension\/extension\.js.*still 1\.0\.0/);
  assert.equal(run('stop', { cwd: repo, stop_hook_active: true }).status, 0);

  // Committed changes count too, and a new file as much as a changed one.
  git(repo, 'commit', '-q', '-am', 'feat: change the helper');
  fs.writeFileSync(path.join(repo, 'helper-extension', 'new.js'), '\n');
  assert.match(run('stop', { cwd: repo }).stderr, /extension\.js, helper-extension\/new\.js/);

  writeManifest(repo, '1.0.1');
  assert.equal(run('stop', { cwd: repo }).status, 0);
});

test('the Stop hook blocks a manifest change without a bump', (t) => {
  const repo = helperRepo(t);
  const manifest = path.join(repo, 'helper-extension', 'package.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ name: 'helper', version: '1.0.0', activationEvents: ['*'] }, null, 2)}\n`);
  assert.match(run('stop', { cwd: repo }).stderr, /helper-extension\/package\.json.*still 1\.0\.0/);
});

test('the PostToolUse hook reports a commit title without a prefix', (t) => {
  const repo = helperRepo(t);
  const after = (command) => run('post-commit', { cwd: repo, tool_name: 'Bash', tool_input: { command } });
  assert.equal(after('git commit -m "feat: add the helper"').status, 0);

  fs.writeFileSync(path.join(repo, 'notes.md'), 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'add notes');
  const reported = after('git commit -m "add notes"');
  assert.equal(reported.status, 2);
  assert.match(reported.stderr, /"add notes" has no Conventional Commits prefix/);
  // Other commands do not read HEAD at all.
  assert.equal(after('git status').status, 0);
});

test('the hooks never block because of their own failures', (t) => {
  const notRepo = tempDir(t);
  assert.equal(run('stop', { cwd: notRepo }).status, 0);
  assert.equal(run('post-commit', { cwd: notRepo, tool_input: { command: 'git commit -m x' } }).status, 0);
  assert.equal(run('unknown', {}).status, 0);
  const garbage = spawnSync(process.execPath, [SCRIPT, 'stop'], { input: 'not json', encoding: 'utf8' });
  assert.equal(garbage.status, 0);
  assert.equal(runHook('stop', { cwd: notRepo, stop_hook_active: true }), null);
});

test('settings.json runs the hooks the script knows', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude', 'settings.json'), 'utf8'));
  const commands = Object.values(settings.hooks).flat().flatMap((group) => group.hooks.map((hook) => hook.command));
  assert.ok(commands.some((command) => /checks\.js stop$/.test(command)));
  assert.ok(commands.some((command) => /checks\.js post-commit /.test(command)));
  assert.equal(settings.hooks.PostToolUse[0].matcher, 'Bash|PowerShell');
});
