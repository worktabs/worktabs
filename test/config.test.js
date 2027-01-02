const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadConfig, saveConfig, saveReleaseAge } = require('../src/config');
const { APPEARANCE_DEFAULTS, editorFields, editorOverrides, effectiveEditorSettings } = require('../src/code-server/editor-defaults');
const { tempDir } = require('./support');

function configFrom(t, user = {}) {
  const appDir = tempDir(t);
  const userDataDir = path.join(appDir, 'user');
  const previous = process.env.WORKTABS_CONFIG;
  delete process.env.WORKTABS_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKTABS_CONFIG;
    else process.env.WORKTABS_CONFIG = previous;
  });
  if (Object.keys(user).length) fs.writeFileSync(path.join(appDir, 'config.local.json'), `${JSON.stringify(user)}\n`);
  return loadConfig(appDir, userDataDir, false);
}

test('first launch asks only before the user has chosen an agent or saved a session', async (t) => {
  const { chooseFirstAgent } = require('../src/agents/first-agent');
  for (const user of [{ agents: ['claude'] }, { agents: 'codex' }, { defaultAgent: 'claude' },
    { extensions: ['Anthropic.claude-code'] }]) {
    const config = configFrom(t, user);
    assert.equal(await chooseFirstAgent(config, assert.fail, assert.fail), true);
  }
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'tabs.json'), '{}');
  assert.equal(loadConfig(root, root, true).needsAgentChoice, false);
  assert.equal(configFrom(t, { agents: [] }).needsAgentChoice, true);
  // branchAgent was removed in #517; left alone in a file, it is not an agent choice.
  assert.equal(configFrom(t, { branchAgent: 'codex' }).needsAgentChoice, true);
});

test('first choice applies before installation and persists without changing unrelated settings', async (t) => {
  const { chooseFirstAgent } = require('../src/agents/first-agent');
  for (const response of [0, 1, 2]) for (const checkboxChecked of [false, true]) {
    const config = configFrom(t, { extensions: ['extra.theme'], locale: 'ja' });
    const selected = ['claude', 'codex', 'antigravity'][response];
    const agents = checkboxChecked ? ['claude', 'codex', 'antigravity'] : [selected];
    const ids = { claude: 'Anthropic.claude-code', codex: 'OpenAI.chatgpt', antigravity: 'Google.google-antigravity' };
    const prompts = [];
    const ask = async (options) => {
      if (options.checkboxLabel) {
        assert.equal(options.cancelId, 3);
        assert.equal(options.checkboxLabel, 'Enable all agents');
        assert.deepEqual(options.buttons, ['Claude Code', 'Codex', 'Antigravity', 'Quit']);
        return { response, checkboxChecked };
      }
      assert.equal(options.cancelId, 2);
      prompts.push(options.buttons[0]);
      assert.match(options.detail, /next to the chat input/);
      if (options.buttons[0] === 'Ask for approval') {
        assert.match(options.detail, /reviewer.*sandbox.*Full Access/);
        assert.match(options.detail, /unavailable.*current mode/);
      }
      return { response: Number(options.buttons[0] === 'Manual'), checkboxChecked: false };
    };
    assert.equal(await chooseFirstAgent(config, ask, saveConfig), true);
    const approvals = { claude: 'Manual', codex: 'Ask for approval' };
    assert.deepEqual(prompts, agents.map(agent => approvals[agent]).filter(Boolean));
    const saved = JSON.parse(fs.readFileSync(config.file, 'utf8'));
    assert.equal(saved.permissionMode, agents.includes('claude') ? 'auto' : undefined);
    assert.equal(saved.codexApprovalMode, agents.includes('codex') ? 'manual' : undefined);
    const root = path.dirname(config.file);
    for (const settings of [config, loadConfig(root, root, false)]) {
      assert.equal(settings.needsAgentChoice, false);
      assert.deepEqual(settings.unsetApprovals, config.unsetApprovals);
      assert.equal(settings.permissionMode, 'auto');
      assert.equal(settings.codexApprovalMode, agents.includes('codex') ? 'manual' : 'auto-review');
      assert.equal(await chooseFirstAgent(settings, assert.fail, assert.fail), true);
      assert.deepEqual(settings.agents, agents);
      assert.equal(settings.defaultAgent, selected);
      assert.equal('branchAgent' in settings, false);
      assert.deepEqual(settings.extensions, [...agents.map((agent) => ids[agent]), 'extra.theme']);
      assert.equal(settings.locale, 'ja');
    }
  }
});

