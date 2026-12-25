const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');

function fixture(t) {
  const repo = makeRepo(tempDir(t));
  const helper = path.join(repo, 'helper-extension');
  fs.mkdirSync(helper);
  const manifest = path.join(helper, 'package.json');
  fs.writeFileSync(manifest, '{"version":"1.0.0"}');
  const file = path.join(helper, 'extension.js');
  fs.writeFileSync(file, 'original');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'feat: add helper');
  git(repo, 'switch', '-qc', 'task');
  return { repo, manifest, file };
}

function check(cwd, head = 'task') {
  const script = path.join(__dirname, '..', 'scripts', 'check-pr.js');
  return spawnSync(process.execPath, [script, 'main', head], { cwd, encoding: 'utf8' });
}

test('check each PR commit, excluding merges and unrelated base changes', (t) => {
  const { repo, manifest } = fixture(t);
  git(repo, 'commit', '--allow-empty', '-qm', 'fix(scope)!: change API');
  git(repo, 'commit', '--allow-empty', '-qm', 'chore(release): v1.0.0');
  git(repo, 'switch', '-q', 'main');
  fs.writeFileSync(manifest, '{"version":"1.0.1"}');
  git(repo, 'commit', '-qam', 'unrelated main change');
  assert.equal(check(repo).status, 0);
  git(repo, 'switch', '-q', 'task');
  git(repo, 'merge', '-q', '--no-edit', 'main');
  assert.equal(check(repo).status, 0);
  for (const title of ['Merge fake', 'Feat: wrong case', 'fix:no space', 'test: last']) {
    git(repo, 'commit', '--allow-empty', '-qm', title);
  }
  const result = check(repo);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Merge fake/);
  assert.match(result.stderr, /Feat: wrong case/);
  assert.match(result.stderr, /fix:no space/);
  assert.doesNotMatch(result.stderr, /test: last|unrelated main change/);
});

test('a helper change needs one version bump across the PR, including moves and manifest edits', (t) => {
  const { repo, file, manifest } = fixture(t);
  fs.writeFileSync(manifest, '{"version":"1.0.0","commands":[]}');
  git(repo, 'commit', '-qam', 'feat: add commands');
  assert.match(check(repo).stderr, /Bump version/);
  git(repo, 'mv', file, path.join(repo, 'outside.js'));
  git(repo, 'commit', '-qm', 'refactor: move file');
  fs.writeFileSync(manifest, '{"version":"1.0.1"}');
  assert.match(check(repo).stderr, /Bump version/);
  git(repo, 'commit', '-qam', 'chore: bump helper');
  assert.equal(check(repo).status, 0);
  assert.notEqual(check(repo, 'missing').status, 0);
});
