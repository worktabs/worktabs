// Temporary folders and git repositories for the tests.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeObserver } = require('../src/conversations/claude-observer');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { TabLifecycle } = require('../src/tabs/tab-lifecycle');

// A new empty folder, removed after the test. The real path (on Windows, without 8.3 short
// names such as RUNNER~1): git prints resolved paths.
function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

// Runs git with a fixed identity, so commits work on a machine without one configured.
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

// A repository with one commit on main, at <dir>/<name>: its worktrees go next to it in <dir>.
function makeRepo(dir, name = 'repo') {
  const repo = path.join(dir, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}

// TabLifecycle.runCheck over a test's own `tabs` and `runs`, both by tab ID.
function runCheckOf(tabs, runs) {
  const lifecycle = Object.assign(new TabLifecycle({}), { tabs, runs });
  return (tab) => lifecycle.runCheck(tab);
}

// A store with the observer that polls its processes and reads its transcripts, until the test ends.
function observedStore(t, options) {
  const store = new ConversationStore(options);
  const observer = new ClaudeObserver(store).start();
  t.after(() => observer.stop());
  return Object.assign(store, { poll: () => observer.poll() });
}

// A stand-in for a distribution's agent (wsl-agent.js) whose Linux paths are under `root` on this
// machine: answers the file ops the app reads with as the agent does, and keeps each request in
// `requests`. Errors carry fs's code (ENOENT), as the agent's answers do.
function fakeAgent(root) {
  const local = (file) => path.join(root, ...file.split('/').filter(Boolean));
  const requests = [];
  const ops = {
    stat: ({ path: file }) => {
      const { size, mtimeMs, birthtimeMs } = fs.statSync(local(file));
      return { size, mtimeMs, birthtimeMs };
    },
    read: ({ path: file }) => ({ data: fs.readFileSync(local(file)).toString('base64') }),
    readRange: ({ path: file, start, end }) => {
      if (end - start > 8 * 1024 * 1024) throw new Error('Invalid byte range');
      return { data: fs.readFileSync(local(file)).subarray(start, end).toString('base64') };
    },
    entries: ({ path: dir }) => ({ entries: fs.readdirSync(local(dir), { withFileTypes: true })
      .map((e) => ({ name: e.name, type: e.isFile() ? 'file' : e.isDirectory() ? 'directory' : 'other' })) }),
  };
  return {
    agent: {},
    requests,
    async request(message) {
      requests.push(message);
      return ops[message.op](message);
    },
  };
}

// Sets the time zone for the rest of the test. On a UTC machine, local and UTC dates are the same,
// which hides a mix-up.
function inZone(t, zone) {
  const before = process.env.TZ;
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = zone;
  t.after(() => {
    // On Windows, Node keeps the last zone when TZ is removed, so set the old one first.
    process.env.TZ = before ?? own;
    if (before === undefined) delete process.env.TZ;
  });
}

// CI runs cargo build before testing, but the restored cache can also contain an older release.
function coreBinary() {
  const name = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';
  const target = path.join(__dirname, '..', 'native', 'core', 'target');
  return process.env.WORKTABS_CORE_EXE || [path.join(target, 'release', name), path.join(target, 'debug', name)]
    .filter((file) => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

module.exports = { coreBinary, fakeAgent, git, inZone, makeRepo, observedStore, runCheckOf, tempDir };