test('first launch asks before setting Auto globally and respects an existing Antigravity preset', async t => {
  const { chooseFirstAgent } = require('../src/agents/first-agent');
  const permissions = require('../src/agents/antigravity/permissions').createAntigravityPermissions(tempDir(t));
  for (const answer of [2, 1, 0, null]) {
    const config = configFrom(t);
    let prompted = false;
    const chosen = await chooseFirstAgent(config, async options => {
      if (options.checkboxLabel) return { response: 2, checkboxChecked: false };
      prompted = true;
      assert.match(options.detail, /outside Worktabs/);
      assert.deepEqual(options.buttons, ['Use Auto', 'Keep current settings', 'Quit']);
      return { response: answer, checkboxChecked: false };
    }, saveConfig, permissions);
    assert.equal(prompted, answer !== null);
    assert.equal(chosen, answer !== 2);
    assert.equal(permissions.read(), answer === 0 || answer === null ? 'auto' : '');
  }
});

test('first launch preserves saved permissions and only asks for missing choices', async (t) => {
  const { chooseFirstAgent } = require('../src/agents/first-agent');
  for (const permissionMode of ['plan', 'acceptEdits', '']) {
    const config = configFrom(t, { permissionMode });
    const prompts = [];
    await chooseFirstAgent(config, async ({ buttons }) => {
      prompts.push(buttons[0]);
      return { response: 1, checkboxChecked: true };
    }, saveConfig);
    assert.deepEqual(prompts, ['Claude Code', 'Ask for approval']);
    const saved = JSON.parse(fs.readFileSync(config.file, 'utf8'));
    assert.equal(saved.permissionMode, permissionMode);
    assert.equal(saved.codexApprovalMode, 'auto-review');
  }
  const config = configFrom(t, { codexApprovalMode: 'auto-review' });
  const prompts = [];
  await chooseFirstAgent(config, async ({ buttons }) => {
    prompts.push(buttons[0]);
    return { response: 0, checkboxChecked: true };
  }, saveConfig);
  assert.deepEqual(prompts, ['Claude Code', 'Manual']);
  assert.equal(config.permissionMode, 'manual');
  assert.equal(config.codexApprovalMode, 'auto-review');
});

test('quitting at the last approval question discards all first-run choices', async (t) => {
  const { chooseFirstAgent } = require('../src/agents/first-agent');
  const config = configFrom(t);
  const original = structuredClone(config);
  const choices = [1, 0, 2];
  const ask = async () => ({ response: choices.shift(), checkboxChecked: true });
  assert.equal(await chooseFirstAgent(config, ask, assert.fail), false);
  assert.deepEqual(config, original);
  assert.ok(!fs.existsSync(config.file));
});

test('quitting or failing to save the first choice leaves the profile unconfigured', async (t) => {
  const { chooseFirstAgent } = require('../src/agents/first-agent');
  const config = configFrom(t);
  assert.equal(await chooseFirstAgent(config, async () => ({ response: 3, checkboxChecked: true }), assert.fail), false);
  let error;
  assert.equal(await chooseFirstAgent(config, async (options) => {
    if (options.type === 'error') error = options.detail;
    return { response: 1, checkboxChecked: false };
  }, () => { throw new Error('disk full'); }), false);
  assert.equal(error, 'disk full');
  assert.equal(config.needsAgentChoice, true);
  assert.deepEqual(config.agents, ['claude']);
  assert.ok(!fs.existsSync(config.file));
});

test('preview releases require a boolean opt-in and survive a save', (t) => {
  assert.equal(configFrom(t).previewReleases, false);
  assert.equal(configFrom(t, { previewReleases: 'true' }).previewReleases, false);
  const config = configFrom(t, { previewReleases: true });
  assert.equal(config.previewReleases, true);
  config.previewReleases = false;
  saveConfig(config);
  assert.equal(JSON.parse(fs.readFileSync(config.file, 'utf8')).previewReleases, false);
});

