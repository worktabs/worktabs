// Shared modules run with a made-up third agent (support/sample-agent.js), end to end where they
// can without Electron: what it has is used under its own name, what it lacks is left out, and
// nothing of Claude Code's or Codex's reaches it. Its CLI, accounts, usage, logs, local MCP and
// chat are in the *-third-agent tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { chooseFirstAgent } = require('../src/agents/first-agent');
const { AGENTS, codexSetupWarnings, leftOutExtensions, managedAgentSettings } = require('../src/agents/agents');
const { standardAccounts } = require('../src/agents/providers');
const { createExtensionInventory } = require('../src/code-server/extension-inventory');
const { createUpdateProbe } = require('../src/code-server/update-probe');
const { loadConfig } = require('../src/config');
const { createChatStartupWatch } = require('../src/conversations/chat-startup');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { sessionRisks } = require('../src/conversations/session-risks');
const { LOGOS } = require('../src/sidebar/icons');
const { accountScope } = require('../src/tabs/tab-ports');
const { DEFAULTS } = require('../src/config');
const { settingsDialog } = require('../src/window/message-box');
const { createSettingsActions } = require('../src/window/settings-actions');
const { tempDir } = require('./support');
const { addSampleAgent, SAMPLE } = require('./support/sample-agent');
const { pageDocument } = require('./support/sidebar-dom');
const { loadSidebar } = require('./support/sidebar-page');

const src = path.join(__dirname, '..', 'src');
const never = (what) => () => assert.fail(what);

test('config.json and Settings take it as itself and install only its extension', async (t) => {
  addSampleAgent(t);
  const previous = process.env.WORKTABS_CONFIG;
  delete process.env.WORKTABS_CONFIG;
  t.after(() => { if (previous !== undefined) process.env.WORKTABS_CONFIG = previous; });
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'config.local.json'), JSON.stringify({ agents: ['sample'], defaultAgent: 'sample', extensions: ['acme.tools'] }));
  const config = loadConfig(dir, path.join(dir, 'user'), false);
  assert.deepEqual([config.agents, config.defaultAgent, config.extensions], [['sample'], 'sample', [SAMPLE.extension, 'acme.tools']]);
  assert.equal(config.minimumReleaseAge['sample.agent'], config.minimumReleaseAge['anthropic.claude-code']);
  assert.deepEqual(leftOutExtensions(config.agents).filter((id) => /claude|chatgpt|sample/.test(id)), ['anthropic.claude-code', 'openai.chatgpt']);
  assert.deepEqual(managedAgentSettings({ agents: ['sample'], wrapper: 'wrap', permissionMode: 'plan', locale: 'ja' }), {});
  assert.deepEqual(await codexSetupWarnings({ agents: ['sample'], defaultAgent: 'sample', resolve: never('No Codex lookup') }), []);

  const saved = { agents: ['claude'], defaultAgent: 'claude', codexApprovalMode: 'auto-review', repos: [], extensions: [],
    resolvedExtensions: [], resolvedExtensionsDir: '/ext' };
  const installed = [];
  const refreshed = [];
  const actions = createSettingsActions({
    config: saved, saveConfig: () => {}, applySettings: async () => true, tabs: new Map(), servers: () => null, wslServers: new Map(),
    managedSettings: () => ({}), extensionSpecs: () => [], refreshResolvedExtensions: () => {},
    usagePolling: { refresh: (agent) => refreshed.push(agent) }, pushState: () => {}, messageBox: never('No warning'),
    showOpenDialog: never('No picker'), openPath: never('No file'), repositories: { add: never('No repository') },
    refreshRepos: () => {}, repoRoot: never('No repository'), rememberCandidate: never('No import'), readVsix: never('No VSIX'),
    localExtensions: () => [], ensureAgent: async (agent) => { installed.push(agent); }, schedule: (fn) => fn(),
  });
  await actions.saveSettings({ agents: ['sample'], defaultAgent: 'sample' });
  assert.deepEqual([saved.defaultAgent, saved.extensions, refreshed, installed], ['sample', [SAMPLE.extension], ['sample'], ['sample']]);
});

