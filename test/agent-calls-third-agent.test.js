// An agent without a command line, accounts or usage limits goes through the shared modules that
// use them: it is left out of the footer, the account menu and branch suggestions, nothing is run
// for it, and it is not treated as another agent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { PROVIDERS } = require('../src/agents/providers');
const { resolveAgentCli } = require('../src/agents/agent-cli');
const { checkedAccountEnv } = require('../src/agents/account-env');
const { createAccountProfiles } = require('../src/agents/account-profiles');
const { createProjectAccounts } = require('../src/agents/project-accounts');
const { AccountUsage, usageTrackers } = require('../src/agents/usage-accounts');
const { UsagePolling } = require('../src/agents/usage-polling');
const { readUsage } = require('../src/agents/usage-refresh');
const { suggestBranch, suggestsBranches } = require('../src/repos/task');
const { worktreeDialog } = require('../src/window/message-box');
const { translator } = require('../src/i18n/translate');
const { AGENT_NAMES } = require('../src/agents/agent-names');
const { formKey } = require('../src/dialog/keys');
const { Document } = require('./support/sidebar-dom');
const { tempDir } = require('./support');
const { addSampleAgent } = require('./support/sample-agent');

addSampleAgent(test);

const never = (what) => () => assert.fail(what);

test('it has no usage limits: no tracker, footer entry, read or launch', async () => {
  const trackers = usageTrackers();
  assert.deepEqual(Object.keys(trackers), ['claude', 'codex']);
  const accountUsage = new AccountUsage({ trackers, betaEnabled: () => true });
  const tab = { id: 't', folder: 'C:/project', accountIds: { claude: '', codex: '' } };
  accountUsage.started(tab, 'sample', '1');
  accountUsage.clearTab('t');
  assert.deepEqual(accountUsage.view(tab, ['sample']), { usage: [] });
  assert.deepEqual(accountUsage.view(tab, ['sample', 'claude']).usage.map((entry) => entry.agent), ['claude']);
  const records = [];
  const polling = new UsagePolling({ trackers, enabled: () => ['sample'], options: () => ({}), changed: never('No change'),
    read: never('No read'), log: (record) => records.push(record) });
  polling.refreshAll();
  await polling.refresh('sample');
  assert.deepEqual(records, []);
  await assert.rejects(readUsage('sample', { resolve: never('No lookup'), launch: never('No launch') }), { category: 'resolution' });
});

test('it has no accounts: no menu entry, label or variable, and it keeps its sign-in', async (t) => {
  const dataDir = tempDir(t);
  const profiles = createAccountProfiles({ dataDir });
  const accounts = createProjectAccounts({ dataDir, profiles, openTabs: () => [], busy: () => false, warn: never('No warning'), env: {},
    member: async () => true, checkLogin: never('No sign-in check') });
  assert.throws(() => profiles.edit({ action: 'add', name: 'Work', agent: 'sample' }), /account name/);
  profiles.edit({ action: 'add', name: 'Work', agent: 'claude' });
  const repo = path.join(dataDir, 'repo');
  assert.throws(() => profiles.assign(repo, 'sample', ''), /Choose an account/);
  assert.throws(() => profiles.resolve(repo, 'sample'), /Choose an account/);
  profiles.assign(repo, 'claude', profiles.list()[0].id);
  assert.deepEqual(Object.keys(profiles.selection(repo)).sort(), ['claude', 'codex']);
  assert.deepEqual(accounts.menu(repo)[0].submenu.map((entry) => entry.label), ['Claude Code']);
  assert.equal(accounts.label(repo, 'sample'), '');
  assert.equal(accounts.label(repo), 'Claude · Work');
  assert.equal(await accounts.suggestionEnv(repo, 'sample'), undefined);
  const options = await accounts.tabOptions({ repo, folder: repo });
  assert.deepEqual(Object.keys(options.accountIds), ['claude', 'codex']);
  const env = { CLAUDE_CONFIG_DIR: path.join(dataDir, 'home') };
  assert.deepEqual(checkedAccountEnv(env, false, 'claude'), env);
  assert.throws(() => checkedAccountEnv(env, false, 'sample'), /Invalid account settings/);
});

