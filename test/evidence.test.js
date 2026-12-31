// The evidence kept for a readiness report (scripts/evidence.js).
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'evidence.js');
const PLAYBOOK = path.join(__dirname, '..', '.agents', 'playbooks', 'refactoring-round.md');
const HEADINGS = (fs.readFileSync(PLAYBOOK, 'utf8').split('## Readiness report')[1].match(/\*\*[A-Z].+?\*\*/g) || []).join('\n');

function fixture(t) {
  const dir = tempDir(t);
  const repo = makeRepo(dir);
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'switch', '-qc', 'task');
  git(repo, 'remote', 'add', 'origin', repo);
  const folder = path.join(dir, 'evidence');
  const report = path.join(dir, 'report.md');
  const evidence = (action, ...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, action, folder, ...args], { cwd: repo, encoding: 'utf8' });
    return { status, stdout, stderr };
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const commit = (message) => {
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', message);
    return git(repo, 'rev-parse', 'HEAD').trim();
  };
  const rows = () => evidence('table', 'main').stdout.trim().split('\n').slice(2).map((row) => row.split(' | ').map((cell) => cell.replace(/^\| | \|$/g, '')));
  /** Checks a filled-in report with the current table, and `more` text, for the pull request at `pull`. */
  const check = (more = git(repo, 'rev-parse', 'HEAD'), pull = 'HEAD') => {
    git(repo, 'update-ref', 'refs/pull/7/head', pull);
    fs.writeFileSync(report, `${evidence('table').stdout}\n${HEADINGS}\n${more}\n`);
    return evidence('check', report, '7');
  };
  return { repo, folder, report, evidence, write, commit, rows, check };
}

test('a result names the commit it ran on and the files changed since', (t) => {
  const { evidence, write, commit, rows, repo } = fixture(t);
  write('a.js', '1');
  const first = commit('feat: a').slice(0, 7);
  assert.equal(evidence('run', 'Works', '--', process.execPath, '-e', '').status, 0);
  assert.equal(evidence('add', 'Cleanup', 'HEAD', 'nothing | left').status, 0);
  assert.deepEqual(rows(), [['Works', 'passed', first, 'None'], ['Cleanup', 'nothing \\| left', first, 'None']]);
  // What ran before a commit holds for it if the commit has the same content.
  write('b.js', '2');
  evidence('run', 'Works', '--', process.execPath, '-e', '');
  assert.deepEqual(rows()[0], ['Works', 'passed', `${first} and uncommitted changes`, '`b.js`']);
  assert.equal(git(repo, 'status', '--porcelain').trim(), '?? b.js');
  commit('feat: b');
  assert.deepEqual(rows(), [['Works', 'passed', `${first} and uncommitted changes`, 'None'], ['Cleanup', 'nothing \\| left', first, '`b.js`']]);
  // A verdict or a macOS run comes back after the next commit.
  evidence('add', 'Verdict', first, 'PASS');
  assert.deepEqual(rows()[2], ['Verdict', 'PASS', first, '`b.js`']);
});

test('a result is what the command printed, and a failed run stays one', (t) => {
  const { evidence, folder, rows } = fixture(t);
  const print = (code, ...lines) => ['--', process.execPath, '-e', `console.log(${JSON.stringify(lines.join('\n'))}); process.exitCode = ${code}`];
  assert.equal(evidence('run', 'Tests', ...print(1, 'ℹ pass 3', 'ℹ fail 1', 'ℹ skipped 2')).status, 1);
  assert.equal(rows()[0][1], '3 pass, 1 fail, 2 skipped (exit 1)');
  assert.match(evidence('table', 'main').stderr, /PROBLEM Tests: 3 pass, 1 fail/);
  evidence('run', 'Lint', ...print(2));
  evidence('run', 'Tests', ...print(0, 'ℹ pass 4', 'ℹ fail 0', 'ℹ skipped 2'));
  assert.deepEqual(rows().map((row) => row[1]), ['4 pass, 0 fail, 2 skipped, after 1 without a pass', 'failed (exit 2)']);
  assert.equal(fs.readdirSync(folder).filter((file) => file.startsWith('Tests-')).length, 2);
});

test('a run without a result replaces an earlier pass', (t) => {
  const { evidence, rows } = fixture(t);
  const pass = () => evidence('run', 'Works', '--', process.execPath, '-e', '');
  pass();
  assert.equal(evidence('run', 'Works', '--', 'no-such-program').status, 1);
  assert.equal(rows()[0][1], 'did not start');
  // The failure on this content stays in view.
  pass();
  assert.equal(rows()[0][1], 'passed, after 1 without a pass');
  assert.equal(evidence('run', 'Works', '--', process.execPath, '-e', 'require("fs").writeFileSync("new.js", "")').status, 1);
  assert.match(rows()[0][1], /^no result, because the files changed/);
});

test('a check that should fail counts when it fails', (t) => {
  const { evidence, rows, check } = fixture(t);
  assert.equal(evidence('fails', 'Old code', '--', process.execPath, '-e', 'process.exitCode = 1').status, 0);
  assert.equal(rows()[0][1], 'failed (exit 1), as it should');
  assert.equal(check().status, 0);
  assert.equal(evidence('fails', 'Old code', '--', process.execPath, '-e', '').status, 1);
  assert.match(check().stderr, /PROBLEM Old code: passed/);
});