test('a failed settings replacement keeps unrelated values and a retry uses the latest file', (t) => {
  const config = configFrom(t, { extra: { setting: 1 }, locale: 'en' });
  const original = fs.readFileSync(config.file, 'utf8');
  config.locale = 'ja';
  const fail = t.mock.method(fs, 'renameSync', () => { throw new Error('file busy'); });
  assert.throws(() => saveConfig(config, ['locale']), /file busy/);
  fail.mock.restore();
  assert.equal(fs.readFileSync(config.file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(config.file)), ['config.local.json']);
  const latest = { extra: { setting: 2 }, locale: 'en' };
  fs.writeFileSync(config.file, JSON.stringify(latest));
  saveConfig(config, ['locale']);
  assert.equal(fs.readFileSync(config.file, 'utf8'), `${JSON.stringify({ ...latest, locale: 'ja' }, null, 2)}\n`);
});

test('a first save creates the missing target of a chain of settings links', { skip: process.platform === 'win32' }, (t) => {
  const config = configFrom(t);
  const dir = path.join(path.dirname(config.file), 'settings');
  fs.mkdirSync(dir);
  const link = path.join(dir, 'link');
  fs.symlinkSync('new.json', link);
  fs.symlinkSync(link, config.file);
  config.locale = 'ja';
  saveConfig(config, ['locale']);
  assert.ok(fs.lstatSync(config.file).isSymbolicLink());
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'new.json'), 'utf8')), { locale: 'ja' });
});

test('a circular settings link is left alone', { skip: process.platform === 'win32' }, (t) => {
  const config = configFrom(t);
  fs.symlinkSync(path.basename(config.file), config.file);
  assert.throws(() => saveConfig(config), /Circular settings link/);
  assert.ok(fs.lstatSync(config.file).isSymbolicLink());
});

test('saving through a linked config keeps the link', { skip: process.platform === 'win32' }, (t) => {
  const config = configFrom(t);
  const target = path.join(path.dirname(config.file), 'shared.json');
  fs.writeFileSync(target, '{"other":true}');
  fs.symlinkSync(path.basename(target), config.file);
  config.locale = 'ja';
  saveConfig(config, ['locale']);
  assert.ok(fs.lstatSync(config.file).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { other: true, locale: 'ja' });
});

test('cloneRoot from earlier versions is not added by a save, and a leftover one is left alone', (t) => {
  const fresh = configFrom(t);
  assert.ok(!('cloneRoot' in fresh));
  saveConfig(fresh);
  assert.ok(!('cloneRoot' in JSON.parse(fs.readFileSync(fresh.file, 'utf8'))));
  // Nothing reads the key any more, and existing files are not migrated.
  const leftover = configFrom(t, { cloneRoot: 'C:\\src' });
  saveConfig(leftover);
  assert.equal(JSON.parse(fs.readFileSync(leftover.file, 'utf8')).cloneRoot, 'C:\\src');
});

// Removed in #517. Nothing reads them, and a save leaves them in the file as they are.
const REMOVED = { restrictExtensionGallery: false, sidebarWidth: 400, extensionsDir: 'D:\\ext', codeServerDir: 'C:\\cs',
  wslCodeServerDir: '/opt/cs', pasteFallback: true, harnessRecord: false, visualizer: false, branchAgent: 'codex' };

// Sets (or, for undefined, clears) environment variables for one test.
function withEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test('settings removed in #517 left in the file have no effect and stay in it', (t) => {
  withEnv(t, { WORKTABS_CODE_SERVER_DIR: undefined, WORKTABS_EXTENSIONS_DIR: undefined });
  assert.ok(Object.keys(REMOVED).every((key) => !(key in configFrom(t))), 'no defaults are left');
  const config = configFrom(t, { ...REMOVED, locale: 'en' });
  // The downloaded, verified code-server and the data folder's extensions.
  assert.equal(config.devCodeServerDir, '');
  assert.equal(config.resolvedExtensionsDir, path.join(path.dirname(config.file), 'user', 'extensions'));
  config.locale = 'ja';
  saveConfig(config);
  const saved = JSON.parse(fs.readFileSync(config.file, 'utf8'));
  assert.equal(saved.locale, 'ja');
  assert.deepEqual(Object.fromEntries(Object.keys(REMOVED).map((key) => [key, saved[key]])), REMOVED);
});

test('development checks bring their own code-server and extensions folder through the environment', (t) => {
  const values = { WORKTABS_CODE_SERVER_DIR: path.join('stand', 'code-server'), WORKTABS_EXTENSIONS_DIR: path.join('stand', 'extensions') };
  withEnv(t, values);
  const config = configFrom(t, REMOVED);
  assert.deepEqual([config.devCodeServerDir, config.resolvedExtensionsDir], [values.WORKTABS_CODE_SERVER_DIR, values.WORKTABS_EXTENSIONS_DIR]);
});

