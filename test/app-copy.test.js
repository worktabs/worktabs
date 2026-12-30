const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { STAND_IN_EDITOR, applyPatches, isolatedEnv } = require('../scripts/app-copy');

test('a patch that does not fit exactly one place stops the copy', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.js');
  fs.writeFileSync(file, 'one\r\ntwo\r\ntwo\r\n');
  assert.throws(() => applyPatches(dir, [['a.js', 'three', 'x']]), /fits 0 places/);
  assert.throws(() => applyPatches(dir, [['a.js', 'two', 'x']]), /fits 2 places/);
  // `$&` in a replacement is text, and the file's CRLF line ends do not matter.
  applyPatches(dir, [['a.js', 'one\ntwo', 'one\n$&']]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\n$&\ntwo\n');
});

test('the copy sees no home, git configuration, account or app setting of the person', () => {
  const own = ['HOME', 'UserProfile', 'APPDATA', 'LocalAppData', 'HOMEDRIVE', 'HOMEPATH', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_COUNT',
    'GIT_DIR', 'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
    'WORKTABS_DATA_DIR', 'WORKTABS_CONFIG', 'WORKTABS_EXTENSIONS_DIR', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'];
  const work = path.join(path.sep, 'work');
  const env = isolatedEnv({ PATH: 'bin', ...Object.fromEntries(own.map(name => [name, 'mine'])) }, work);
  assert.deepEqual(Object.keys(env).filter(name => env[name] === 'mine'), []);
  assert.equal(env.PATH, 'bin');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GIT_CONFIG_GLOBAL', 'WORKTABS_DATA_DIR', 'WORKTABS_CONFIG']) {
    assert.ok(env[name].startsWith(work + path.sep), name);
  }
});

// Nothing else notices when the code they patch changes, until someone needs the copy.
test('the stand-in editor still fits the code it patches', t => {
  const dir = tempDir(t);
  for (const [file] of STAND_IN_EDITOR) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(dir, file));
  }
  applyPatches(dir, STAND_IN_EDITOR);
});
