const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createAccountProfiles, projectKey } = require('../src/agents/account-profiles');
const { tempDir } = require('./support');

function fixture(t) {
  const dir = tempDir(t);
  const dataDir = path.join(dir, 'data');
  const open = () => createAccountProfiles({ dataDir });
  const store = open();
  const repo = path.join(dir, 'project');
  const add = (agent, name) => store.edit({ action: 'add', agent, name }).at(-1);
  return { dataDir, open, store, repo, add };
}

test('default accounts need no setup, files or project labels', (t) => {
  const { store, repo, dataDir } = fixture(t);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(store.selection(repo), { claude: '', codex: '' });
  assert.deepEqual(store.labels(repo), {});
  assert.equal(store.resolve(repo, 'claude'), null);
  assert.equal(store.hasAssignments(), false);
  store.assign(repo, 'codex', '');
  assert.equal(fs.existsSync(dataDir), false);
});

test('beta is off until chosen and cannot discard an active assignment', t => {
  const { store, open, dataDir, repo, add } = fixture(t);
  assert.equal(store.enabled(), false);
  assert.equal(fs.existsSync(dataDir), false);
  assert.throws(() => store.setEnabled('yes'));
  store.setEnabled(true);
  assert.equal(open().enabled(), true);
  const work = add('codex', 'Work');
  store.assign(repo, 'codex', work.id);
  assert.throws(() => store.setEnabled(false), /Default/);
  assert.equal(open().resolve(repo, 'codex').id, work.id);
  store.assign(repo, 'codex', '');
  store.setEnabled(false);
  assert.equal(open().enabled(), false);
  store.setEnabled(true);
  assert.deepEqual(open().list(), [work]);
});

test('removing a profile blocks all assigned projects until each is explicitly reassigned', (t) => {
  const { store, open, repo, add } = fixture(t);
  const other = repo + '-other';
  const old = add('claude', 'Work');
  for (const project of [repo, other]) store.assign(project, 'claude', old.id);
  store.edit({ action: 'remove', id: old.id });
  const fresh = add('claude', 'Work');
  assert.notEqual(fresh.id, old.id);
  const restarted = open();
  assert.equal(restarted.hasAssignments(), true);
  assert.equal(restarted.selection(repo).claude, old.id);
  assert.deepEqual(restarted.labels(repo), { claude: 'Choose an account' });
  assert.throws(() => restarted.resolve(repo, 'claude'));
  assert.equal(restarted.resolve(repo, 'codex'), null);
  restarted.assign(repo, 'claude', '');
  assert.equal(restarted.resolve(repo, 'claude'), null);
  assert.throws(() => restarted.resolve(other, 'claude'));
  restarted.assign(other, 'claude', fresh.id);
  assert.deepEqual(restarted.resolve(other, 'claude'), fresh);
  restarted.assign(other, 'claude', '');
  assert.equal(open().hasAssignments(), false);
});

test('each agent has its own reusable aliases, and renaming preserves the selection', (t) => {
  const { open, store, repo, add } = fixture(t);
  const a = add('codex', ' Work ');
  const b = add('claude', 'Work');
  assert.equal(a.name, 'Work');
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.equal(store.assign(repo, 'codex', a.id).claude, '');
  store.assign(repo, 'claude', b.id);
  store.assign(repo + '-other', 'codex', a.id);
  store.edit({ action: 'rename', id: a.id, name: 'Office', agent: 'claude' });
  store.list()[0].name = 'Wrong';
  store.resolve(repo, 'codex').agent = 'wrong';
  store.selection(repo).claude = '';
  assert.deepEqual(store.labels(repo), { claude: 'Work', codex: 'Office' });
  assert.deepEqual(open().resolve(repo + '-other', 'codex'), { ...a, name: 'Office' });
  assert.deepEqual(open().selection(repo), { claude: b.id, codex: a.id });
});

test('Windows path aliases agree and WSL preserves distro and Linux path boundaries', (t) => {
  const { store, add } = fixture(t);
  const local = add('codex', 'Local');
  const remote = add('codex', 'Remote');
  store.assign('C:\\Projects\\App', 'codex', local.id);
  store.assign('\\\\wsl$\\Ubuntu\\home\\App', 'codex', remote.id);
  assert.equal(projectKey('c:/projects/app/'), projectKey('C:\\Projects\\App'));
  assert.deepEqual(store.resolve('c:/projects/app/', 'codex'), local);
  assert.deepEqual(store.resolve('//wsl.localhost/UBUNTU/home/App/', 'codex'), remote);
  assert.equal(store.resolve('//wsl.localhost/ubuntu/home/app', 'codex'), null);
  assert.equal(store.resolve('//wsl.localhost/Debian/home/App', 'codex'), null);
});

test('invalid input cannot reassign a project, change the ID or write extra fields', (t) => {
  const { repo, store, add, dataDir } = fixture(t);
  const { id } = add('codex', 'Work');
  store.assign(repo, 'codex', id);
  for (const bad of [' ', null, 'work', ' DEFAULT ', 'a\nb', 'z'.repeat(41)]) assert.throws(() => add('codex', bad));
  assert.throws(() => add('other', 'Work'));
  assert.throws(() => add('antigravity', 'Work'));
  assert.throws(() => store.assign(repo, 'antigravity', ''));
  assert.throws(() => store.assign(repo, 'claude', id));
  assert.throws(() => store.assign(repo, 'codex', 'missing'));
  assert.throws(() => store.assign(repo, 'codex', null));
  assert.throws(() => store.assign('', 'codex', id));
  assert.throws(() => store.edit({ action: 'remove', id: 'missing' }));
  assert.throws(() => store.edit({ action: 'unknown', id }));
  store.edit({ action: 'add', agent: 'claude', name: 'Work', id, token: 'sensitive' });
  assert.equal(store.selection(repo).codex, id);
  assert.notEqual(store.list()[1].id, id);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'account-assignments', 'profiles.json'), 'utf8').includes('sensitive'));
});

test('missing and malformed storage never turn an assigned project into a default', (t) => {
  const { repo, store, add, open, dataDir } = fixture(t);
  store.assign(repo, 'codex', add('codex', 'Office').id);
  const file = path.join(dataDir, 'account-assignments', 'profiles.json');
  for (const corrupt of ['{', '{}', 'null', '{"profiles":[],"assignments":[{}]}']) {
    fs.writeFileSync(file, corrupt);
    assert.throws(() => open().resolve(repo, 'codex'));
    assert.throws(() => open().edit({ action: 'add', agent: 'codex', name: 'Other' }));
    assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
  }
  fs.unlinkSync(file);
  assert.throws(() => open().resolve(repo, 'codex'));
});

test('losing the storage folder during use cannot silently reset a session', (t) => {
  const { store, repo, dataDir, add } = fixture(t);
  store.assign(repo, 'codex', add('codex', 'Work').id);
  fs.renameSync(path.join(dataDir, 'account-assignments'), path.join(dataDir, 'moved'));
  assert.throws(() => store.resolve(repo, 'codex'));
  assert.throws(() => store.assign(repo, 'codex', ''));
});

test('unexpected profile fields never reach the renderer', (t) => {
  const { repo, store, dataDir, open, add } = fixture(t);
  store.assign(repo, 'codex', add('codex', 'Work').id);
  const file = path.join(dataDir, 'account-assignments', 'profiles.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.profiles[0].token = 'unexpected';
  fs.writeFileSync(file, JSON.stringify(state));
  assert.throws(() => open().list());
});