test('the first-start question offers it, by itself or with every agent', async (t) => {
  addSampleAgent(t);
  const choose = async (response, checkboxChecked) => {
    const config = { needsAgentChoice: true, unsetApprovals: ['permissionMode', 'codexApprovalMode'], agents: ['claude'], defaultAgent: 'claude', extensions: [] };
    let asked;
    const done = await chooseFirstAgent(/** @type {any} */ (config), async (options) => {
      if (asked) return { response: 0, checkboxChecked: false };
      asked = options;
      return { response, checkboxChecked };
    }, () => {});
    return { done, asked, config };
  };
  const only = await choose(3, false);
  assert.deepEqual(only.asked.buttons, ['Claude Code', 'Codex', 'Antigravity', 'Sample Agent', 'Quit']);
  assert.deepEqual([only.asked.cancelId, only.asked.checkboxLabel], [4, 'Enable all agents']);
  assert.deepEqual([only.config.agents, only.config.defaultAgent, only.config.extensions], [['sample'], 'sample', [SAMPLE.extension]]);
  assert.deepEqual((await choose(3, true)).config.agents, ['claude', 'codex', 'antigravity', 'sample']);
  assert.equal((await choose(4, false)).done, false);
});

test('a desktop import of its extension lists the rest of its pack under it', (t) => {
  addSampleAgent(t);
  AGENTS.sample.pack = ['sample.audio'];
  const installed = [{ id: 'sample.agent', name: 'Sample Chat', version: '1.0.0' }, { id: 'sample.audio', name: 'Audio', version: '1.0.0' }];
  const { rows } = createExtensionInventory(/** @type {any} */ ({
    platform: 'linux', localTarget: () => 'linux-x64', config: { agents: ['sample'], resolvedExtensions: [] },
    extensionCandidates: new Map(), extensionImports: { records: () => [], localUpdates: () => [] },
    updateCoordinator: { state: { status: 'none' } }, releasesByTarget: new Map(), getServers: () => null, checkError: () => '',
    vscodeVersion: () => '1.100.0', discoverDesktop: () => [], localExtensions: () => installed, rememberCandidate: (item) => item,
  })).extensionState();
  assert.deepEqual(rows.find((row) => row.id === 'sample.audio').pack, { id: 'sample.agent', name: 'Sample Chat', version: '1.0.0' });
});

test('its conversations are kept, saved and brought back under its own name, by its own rules', (t) => {
  addSampleAgent(t);
  const cwd = path.resolve('repo');
  const store = new ConversationStore({ now: () => 5000 });
  store.report('sample', 'tab', { id: 's1', state: 'working', prompt: 'Fix it', title: 'Fix', cwd }, '1');
  assert.equal(store.tabState('tab'), 'working');
  store.procEnded('1');
  assert.equal(store.tabState('tab'), 'idle');
  const history = store.history('tab');
  assert.deepEqual(history, [{ agent: 'sample', id: 's1', title: 'Fix', cwd, lastPromptAt: 5000, archived: false, singleFolder: true }]);
  const restored = new ConversationStore({ now: () => 9000 });
  restored.restoreHistory('tab', history);
  assert.deepEqual(restored.history('tab'), history);
  assert.deepEqual(restored.conversations('tab').map(({ id, agent, title }) => ({ id, agent, title })), [{ id: 's1', agent: 'sample', title: 'Fix' }]);
});

test('stopping its tab names it, for its background commands too', (t) => {
  addSampleAgent(t);
  assert.deepEqual(sessionRisks([{ agent: 'sample', state: 'working', background: 1 }, { agent: 'claude', state: 'done', background: 2 }]), [
    'Sample is working. The turn in progress will be interrupted.',
    'Sample is running a background command. It will stop.',
    'Claude is running 2 background commands. They will stop.',
  ]);
});