// The agents' record, the viewer and branch name suggestions no longer have switches of their own
// (#517): no source reads the keys, so a harnessRecord or visualizer of false left in the file
// stops nothing, and a leftover branchAgent does not take suggestions from the default agent.
test('no source reads harnessRecord, visualizer or branchAgent from the settings', () => {
  const root = path.join(__dirname, '..', 'src');
  const sources = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.js'));
  const reads = sources.filter((file) => /\bconfig\??\.(harnessRecord|visualizer|branchAgent)\b|['"](harnessRecord|branchAgent)['"]/
    .test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(reads, []);
});

test('outbound recording is off unless the file turns it on with true, and Settings saves it', (t) => {
  assert.equal(configFrom(t).outboundRecording, false);
  assert.equal(configFrom(t, { outboundRecording: 'yes' }).outboundRecording, false);
  const config = configFrom(t, { outboundRecording: true });
  assert.equal(config.outboundRecording, true);
  config.outboundRecording = false;
  saveConfig(config);
  assert.equal(JSON.parse(fs.readFileSync(config.file, 'utf8')).outboundRecording, false);
});

test('the VS Code dialog covers every default and accepts each choice with its original type', () => {
  assert.deepEqual(APPEARANCE_DEFAULTS, {
    'window.menuBarVisibility': 'classic',
    'window.autoDetectColorScheme': true,
    'worktabs.colorTheme': 'vscode',
    'worktabs.colorScheme': 'system',
    'worktabs.darkTheme': 'Jade',
    'worktabs.lightTheme': 'Linen',
    'workbench.editor.editorActionsLocation': 'default',
  });
  for (const { key, initial, choices } of editorFields()) {
    assert.ok(choices.some(([value]) => value === initial));
    for (const [value] of choices) {
      assert.deepEqual(editorOverrides({ [key]: value }), value === initial ? {} : { [key]: value });
    }
  }
});

test('legacy hidden and default toolbars return to the tab bar while title bar survives the upgrade', (t) => {
  const location = 'workbench.editor.editorActionsLocation';
  assert.equal(editorFields().some((field) => field.key === location), false);
  assert.equal(editorFields().find((field) => field.key === 'agentLaunchButtons').initial, 'hidden');
  for (const old of ['default', 'hidden', 'titleBar', undefined]) {
    const config = configFrom(t, { editorSettings: { [location]: old } });
    const expected = old === 'titleBar' ? old : 'default';
    assert.equal(effectiveEditorSettings(config.editorSettings)[location], expected);
    assert.equal(config.editorSettings.agentLaunchButtons, undefined);
    assert.deepEqual(effectiveEditorSettings({ [location]: old, agentLaunchButtons: 'show' }),
      { ...APPEARANCE_DEFAULTS, [location]: expected });
  }
  assert.deepEqual(editorOverrides({ agentLaunchButtons: 'other' }), {});
});

test('only known overrides survive loading and saving editor defaults', (t) => {
  const config = configFrom(t, { editorSettings: {
    'window.menuBarVisibility': 'compact', 'window.autoDetectColorScheme': false,
    'workbench.editor.editorActionsLocation': 'titleBar',
    'workbench.startupEditor': 'readme', 'chat.disableAIFeatures': false,
    'security.workspace.trust.enabled': false, 'extensions.autoUpdate': 'on',
    'telemetry.telemetryLevel': 'all', 'chatgpt.cliExecutable': 'ignored',
  } });
  const overrides = {
    'window.menuBarVisibility': 'compact', 'window.autoDetectColorScheme': false,
    'workbench.editor.editorActionsLocation': 'titleBar',
  };
  assert.deepEqual(config.editorSettings, overrides);
  saveConfig(config);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file, 'utf8')).editorSettings, overrides);
  assert.equal(APPEARANCE_DEFAULTS['window.menuBarVisibility'], 'classic');
});

test('config defaults to Claude Code as the only agent', (t) => {
  const config = configFrom(t);
  assert.deepEqual(config.agents, ['claude']);
  assert.equal(config.defaultAgent, 'claude');
  assert.deepEqual(config.extensions, ['Anthropic.claude-code']);
});

test('config normalizes Codex-only agent settings and installs only its extension', (t) => {
  const config = configFrom(t, {
    agents: ['codex'],
    defaultAgent: 'claude',
    extensions: ['Anthropic.claude-code', 'publisher.extra'],
  });
  assert.deepEqual(config.agents, ['codex']);
  assert.equal(config.defaultAgent, 'codex');
  assert.deepEqual(config.extensions, ['OpenAI.chatgpt', 'publisher.extra']);
});