test('it has no command line: nothing is looked up or run, and a branch name is asked of the user', async () => {
  await assert.rejects(resolveAgentCli('\\\\wsl.localhost\\Ubuntu\\home\\me', 'sample', { distro: never('Nothing in WSL') }), /No command line for agent: sample/);
  assert.equal(suggestsBranches('sample'), false);
  assert.deepEqual(await suggestBranch(__dirname, { kind: 'text', text: 'Work' }, {
    agent: 'sample', ask: never('No question'), resolve: never('No lookup'), accountEnvFor: never('No account'),
  }), { error: 'Enter a branch name' });
});

// The add-worktree form as its page runs it, over a fake document. `task` is what the main
// process reads in the task field.
function addForm(dialog, task) {
  const document = new Document();
  for (const id of ['add', 'add-repo', 'add-task-label', 'add-task', 'add-task-hint', 'add-suggestion-hint', 'add-branch', 'add-branch-hint',
    'add-suggest', 'add-create', 'add-cancel', 'worktree-account']) {
    const element = document.createElement('div');
    element.setAttribute('id', id);
    document.body.append(element);
  }
  const asked = [];
  const created = [];
  const context = vm.createContext({
    document, setTimeout: () => 0, clearTimeout: () => {}, t: translator(), AGENT_NAMES, formKey, answer() {},
    window: { host: { worktree: {
      task: async () => task,
      create: async (...args) => { created.push(args); return {}; },
      suggest: async () => { asked.push('suggest'); return { name: 'feat/suggested' }; },
      plan: async () => ({ from: 'new', folder: 'repo-branch', base: 'main', copies: 0 }),
    } } },
  });
  const file = path.join(__dirname, '..', 'src', 'dialog', 'add-worktree.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  context.showAddForm(dialog);
  const field = (id) => document.getElementById(id);
  const type = async (text) => {
    field('add-task').value = text;
    field('add-task').dispatchEvent({ type: 'input' });
  };
  const enter = () => context.addFormKey({ key: 'Enter', preventDefault() {} });
  return { context, field, type, asked, created, enter };
}

test('the add-worktree form offers it no suggestion, and still fills in a pull request\'s branch', async () => {
  const dialog = worktreeDialog({ repo: 'repo', name: 'repo', suggestionAgent: 'sample' });
  const words = addForm(dialog, { kind: 'text', text: 'Widen' });
  assert.equal(words.field('add-task-hint').textContent, '');
  await words.type('Widen');
  assert.equal(words.field('add-suggest').hidden, true);
  assert.equal(words.field('add-task-hint').textContent, '');
  // Enter without a name asks for one to be typed.
  await words.context.submit();
  assert.equal(words.field('add-branch-hint').textContent, 'Enter a branch name');

  const pull = addForm(dialog, { kind: 'pull', number: 7, title: 'Fix', head: 'fix/sleep', branch: 'fix/sleep' });
  await pull.type('#7');
  await pull.context.suggest();
  assert.equal(pull.field('add-branch').value, 'fix/sleep');
  assert.equal(pull.field('add-suggest').hidden, false);
  assert.deepEqual([...words.asked, ...pull.asked], []);

  assert.equal(words.field('add-suggestion-hint').hidden, true);
  assert.match(pull.field('add-suggestion-hint').textContent, /uses the PR branch without asking/);
});

test('the form discloses the recipient and inputs before Enter or the suggestion button', async () => {
  const issue = { kind: 'issue', number: 20, title: 'Widen' };
  const form = addForm(worktreeDialog({ repo: 'repo', suggestionAgent: 'codex' }), issue);
  const hint = form.field('add-suggestion-hint');
  assert.match(hint.textContent, /Codex.*task text.*issue number and title.*up to 15 recent local and remote branch names/);
  assert.match(hint.textContent, /Enter.*Type a branch name/);
  await form.type('#20');
  assert.equal(form.field('add-suggest').hidden, false);
  assert.match(form.field('add-task-hint').textContent, /Reading from GitHub/);
  assert.equal(hint.hidden, false);
  assert.deepEqual(form.asked, []);
  form.enter();
  await new Promise(setImmediate);
  assert.match(form.field('add-task-hint').textContent, /#20 Widen/);
  assert.match(hint.textContent, /Codex/);
  assert.deepEqual(form.asked, ['suggest']);
  assert.equal(form.field('add-branch').value, 'feat/suggested');

  const words = addForm(worktreeDialog({ repo: 'repo', github: false, suggestionAgent: 'claude' }), { kind: 'text', text: 'Widen' });
  await words.type('Widen');
  assert.match(words.field('add-suggestion-hint').textContent, /Claude Code.*task text.*15 recent local and remote branch names/);
  assert.doesNotMatch(words.field('add-suggestion-hint').textContent, /issue/);
  assert.match(words.field('add-task-hint').textContent, /editable chat draft/);
  words.field('add-suggest').click();
  await new Promise(setImmediate);
  assert.deepEqual(words.asked, ['suggest']);
});

test('changing the task during a GitHub lookup cancels the pending suggestion', async () => {
  const lookup = Promise.withResolvers();
  const form = addForm(worktreeDialog({ repo: 'repo', suggestionAgent: 'codex' }), lookup.promise);
  await form.type('#20');
  form.enter();
  await form.type('Something else');
  lookup.resolve({ kind: 'issue', number: 20, title: 'Original' });
  await new Promise(setImmediate);
  assert.deepEqual(form.asked, []);
  assert.equal(form.field('add-suggest').disabled, false);
});

test('typing a branch name or using a PR branch skips the naming request', async () => {
  const dialog = worktreeDialog({ repo: 'repo', suggestionAgent: 'codex' });
  const task = { kind: 'text', text: 'Widen' };
  const manual = addForm(dialog, task);
  await manual.type(task.text);
  manual.field('add-branch').value = 'feat/widen';
  manual.enter();
  await new Promise(setImmediate);
  assert.deepEqual(manual.created, [['repo', 'feat/widen', task]]);
  assert.deepEqual(manual.asked, []);

  const pull = addForm(dialog, { kind: 'pull', number: 7, title: 'Fix', head: 'fix/sleep', branch: 'fix/sleep' });
  await pull.type('#7');
  pull.enter();
  await new Promise(setImmediate);
  assert.equal(pull.field('add-branch').value, 'fix/sleep');
  assert.match(pull.field('add-suggestion-hint').textContent, /uses the PR branch without asking/);
  pull.field('add-suggest').click();
  await new Promise(setImmediate);
  assert.deepEqual(pull.asked, []);
  await pull.type('A different task');
  assert.match(pull.field('add-suggestion-hint').textContent, /Codex/);
});

test('usage limits of an agent without accounts are those of the sign-in where the tab runs', () => {
  PROVIDERS.metered = /** @type {any} */ ({ usage: { label: () => 'Metered', tracker: () => ({ providerView: () => ({ windows: ['own'], status: '' }), unpolledView: () => null }) } });
  const accountUsage = new AccountUsage({ trackers: usageTrackers(), betaEnabled: () => true });
  const view = (folder) => accountUsage.view({ id: 't', folder }, ['metered']).usage;
  assert.deepEqual(view('C:/project'), [{ agent: 'metered', name: 'Metered', windows: ['own'], status: '' }]);
  // In WSL it is another sign-in, which only its own reports fill in.
  assert.deepEqual(view('//wsl.localhost/Ubuntu/home/me'), [{ agent: 'metered', name: 'Metered', windows: [], status: 'Usage unavailable' }]);
  delete PROVIDERS.metered;
});