test('its side bar row has its name and a mark of its own, never another agent\'s', async (t) => {
  addSampleAgent(t);
  const folder = path.join('home', 'app');
  const store = new ConversationStore();
  store.report('sample', 'tab', { id: 's1', state: 'working', title: 'Fix sleep', cwd: folder }, '1');
  const state = { tabs: [{ id: 'tab', folder, repo: null, server: 'running', provider: 'sample', active: true, agent: 'working',
    conversations: store.displayRows('tab').map((row) => ({ ...row, delivery: 'delivered' })) }], removing: [], repoUsed: {}, usage: [] };
  const host = new Proxy({ getState: async () => state, getRepos: async () => ({ seq: 1, repos: [], reading: false }) },
    { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, agentNames: { sample: SAMPLE.names } });
  const row = document.querySelector('.row.conversation');
  const mark = row.querySelector('.agent-icon');
  assert.deepEqual([...mark.classList], ['icon', 'agent-icon', 'sample']);
  assert.equal(mark.querySelector('path').getAttribute('d'), LOGOS.agent);
  assert.match(row.getAttribute('aria-label'), /Agent: Sample Agent/);
  assert.equal(row.querySelector('.handoff').title, 'Show the agent message Sample received without your review');
});

// Settings as dialog/index.html loads its scripts, for the part that lists the agents.
function settingsPage(config, options, agentNames, antigravityPermissionPreset) {
  const dialog = settingsDialog({ ...DEFAULTS, ...config }, { extensions: [], appVersion: '', canCheckApp: false, systemLanguage: 'en', ...options });
  const document = pageDocument('dialog');
  const nothing = () => {};
  const context = vm.createContext({ document, window: { host: {} }, HTMLFieldSetElement: class {}, followSettingsUpdates: nothing,
    resetRepoSources: nothing, showExtraSettings: nothing, showExtensionManager: nothing, hideExtensionManager: nothing,
    showLocalMcp: nothing, showRepoSources: nothing });
  for (const script of ['i18n/translate.js', 'agents/agent-names.js', 'text-element.js', 'dialog/elements.js', 'dialog/settings-choice.js', 'sidebar/icons.js', 'dialog/accounts.js', 'dialog/settings.js']) {
    vm.runInContext(fs.readFileSync(path.join(src, script), 'utf8'), context);
    if (script === 'i18n/translate.js') vm.runInContext('var t = translator({})', context);
    if (script === 'agents/agent-names.js') Object.assign(vm.runInContext('AGENT_NAMES', context), agentNames);
  }
  context.showSettingsForm({ ...dialog, antigravityPermissionPreset });
  const byId = (id) => document.getElementById(id);
  return {
    byId,
    async save() {
      let saved;
      context.window.host = { settings: { save: async input => { saved = input; } }, answer: nothing };
      context.runPending = require('../src/button-feedback').runPending;
      context.takeTypedGithubHost = () => true;
      context.repoSourceChoices = context.repoLocationChanges = nothing;
      byId('settings-stalled-days').checkValidity = () => true;
      await context.saveSettings();
      return saved;
    },
    agents: () => byId('settings-agent-list').querySelectorAll('.agent-row').map((row) => row.textContent),
    accountGroups: () => byId('account-list').querySelectorAll('.account-group').map((group) => group.getAttribute('aria-label')),
    choose: (value) => {
      byId('settings-default-agent').value = value;
      byId('settings-default-agent').dispatchEvent({ type: 'change' });
    },
  };
}

test('Settings lists it, with no account group and no promise of branch names', (t) => {
  addSampleAgent(t);
  const page = settingsPage({ agents: ['claude', 'sample'], defaultAgent: 'sample' }, { platform: 'win32', accountProfiles: [] },
    { sample: SAMPLE.names });
  assert.deepEqual(page.agents(), ['Claude Code', 'Codex', 'Antigravity', 'Sample Agent']);
  const inputs = page.byId('settings-agent-list').querySelectorAll('input[name="settings-agents"]');
  assert.deepEqual(inputs.map((input) => [input.value, input.checked]), [['claude', true], ['codex', false], ['antigravity', false], ['sample', true]]);
  assert.deepEqual(page.accountGroups(), ['Claude Code', 'Codex']);
  const select = page.byId('settings-default-agent');
  const hint = page.byId('settings-default-agent-hint');
  assert.equal(select.value, 'sample');
  assert.deepEqual([hint.hidden, select.getAttribute('aria-describedby')], [true, null]);
  page.choose('claude');
  assert.deepEqual([hint.hidden, select.getAttribute('aria-describedby')], [false, 'settings-default-agent-hint']);
  // Unchecking the default moves it to an agent that is still checked.
  inputs[0].checked = false;
  inputs[0].dispatchEvent({ type: 'change' });
  assert.deepEqual([select.value, hint.hidden], ['sample', true]);
});