test('a Google extension from before the agent picker stays enabled until deselected', (t) => {
  const config = configFrom(t, { agents: ['codex'], defaultAgent: 'codex',
    extensions: ['theme.extra', 'google.google-antigravity', 'Google.google-antigravity'] });
  assert.deepEqual(config.agents, ['codex', 'antigravity']);
  assert.equal(config.defaultAgent, 'codex');
  assert.deepEqual(config.extensions, ['OpenAI.chatgpt', 'Google.google-antigravity', 'theme.extra']);
  saveConfig({ ...config, agents: ['codex'] }, ['agents']);
  const root = path.dirname(config.file);
  const again = loadConfig(root, root, false);
  assert.deepEqual(again.agents, ['codex']);
  assert.deepEqual(again.extensions, ['OpenAI.chatgpt', 'theme.extra']);
});

test('editing extras before agent settings also preserves the migrated agent', (t) => {
  const config = configFrom(t, { extensions: ['Google.google-antigravity'] });
  assert.equal(config.needsAgentChoice, false);
  saveConfig({ ...config, extensions: ['theme.extra'] }, ['extensions']);
  const root = path.dirname(config.file);
  const again = loadConfig(root, root, false);
  assert.deepEqual(again.agents, ['claude', 'antigravity']);
  assert.deepEqual(again.extensions, ['Anthropic.claude-code', 'Google.google-antigravity', 'theme.extra']);
});

test('config can enable Claude Code and Codex with either as the default', (t) => {
  const config = configFrom(t, { agents: ['claude', 'codex'], defaultAgent: 'codex' });
  assert.deepEqual(config.agents, ['claude', 'codex']);
  assert.equal(config.defaultAgent, 'codex');
  assert.deepEqual(config.extensions, ['Anthropic.claude-code', 'OpenAI.chatgpt']);
});

test('Codex approval defaults to automatic review independently of Claude permissions', (t) => {
  const config = configFrom(t, { permissionMode: 'plan' });
  assert.equal(config.codexApprovalMode, 'auto-review');
  assert.equal(config.permissionMode, 'plan');
});

test('manual Codex approval persists across loading another tab or restarting', (t) => {
  const config = configFrom(t);
  config.codexApprovalMode = 'manual';
  config.permissionMode = 'acceptEdits';
  saveConfig(config);
  const loaded = loadConfig(path.dirname(config.file), path.join(path.dirname(config.file), 'user'), false);
  assert.equal(loaded.codexApprovalMode, 'manual');
  assert.equal(loaded.permissionMode, 'acceptEdits');
});

test('unknown Codex preferences normalize to the supported default', (t) => {
  assert.equal(configFrom(t, { codexApprovalMode: 'full-access' }).codexApprovalMode, 'auto-review');
});

test('theme selection validates the family and keeps the independent VS Code preference', t => {
  const { effectiveEditorSettings } = require('../src/code-server/editor-defaults');
  const family = 'worktabs.colorTheme';
  const scheme = 'worktabs.colorScheme';
  const auto = 'window.autoDetectColorScheme';
  const editorSettings = { [family]: 'worktabs', [scheme]: 'system', [auto]: false, 'worktabs.lightTheme': 'Sky' };
  const config = configFrom(t, { editorSettings });
  assert.equal(effectiveEditorSettings(config.editorSettings)[auto], true);
  assert.equal(effectiveEditorSettings({ [family]: 'worktabs', [scheme]: 'light' })[auto], false);
  assert.equal(effectiveEditorSettings({ ...editorSettings, [family]: 'vscode' })[auto], false);
  assert.deepEqual(config.editorSettings, { [family]: 'worktabs', [auto]: false, 'worktabs.lightTheme': 'Sky' });
  assert.deepEqual(editorOverrides({ [family]: 'Worktabs', [scheme]: 'black', 'worktabs.darkTheme': 'Carbon', 'worktabs.themeBackup': {} }), {});
  // A family from before v0.26 keeps the Worktabs themes on, with the first of each kind.
  for (const old of ['Carbon', 'Fjord', 'Paper']) {
    assert.deepEqual(effectiveEditorSettings(configFrom(t, { editorSettings: { [family]: old } }).editorSettings),
      { ...APPEARANCE_DEFAULTS, [family]: 'worktabs' });
  }
});

