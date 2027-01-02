const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { makeRepo, tempDir, git } = require('./support');
const { createAccountProfiles } = require('../src/agents/account-profiles');
const { createProjectAccounts } = require('../src/agents/project-accounts');
const { windowsPath } = require('../src/wsl/wsl');

function setup(t, options = {}) {
  const dataDir = tempDir(t);
  const profiles = createAccountProfiles({ dataDir });
  const tabs = new Map();
  const warnings = [];
  const checks = [];
  const accounts = createProjectAccounts({
    dataDir, profiles, openTabs: () => tabs.values(), env: {}, busy: () => false, warn: message => warnings.push(message),
    checkLogin: async (...args) => { checks.push(args); return true; }, ...options,
  });
  function add(agent, name = 'Work') {
    profiles.edit({ action: 'add', name, agent });
    return profiles.list().find(p => p.agent === agent && p.name === name).id;
  }
  return { dataDir, profiles, add, tabs, accounts, warnings, checks };
}

test('default users get no menu, credentials probe or launch override', async (t) => {
  const { accounts, dataDir, checks } = setup(t);
  assert.deepEqual(accounts.menu(dataDir), []);
  assert.deepEqual(await accounts.tabOptions({ folder: dataDir }), {});
  assert.equal(await accounts.suggestionEnv(dataDir, 'codex'), undefined);
  assert.deepEqual(checks, []);
});

test('unreadable assignments leave the project menu usable with a repair action', (t) => {
  const { accounts, dataDir, warnings, add } = setup(t);
  add('codex');
  require('node:fs').writeFileSync(path.join(dataDir, 'account-assignments', 'profiles.json'), '{');
  const [action] = accounts.menu(dataDir);
  assert.equal(action.label, 'Project accounts');
  action.click();
  assert.match(warnings[0], /profiles.json/);
});

test('a named sign-in reaches only its provider across linked worktrees and suggestions', async (t) => {
  const { dataDir, accounts, add, profiles, checks } = setup(t);
  const repo = makeRepo(dataDir);
  const other = makeRepo(dataDir, 'other');
  const folder = path.join(dataDir, 'branch');
  git(repo, 'worktree', 'add', '-b', 'task', folder);
  const id = add('codex');
  profiles.assign(repo, 'codex', id);
  const [tab, unrelated] = await Promise.all([accounts.tabOptions({ folder, repo }), accounts.tabOptions({ folder: other, repo: other })]);
  assert.deepEqual(unrelated, {});
  assert.match(tab.accountLabel, /Codex.*Work/);
  assert.equal(accounts.label(repo, 'claude'), 'Claude Code · Default');
  assert.equal(accounts.label(repo, 'codex'), 'Codex · Work');
  assert.equal(accounts.label(repo, 'antigravity'), '');
  assert.deepEqual(Object.keys(tab.accountEnv), ['CODEX_HOME']);
  assert.equal(path.basename(tab.accountEnv.CODEX_HOME), id);
  assert.equal(await accounts.suggestionEnv(repo, 'claude'), undefined);
  assert.equal(await accounts.suggestionEnv(repo, 'antigravity'), undefined);
  assert.deepEqual(await accounts.suggestionEnv(repo, 'codex'), tab.accountEnv);
  assert.equal(checks.length, 1);
  assert.deepEqual(checks[0], [repo, 'codex', tab.accountEnv, '']);
});

test('a named home requires a listed worktree of the assigned repository', async t => {
  const { dataDir, accounts, add, profiles } = setup(t);
  const repo = makeRepo(dataDir);
  const other = makeRepo(dataDir, 'other');
  profiles.assign(repo, 'codex', add('codex'));
  await assert.rejects(accounts.tabOptions({ repo, folder: other, root: repo }), /worktree/);
  assert.equal(require('node:fs').existsSync(path.join(dataDir, 'agent-profiles')), false);
  const nested = path.join(repo, 'src');
  require('node:fs').mkdirSync(nested);
  const tab = await accounts.tabOptions({ repo, folder: nested });
  assert.ok(tab.accountEnv.CODEX_HOME);
});

test('an unavailable sign-in blocks automated requests but the tab can still show the official login', async (t) => {
  const { dataDir, accounts, add, profiles } = setup(t, { checkLogin: async () => false });
  const repo = makeRepo(dataDir);
  profiles.assign(repo, 'claude', add('claude'));
  await assert.rejects(accounts.suggestionEnv(repo, 'claude'), /Sign in.*Work/);
  assert.ok((await accounts.tabOptions({ repo, folder: repo })).accountEnv.CLAUDE_CONFIG_DIR);
  await assert.rejects(accounts.tabOptions({ folder: repo, repo: null, outsideGit: false }), /repository/i);
});

test('conflicting credentials stop named launches without changing unrelated projects', async (t) => {
  const { dataDir, accounts, add, profiles } = setup(t, { env: { anthropic_api_key: 'marker' } });
  const repo = makeRepo(dataDir);
  profiles.assign(repo, 'claude', add('claude'));
  await assert.rejects(accounts.tabOptions({ repo, folder: repo }), /environment/i);
  await assert.rejects(accounts.suggestionEnv(repo, 'claude'), /environment/i);
  assert.deepEqual(await accounts.tabOptions({ repo: dataDir, folder: dataDir }), {});
});

test('project menu keeps active tabs on their original assignment and recovers deleted aliases explicitly', async (t) => {
  const { accounts, dataDir, add, tabs, profiles, warnings } = setup(t);
  const repo = makeRepo(dataDir);
  const id = add('codex');
  const choices = () => accounts.menu(repo)[0].submenu[0].submenu;
  tabs.set('one', { repo });
  await choices().find(x => x.label === 'Work').click();
  assert.equal(profiles.resolve(repo, 'codex'), null);
  assert.equal(warnings.length, 1);
  tabs.clear();
  await choices().find(x => x.label === 'Work').click();
  assert.equal(profiles.resolve(repo, 'codex').id, id);
  tabs.set('one', { repo });
  assert.ok((await accounts.edit({ action: 'remove', id })).error);
  tabs.clear();
  await accounts.edit({ action: 'remove', id });
  await assert.rejects(accounts.tabOptions({ repo, folder: repo }));
  await choices().find(x => x.label === 'Default').click();
  assert.deepEqual(await accounts.tabOptions({ repo, folder: repo }), {});
});

test('each WSL distribution resolves its own home and must be available', async (t) => {
  const { add, accounts, profiles } = setup(t, { member: async () => true, makeLinuxDir: async () => {}, linuxHome: async name => {
    if (name === 'offline') throw Error('unavailable');
    return '/home/example';
  } });
  const id = add('codex');
  for (const distro of ['Ubuntu', 'offline']) {
    const repo = windowsPath(distro, '/home/example/app');
    profiles.assign(repo, 'codex', id);
    const pending = accounts.tabOptions({ repo, folder: repo });
    if (distro === 'offline') await assert.rejects(pending);
    else assert.equal((await pending).accountEnv.CODEX_HOME, '/home/example/.worktabs/agent-profiles/' + id);
  }
});