test('Settings asks for a mode on first enable and restores a saved one on re-enable', () => {
  for (const [enabled, added, field, key, mode] of [
    ['claude', 'codex', 'settings-codex-approval', 'codexApprovalMode', 'manual'],
    ['codex', 'claude', 'settings-permission-mode', 'permissionMode', 'plan'],
  ]) {
    for (const saved of [false, true]) {
      const page = settingsPage({ agents: [enabled], defaultAgent: enabled,
        ...(saved ? { [key]: mode } : { unsetApprovals: [key] }) }, {}, {});
      const select = page.byId(field);
      const input = page.byId('settings-agent-list').querySelectorAll('input[name="settings-agents"]').find(row => row.value === added);
      assert.equal(select.hidden, true);
      input.checked = true;
      input.dispatchEvent({ type: 'change' });
      assert.equal(select.hidden, false);
      assert.equal(select.value, saved ? mode : '');
      select.value = mode;
      for (const checked of [false, true]) {
        input.checked = checked;
        input.dispatchEvent({ type: 'change' });
        assert.equal(select.value, mode);
        assert.equal(select.hidden, !checked);
      }
    }
  }
});

test('Settings offers Auto when enabling Antigravity and leaves the global preset alone when disabled', async () => {
  const page = settingsPage({ agents: ['claude'] }, {}, {}, '');
  const input = page.byId('settings-agent-list').querySelectorAll('input[name="settings-agents"]').find(row => row.value === 'antigravity');
  const select = page.byId('settings-antigravity-preset');
  assert.equal(select?.hidden, true);
  for (const checked of [true, false]) {
    input.checked = checked;
    input.dispatchEvent({ type: 'change' });
    assert.equal(select?.hidden, !checked);
    assert.equal(select.value, 'auto');
    const saved = await page.save();
    assert.equal(saved.antigravityPermissionPreset, checked ? 'auto' : undefined);
    assert.equal(saved.previousAntigravityPermissionPreset, checked ? '' : undefined);
  }
});

test('Settings preserves existing Antigravity defaults and sends the prior preset with deliberate changes', async () => {
  for (const preset of ['', 'auto', 'request-review', 'turbo', null, undefined]) {
    const page = settingsPage({ agents: ['antigravity'] }, {}, {}, preset);
    const select = page.byId('settings-antigravity-preset');
    assert.equal(select?.hidden, false);
    assert.equal(select.disabled, preset == null);
    assert.equal(select.value, preset ?? 'unavailable');
    assert.ok(select.selectedIndex >= 0);
    assert.equal(select.options.some(item => item.value === 'turbo' && !item.disabled), false);
    const untouched = await page.save();
    assert.equal(Object.hasOwn(untouched, 'antigravityPermissionPreset'), false);
    assert.equal(Object.hasOwn(untouched, 'previousAntigravityPermissionPreset'), false);
    if (select.disabled) continue;
    select.value = preset === 'auto' ? 'request-review' : 'auto';
    const saved = await page.save();
    assert.equal(saved.antigravityPermissionPreset, select.value);
    assert.equal(saved.previousAntigravityPermissionPreset, preset);
  }
});

test('without accounts of its own a tab of it chooses none; with them, its own sign-in', (t) => {
  addSampleAgent(t);
  assert.deepEqual(standardAccounts(), { claude: '', codex: '' });
  assert.equal(accountScope({ claude: '', codex: '', sample: 'work' }), '');
  addSampleAgent(t, { accounts: { home: 'SAMPLE_HOME', conflicts: [], statusArgs: [], isSignedIn: () => true } });
  assert.deepEqual(standardAccounts(), { claude: '', codex: '', sample: '' });
  assert.notEqual(accountScope({ sample: 'work' }), accountScope({ sample: 'home' }));
  const page = settingsPage({}, { platform: 'win32', accountProfiles: [] }, { sample: SAMPLE.names });
  assert.deepEqual(page.accountGroups(), ['Claude Code', 'Codex', 'Sample Agent']);
});