test('config applies the default minimum release age and merges exceptions over it', (t) => {
  assert.deepEqual(configFrom(t).minimumReleaseAge, { default: 7, 'anthropic.claude-code': 2, 'openai.chatgpt': 2, 'google.google-antigravity': 2 });
  assert.deepEqual(configFrom(t, { minimumReleaseAge: { 'Anthropic.claude-code': 0, 'code-server': 14 } }).minimumReleaseAge,
    { default: 7, 'anthropic.claude-code': 0, 'openai.chatgpt': 2, 'google.google-antigravity': 2, 'code-server': 14 });
  assert.deepEqual(configFrom(t, { minimumReleaseAge: 0 }).minimumReleaseAge, { default: 0 });
});

test('Settings saves one release age at a time and a restart reads it back (#414)', (t) => {
  const appDir = tempDir(t);
  const previous = process.env.WORKTABS_CONFIG;
  delete process.env.WORKTABS_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKTABS_CONFIG;
    else process.env.WORKTABS_CONFIG = previous;
  });
  const file = path.join(appDir, 'config.local.json');
  fs.writeFileSync(file, `${JSON.stringify({ locale: 'ja', minimumReleaseAge: 3 })}\n`);
  const load = () => loadConfig(appDir, path.join(appDir, 'user'), false);
  const config = load();
  assert.deepEqual(config.releaseAgeOverrides, { default: 3, 'anthropic.claude-code': 3, 'openai.chatgpt': 3, 'google.google-antigravity': 3 });

  saveReleaseAge(config, 'OpenAI.chatgpt', 0);
  // Other settings, including ones changed in the file since it was loaded, stay.
  const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...edited, theme: 'light' })}\n`);
  saveReleaseAge(config, 'code-server', 14);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    locale: 'ja', theme: 'light', minimumReleaseAge: { default: 3, 'anthropic.claude-code': 3, 'openai.chatgpt': 0, 'google.google-antigravity': 3, 'code-server': 14 },
  });
  assert.equal(config.minimumReleaseAge['openai.chatgpt'], 0);
  assert.equal(config.releaseAgeOverrides['code-server'], 14);
  const again = load();
  assert.deepEqual(again.minimumReleaseAge, { default: 3, 'anthropic.claude-code': 3, 'openai.chatgpt': 0, 'google.google-antigravity': 3, 'code-server': 14 });

  // Back to the defaults, one by one, until the setting is gone.
  for (const key of ['default', 'anthropic.claude-code', 'openai.chatgpt', 'google.google-antigravity', 'code-server']) saveReleaseAge(again, key, null);
  assert.equal('minimumReleaseAge' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
  assert.deepEqual(load().minimumReleaseAge, { default: 7, 'anthropic.claude-code': 2, 'openai.chatgpt': 2, 'google.google-antigravity': 2 });

  // A value that is not a whole number of days, or a key that names nothing, changes nothing.
  const before = fs.readFileSync(file, 'utf8');
  for (const [key, value] of [['default', 1.5], ['default', -1], ['default', 366], ['default', NaN], ['../x', 1], ['', 1], [null, 1]]) {
    assert.throws(() => saveReleaseAge(again, /** @type {any} */ (key), value), /whole number of days from 0 to 365/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('persistent SSH hosts default to none and accept only explicit aliases', (t) => {
  assert.deepEqual(configFrom(t).persistentSshHosts, []);
  assert.deepEqual(configFrom(t, { persistentSshHosts: 'lab' }).persistentSshHosts, []);
  const config = configFrom(t, { persistentSshHosts: ['Lab', '*', null, 'ssh:host'] });
  assert.deepEqual(config.persistentSshHosts, ['lab']);
  saveConfig(config);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file, 'utf8')).persistentSshHosts, ['Lab', '*', null, 'ssh:host']);
});

test('hosted browser aliases must also opt in to persistent SSH', t => {
  assert.deepEqual(configFrom(t, { hostedSshHosts: ['lab'] }).hostedSshHosts, []);
  assert.deepEqual(configFrom(t, { hostedSshHosts: 'lab', persistentSshHosts: ['lab'] }).hostedSshHosts, []);
  assert.deepEqual(configFrom(t, {
    hostedSshHosts: ['Lab', 'other', null, '*'], persistentSshHosts: ['lab', 'dev'],
  }).hostedSshHosts, ['lab']);
});