test('a cut-off line does not take the next result with it', (t) => {
  const { evidence, folder } = fixture(t);
  evidence('add', 'Verdict', 'HEAD', 'PASS');
  fs.appendFileSync(path.join(folder, 'evidence.jsonl'), '{"name":"Wo');
  evidence('add', 'Works', 'HEAD', 'passed');
  assert.match(fs.readFileSync(path.join(folder, 'evidence.jsonl'), 'utf8'), /^\{"name":"Works".*\}$/m);
  assert.equal(evidence('table').status, 1);
});

test('evidence cannot go into the worktree that cleanup deletes', (t) => {
  const { repo } = fixture(t);
  const result = spawnSync(process.execPath, [SCRIPT, 'add', '.audit/issue1', 'Verdict', 'HEAD', 'PASS'], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(path.join(repo, '.audit')), false);
});

test('a report needs the current table, the head and a clean worktree', (t) => {
  const { evidence, write, commit, check, report } = fixture(t);
  write('a.js', '1');
  const first = commit('feat: a');
  assert.match(check().stderr, /PROBLEM There is no evidence/);
  evidence('add', 'Verdict', 'HEAD', 'PASS');
  assert.deepEqual([check().status, check().stderr], [0, '']);
  assert.match(check('no head').stderr, /does not name the full head/);
  const leaks = check(`${first}\nsee C:\\Users\\me\\out.txt\nsee /home/me/out.txt\n@codex review`);
  assert.equal(leaks.status, 1);
  assert.equal(leaks.stderr.match(/PROBLEM Line \d+ has/g)?.length, 3);
  // The report is for another commit than the pull request.
  assert.match(check(first, 'main').stderr, /PROBLEM The pull request is at/);
  assert.equal(check().status, 0);
  fs.writeFileSync(report, fs.readFileSync(report, 'utf8').replace('**Methods.**', '').replace('**Change**', '**Change** <type of work>'));
  const form = evidence('check', report, '7');
  assert.equal(form.status, 1);
  assert.match(form.stderr, /has no \*\*Methods\.\*\*/);
  assert.match(form.stderr, /still has <type of work>/);
  evidence('add', 'Verdict', 'HEAD', 'FAIL, 2 findings');
  assert.match(check().stderr, /PROBLEM Verdict: FAIL/);
  evidence('add', 'Verdict', 'HEAD', 'PASS');
  assert.equal(check().status, 0);
  write('a.js', '2');
  assert.match(evidence('check', report, '7').stderr, /uncommitted changes/);
  commit('fix: a');
  const late = evidence('check', report, '7');
  assert.equal(late.status, 1);
  assert.match(late.stderr, /Repeat these, .*:\n {2}Verdict \(a\.js\)/);
  assert.match(late.stderr, /not have the table as it is now/);
  // With a current table, an older check is the reader's judgment.
  assert.equal(check().status, 0);
});

test('a renamed file and a commit that is gone count as changed', (t) => {
  const { repo, evidence, write, commit, rows, folder } = fixture(t);
  write('a.js', 'one\ntwo\nthree\n');
  commit('feat: a');
  evidence('add', 'Verdict', 'HEAD', 'PASS');
  fs.renameSync(path.join(repo, 'a.js'), path.join(repo, 'b.js'));
  commit('refactor: a');
  assert.equal(rows()[0][3], '`a.js`, `b.js`');
  const file = path.join(folder, 'evidence.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"tree":"\w+"/, `"tree":"${'1'.repeat(40)}"`));
  assert.equal(rows()[0][3], 'Unknown');
});

test('a new test that depends on the system asks for a run on macOS', (t) => {
  const { evidence, write, commit, check } = fixture(t);
  evidence('add', 'Verdict', 'HEAD', 'PASS');
  write('test/a.test.js', 'assert.equal(1, 1);\n');
  write('src/a.js', 'process.platform;\n');
  commit('test: a');
  assert.equal(check().status, 0);
  const calls = ['process.execPath', 'process.platform', "require('node:child_process')", 'spawn(a)', 'spawnSync(a)', 'execFile(a)', 'fork(a)', 'child.kill()', 'fs.chmodSync(a)', 'fs.symlinkSync(a)'];
  calls.forEach((call, i) => write(`test/é${i}.test.js`, `${call};\n`));
  commit('test: calls');
  const asked = check().stderr;
  assert.deepEqual(calls.filter((_, i) => !asked.includes(`test/é${i}.test.js`)), []);
  assert.ok(!asked.includes('PROBLEM macOS: test/a.test.js'));
  evidence('add', 'macOS', 'HEAD', 'failure, run 1');
  assert.match(check().stderr, /PROBLEM macOS: failure/);
  evidence('add', 'macOS', 'HEAD', 'success, run 2');
  assert.equal(check().status, 0);
  write('src/a.js', '');
  commit('fix: a');
  const later = check();
  assert.equal(later.status, 0);
  assert.match(later.stderr, /Repeat these, .*:\n(?: {2}.*\n)* {2}macOS \(src\/a\.js\)/);
  // That run did not see this one.
  write('test/b.test.js', 'spawn(b);\n');
  commit('test: b');
  assert.match(check().stderr, /PROBLEM macOS: test\/b\.test\.js can/);
});