// A check of its own for "the chat has started", which is not React's.
const sampleStarted = (document) => Boolean(document.querySelector('.sample-ready'));

test('its chat is watched only when it can say whether it has started, by its own check', async (t) => {
  let checks = 0;
  const frame = {
    executeJavaScript: async (script) => {
      checks++;
      const page = { document: { querySelector: (selector) => selector === '.sample-ready' ? {} : null, getElementById: () => null },
        setTimeout, clearTimeout, setInterval, clearInterval, MutationObserver: class { observe() {} disconnect() {} } };
      return script === 'true' || vm.runInNewContext(script, { ...page, window: page });
    },
  };
  const watch = createChatStartupWatch({
    current: () => true, chatFrames: () => [frame], versions: () => ({ id: 'sample.agent', version: '1.0.0', previous: null }),
    ask: never('No warning'), rollback: never('No rollback'), reload: never('No reload'), timing: { pageWait: 0, timeout: 0 },
  });
  addSampleAgent(t);
  await watch.watch({ id: 't', name: 'app' }, 'sample');
  assert.equal(checks, 0);
  addSampleAgent(t, { chat: { started: sampleStarted } });
  await watch.watch({ id: 't', name: 'app' }, 'sample');
  assert.equal(checks, 1);
});

test('new versions of its extension are tried without a chat it cannot check, else by its own rules', async (t) => {
  const starts = [];
  const opened = [];
  let folder;
  const probe = createUpdateProbe({
    dataDir: tempDir(t), config: { resolvedLocale: 'en', resolvedExtensions: [], resolvedExtensionsDir: '/ext' },
    servers: () => ({
      start: async (_id, opening, _port, { settings }) => { folder = opening; starts.push(settings); return { port: 4100, cookie: {} }; },
      stop: () => {}, extensionActivation: () => ({ activated: new Set(['sample.agent']), failed: new Set() }),
    }),
    reserved: () => [], connect: async () => {}, clearPortStorage: async () => {}, startupExtensions: (_dir, ids) => ids,
    timing: { sleep: async () => {}, now: (() => { let at = 0; return () => (at += 1000); })() },
    hiddenView: () => ({
      webContents: {
        loadURL: async () => {}, mainFrame: { framesInSubtree: [] },
        executeJavaScript: async (script) => script === 'true' || { workbench: true, title: `${path.basename(folder)} - VS Code`, explorer: 'Explorer' },
      },
      openChat: async (agent) => { opened.push(agent); return true; },
      close: () => {},
    }),
  });
  const trust = { 'security.workspace.trust.enabled': false };
  addSampleAgent(t);
  await probe(['sample.agent']);
  assert.deepEqual([starts.splice(0), opened], [[trust], []]);
  // With a check and no way to open itself, the helper is asked to open it.
  addSampleAgent(t, { chat: { started: sampleStarted } });
  await assert.rejects(probe(['sample.agent']), /The Sample Agent chat did not start/);
  assert.deepEqual([starts.splice(0), opened.splice(0)], [[trust], ['sample']]);
  addSampleAgent(t, { chat: { started: sampleStarted, opensOnStart: { 'sample.openOnStart': true } } });
  await assert.rejects(probe(['sample.agent']), /The Sample Agent chat did not start/);
  assert.deepEqual([starts, opened], [[{ ...trust, 'sample.openOnStart': true }], []]);
});

test('its view in the secondary side bar counts as an agent\'s chat', (t) => {
  // The list is made as its module loads, as the app's agents do not change while it runs.
  const views = () => {
    delete require.cache[require.resolve('../src/conversations/secondary-sidebar')];
    return require('../src/conversations/secondary-sidebar').AGENT_CHAT_VIEWS;
  };
  const others = views();
  addSampleAgent(t);
  assert.deepEqual(views(), [...others, SAMPLE.view]);
});
