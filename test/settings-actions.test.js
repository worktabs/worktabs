const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./support');
const { loadConfig, saveConfig } = require('../src/config');
const test = require('node:test');
const { createSettingsActions } = require('../src/window/settings-actions');
const { APPEARANCE_DEFAULTS } = require('../src/code-server/editor-defaults');

function setup(overrides = {}) {
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  const config = { agents: ['claude'], defaultAgent: 'claude', codexApprovalMode: 'ask',
    repos: [], resolvedExtensions: ['a.b'], resolvedExtensionsDir: '/ext', file: '/cfg/config.json' };
  const frame = { executeJavaScript: async (script) => calls.push(['frame', script]) };
  const codexHost = { url: 'http://h/contrib/webview/browser/pre/index.html?extensionId=openai.chatgpt' };
  const codexFrame = { ...frame, url: 'http://h/contrib/webview/browser/pre/fake.html', parent: codexHost };
  const tab = { view: { webContents: { mainFrame: { framesInSubtree: [codexHost, codexFrame] } } } };
  const local = { ensureExtensions: async (specs) => calls.push(['ensure', specs]) };
  const wsl = { name: 'Ubuntu' };
  const actions = createSettingsActions({
    config, saveConfig: (c, keys) => calls.push(['save', keys]), tabs: new Map([['t1', tab]]),
    servers: () => local, wslServers: new Map([['ubuntu', wsl]]), managedSettings: () => ({ managed: true }),
    extensionSpecs: () => ['spec'],
    refreshResolvedExtensions: record('refreshResolved'), usagePolling: { refresh: record('usage') },
    pushState: record('push'), messageBox: record('messageBox'),
    showOpenDialog: async () => ({ canceled: false, filePaths: [path.resolve('picked')] }),
    openPath: async (target) => { calls.push(['openPath', target]); return ''; },
    repositories: { add: record('addRepo') }, refreshRepos: record('refreshRepos'),
    repoRoot: async (folder) => folder,
    rememberCandidate: (item) => ({ key: 'k', id: item.id }), readVsix: (file) => ({ id: path.basename(file) }),
    localExtensions: () => [{ id: 'x.y' }],
    exists: () => false, schedule: () => {}, platform: 'win32', env: {},
    ...overrides,
  });
  return { actions, calls, config, local, wsl };
}

test('saving settings takes the agents, tells open Codex chats, and updates the servers', async () => {
  const { actions, calls, config, local } = setup();
  assert.deepEqual(await actions.saveSettings({ agents: ['claude', 'codex'], defaultAgent: 'codex', codexApprovalMode: 'auto' }), { ok: true });
  assert.deepEqual(config.agents, ['claude', 'codex']);
  assert.equal(config.defaultAgent, 'codex');
  assert.deepEqual(config.extensions, ['Anthropic.claude-code', 'OpenAI.chatgpt']);
  assert.deepEqual(calls.find((call) => call[0] === 'save'), ['save', ['agents', 'defaultAgent', 'codexApprovalMode']]);
  const told = calls.filter((call) => call[0] === 'frame');
  assert.equal(told.length, 1);
  assert.match(told[0][1], new RegExp(`setPreference\\(${JSON.stringify(config.codexApprovalMode)}\\)`));
  assert.deepEqual(local.managedSettings, { managed: true });
  assert.deepEqual(calls.filter((call) => call[0] === 'usage').map((call) => call[1]), ['claude', 'codex']);
});

test('selecting Antigravity installs it and refreshes usage without asking about other agents', async () => {
  const installed = [];
  const { actions, calls, config } = setup({ ensureAgent: async agent => { installed.push(agent); } });
  config.codexApprovalMode = 'auto-review';
  config.unsetApprovals = ['permissionMode', 'codexApprovalMode'];
  const input = { agents: ['antigravity'], defaultAgent: 'antigravity' };
  assert.deepEqual(await actions.saveSettings(input), { ok: true });
  assert.equal(config.defaultAgent, 'antigravity');
  assert.deepEqual(config.extensions, ['Google.google-antigravity']);
  assert.deepEqual(installed, ['antigravity']);
  assert.deepEqual(calls.filter(([name]) => name === 'usage'), [['usage', 'antigravity']]);
  assert.deepEqual(config.unsetApprovals, ['permissionMode', 'codexApprovalMode']);
});

test('only an explicit Antigravity choice updates Google settings, never the Worktabs profile', async t => {
  const permissions = require('../src/agents/antigravity/permissions').createAntigravityPermissions(tempDir(t));
  const { actions, calls } = setup({ antigravityPermissions: permissions });
  const agents = ['antigravity'];
  const input = { agents, antigravityPermissionPreset: 'auto', previousAntigravityPermissionPreset: '' };
  assert.ok((await actions.saveSettings({ ...input, agents: ['claude'] })).error);
  assert.equal(permissions.read(), '');
  assert.deepEqual(await actions.saveSettings({ agents }), { ok: true });
  assert.equal(permissions.read(), '');
  assert.deepEqual(await actions.saveSettings(input), { ok: true });
  assert.equal(permissions.read(), 'auto');
  assert.ok((await actions.saveSettings({ ...input, antigravityPermissionPreset: 'request-review' })).error);
  assert.equal(permissions.read(), 'auto');
  assert.ok(calls.filter(([name]) => name === 'save').every(([, keys]) => !keys.includes('antigravityPermissionPreset')));
});

test('saving a preset waits for the profile selected by the login shell', async t => {
  const home = tempDir(t);
  const env = {};
  const permissions = Promise.resolve().then(() => {
    require('../src/shell-env').applyShellEnv(env, { ANTIGRAVITY_CONFIG_REL_DIR: 'alternate' });
    return require('../src/agents/antigravity/permissions').createAntigravityPermissions(home, env);
  });
  const { actions } = setup({ antigravityPermissions: permissions });
  const result = await actions.saveSettings({
    agents: ['antigravity'], antigravityPermissionPreset: 'auto', previousAntigravityPermissionPreset: '',
  });
  assert.match(result.error, /Reopen Settings/);
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
});

test('a failed Worktabs save cannot grant permissions outside Worktabs', async t => {
  const permissions = require('../src/agents/antigravity/permissions').createAntigravityPermissions(tempDir(t));
  const { actions } = setup({ antigravityPermissions: permissions, saveConfig() { throw new Error('disk full'); } });
  await assert.rejects(actions.saveSettings({
    agents: ['antigravity'], antigravityPermissionPreset: 'auto', previousAntigravityPermissionPreset: '',
  }), /disk full/);
  assert.equal(permissions.read(), '');
});

test('a concurrent preset change leaves the Worktabs save in effect and reports the conflict', async t => {
  const permissions = require('../src/agents/antigravity/permissions').createAntigravityPermissions(tempDir(t));
  const { actions, config, calls } = setup({
    antigravityPermissions: permissions, saveConfig() { permissions.save('request-review', ''); },
  });
  const result = await actions.saveSettings({
    agents: ['antigravity'], antigravityPermissionPreset: 'auto', previousAntigravityPermissionPreset: '',
  });
  assert.match(result.error, /Reopen Settings/);
  assert.equal(permissions.read(), 'request-review');
  assert.deepEqual(config.agents, ['antigravity']);
  assert.ok(calls.some(([name]) => name === 'push'));
});

test('enabling a second agent requires its own choice and preserves it through restart', async (t) => {
  const previous = process.env.WORKTABS_CONFIG;
  delete process.env.WORKTABS_CONFIG;
  t.after(() => { if (previous !== undefined) process.env.WORKTABS_CONFIG = previous; });
  for (const [first, second, key, mode] of [
    ['claude', 'codex', 'codexApprovalMode', 'auto-review'],
    ['codex', 'claude', 'permissionMode', 'auto'],
  ]) {
    const dir = tempDir(t);
    const file = path.join(dir, 'config.local.json');
    fs.writeFileSync(file, JSON.stringify({ agents: [first], defaultAgent: first }));
    const config = loadConfig(dir, dir, false);
    const { actions } = setup({ config, saveConfig, servers: () => null, wslServers: new Map(), tabs: new Map() });
    const agents = [first, second];
    const input = { agents, defaultAgent: first };
    const original = fs.readFileSync(file, 'utf8');
    for (const value of [undefined, '', 'full-access']) {
      assert.match((await actions.saveSettings({ ...input, [key]: value })).error, /Choose how/);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
    }
    await actions.saveSettings({ ...input, [key]: mode });
    assert.deepEqual(config.agents, agents);
    assert.ok(!config.unsetApprovals.includes(key));
    await actions.saveSettings({ agents: [first], defaultAgent: first });
    const again = loadConfig(dir, dir, false);
    assert.equal(again[key], mode);
    assert.deepEqual(again.unsetApprovals, [first === 'codex' ? 'codexApprovalMode' : 'permissionMode']);
    const { actions: restarted } = setup({ config: again, saveConfig, servers: () => null, wslServers: new Map(), tabs: new Map() });
    assert.deepEqual(await restarted.saveSettings(input), { ok: true });
    assert.deepEqual(again.agents, agents);
  }
});

test('switching agents replaces agent IDs once and keeps custom extensions', async () => {
  const { actions, config, calls } = setup();
  config.extensions = ['acme.tools', 'anthropic.claude-code', 'acme.tools'];
  await actions.saveSettings({ agents: ['codex'], defaultAgent: 'codex' });
  assert.deepEqual(config.extensions, ['OpenAI.chatgpt', 'acme.tools']);
  assert.equal(calls.filter(([name]) => name === 'refreshResolved').length, 1);
});

test('background setup tries both agents even when one is unavailable', async () => {
  const requests = [];
  const errors = [];
  const { actions } = setup({
    ensureAgent: async (agent) => {
      requests.push(agent);
      if (agent === 'claude') throw new Error('offline');
    },
    log: (line) => errors.push(line),
  });
  await actions.setupAgents({ agents: ['claude', 'codex'] });
  assert.deepEqual(requests, ['claude', 'codex']);
  assert.deepEqual(errors, ['claude not installed: offline']);
});

test('Save retries unfinished agent setup even when the choices have already been saved', async () => {
  const { actions, calls, local } = setup();
  let installs = 0;
  local.ensureExtensions = async () => {
    if (++installs === 1) throw new Error('Open VSX unavailable');
  };
  const input = { agents: ['claude', 'codex'], defaultAgent: 'codex', editorSettings: {} };
  await assert.rejects(actions.saveSettings(input), /Open VSX unavailable/);
  assert.equal(calls.some(([key]) => key === 'push'), false);
  assert.deepEqual(await actions.saveSettings(input), { ok: true });
  assert.equal(installs, 2);
  assert.equal(calls.filter(([key]) => key === 'push').length, 1);
  await actions.saveSettings(input);
  assert.equal(installs, 2);
});

test('saving editor settings reaches all open tabs and future local and WSL starts without reinstalling agents', async () => {
  const applied = [];
  const tabs = new Map([['local', { repo: 'one' }], ['wsl', { repo: 'two' }], ['folder', {}]]);
  const { actions, calls, config, local, wsl } = setup({
    tabs, managedSettings: () => config.editorSettings,
    applySettings: async (id, changes) => { applied.push([id, changes]); return id !== 'folder'; },
  });
  config.codexApprovalMode = 'manual';
  const overrides = {
    'window.menuBarVisibility': 'visible', 'window.autoDetectColorScheme': false,
  };
  await actions.saveSettings({ ...config, editorSettings: { ...overrides, 'workbench.startupEditor': 'readme', 'security.workspace.trust.enabled': false } });
  assert.deepEqual(calls, [['save', ['editorSettings']]]);
  assert.deepEqual(config.editorSettings, overrides);
  assert.deepEqual(applied, [...tabs.keys()].map((id) => [id, overrides]));
  assert.deepEqual(local.managedSettings, overrides);
  assert.deepEqual(wsl.managedSettings, local.managedSettings);
  await actions.saveSettings({ ...config, editorSettings: APPEARANCE_DEFAULTS });
  assert.deepEqual(config.editorSettings, {});
  assert.deepEqual(wsl.managedSettings, {});
  assert.deepEqual(applied.at(-1)[1], Object.fromEntries(Object.keys(overrides).map(key => [key, APPEARANCE_DEFAULTS[key]])));
});

test('launch button saves update tab menus without changing VS Code settings or a title bar choice', async () => {
  const location = 'workbench.editor.editorActionsLocation';
  const tabs = new Map(['local', 'wsl', 'suspended'].map((id) => [id, { id }]));
  const menu = [];
  const { config, actions } = setup({
    tabs, applyButtons: (tab, settings) => menu.push([tab.id, settings.agentLaunchButtons]),
    applySettings: () => assert.fail('menu preferences do not go through the helper'),
  });
  config.codexApprovalMode = 'manual';
  config.editorSettings = { [location]: 'titleBar' };
  const save = (editorSettings) => actions.saveSettings({ ...config, editorSettings });
  await save({ agentLaunchButtons: 'show' });
  assert.deepEqual(config.editorSettings, { [location]: 'titleBar', agentLaunchButtons: 'show' });
  await save({});
  assert.deepEqual(config.editorSettings, { [location]: 'titleBar' });
  assert.deepEqual(menu, ['show', undefined].flatMap((mode) => [...tabs.keys()].map((id) => [id, mode])));
});

test('a failed save leaves editor settings unchanged', async () => {
  const { actions, config } = setup({ saveConfig: () => { throw new Error('write failed'); } });
  config.editorSettings = {};
  await assert.rejects(actions.saveSettings({ ...config, editorSettings: { 'window.menuBarVisibility': 'hidden' } }), /write failed/);
  assert.deepEqual(config.editorSettings, {});
});

test('retrying a failed addition persists the repository once and preserves other settings', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json');
  const original = { repos: [path.join(dir, 'existing')], custom: { keep: true } };
  fs.writeFileSync(file, JSON.stringify(original));
  const previous = process.env.WORKTABS_CONFIG;
  process.env.WORKTABS_CONFIG = file;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKTABS_CONFIG;
    else process.env.WORKTABS_CONFIG = previous;
  });
  const config = loadConfig(dir, dir, true);
  const folder = path.join(dir, 'picked');
  let attempts = 0;
  const { actions, calls } = setup({
    config, repoRoot: async () => folder,
    messageBox: async () => ({ response: 0 }),
    saveConfig: (next, keys) => {
      if (++attempts === 1) throw new Error('disk full');
      saveConfig(next, keys);
    },
  });
  await actions.addRepository();
  assert.deepEqual(config.repos, original.repos);
  assert.equal(calls.some(([name]) => name === 'addRepo' || name === 'refreshRepos'), false);
  await actions.addRepository();
  await actions.addRepository();
  assert.equal(attempts, 2);
  const repos = [...original.repos, folder];
  assert.deepEqual(loadConfig(dir, dir, true).repos, repos);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...original, repos });
});

test('a repository is added once, and a folder outside git is refused', async () => {
  const { actions, calls, config } = setup();
  await actions.addRepository();
  await actions.addRepository();
  assert.deepEqual(config.repos, [path.resolve('picked')]);
  assert.equal(calls.filter((call) => call[0] === 'save').length, 1);
  assert.equal(calls.filter((call) => call[0] === 'addRepo').length, 2);
  const outside = setup({ repoRoot: async () => null });
  await outside.actions.addRepository();
  assert.equal(outside.calls[0][0], 'messageBox');
  assert.deepEqual(outside.config.repos, []);
});

test('the settings file is written before it is opened when it is not there', async () => {
  const { actions, calls } = setup();
  await actions.openConfigFile();
  assert.deepEqual(calls, [['save', undefined], ['openPath', '/cfg/config.json']]);
});

test('a failure to open the settings file reaches the dialog', async () => {
  const { actions } = setup({ openPath: async () => 'No associated app' });
  await assert.rejects(actions.openConfigFile(), /No associated app/);
});

test('extensions picked from VSIX files or a folder become candidates', async () => {
  const { actions } = setup();
  assert.deepEqual(await actions.browseExtensionSource('vsix'), { candidates: [{ key: 'k', id: 'picked' }] });
  assert.deepEqual(await actions.browseExtensionSource('folder'), { candidates: [{ key: 'k', id: 'x.y' }] });
  const canceled = setup({ showOpenDialog: async () => ({ canceled: true, filePaths: [] }) });
  assert.deepEqual(await canceled.actions.browseExtensionSource('vsix'), { candidates: [] });
  assert.deepEqual(await canceled.actions.openDesktopCode(), { canceled: true });
});

test('on Linux VS Code opens with its code command, and a missing one is explained', async () => {
  const commands = [];
  const found = setup({ platform: 'linux', run: (command, args, done) => { commands.push([command, args]); done(null); } });
  assert.deepEqual(await found.actions.openDesktopCode(), { ok: true });
  assert.deepEqual(commands, [['code', []]]);
  const missing = setup({ platform: 'linux', run: (_command, _args, done) => done(Object.assign(new Error('spawn'), { code: 'ENOENT' })) });
  await assert.rejects(missing.actions.openDesktopCode(), /code command was not found/);
});

test('changing any part of the theme choice resends all of it to ready tabs and keeps the preference for later starts', async () => {
  const { effectiveEditorSettings } = require('../src/code-server/editor-defaults');
  const sent = [];
  const { actions, config, local, wsl } = setup({
    tabs: new Map([['local', {}], ['wsl', {}], ['suspended', {}]]),
    managedSettings: () => effectiveEditorSettings(config.editorSettings),
    applySettings: async (id, settings) => { sent.push([id, settings]); return id !== 'suspended'; },
  });
  const family = 'worktabs.colorTheme';
  const scheme = 'worktabs.colorScheme';
  const auto = 'window.autoDetectColorScheme';
  config.codexApprovalMode = 'manual';
  config.editorSettings = { [auto]: false };
  const darkTheme = 'worktabs.darkTheme';
  const lightTheme = 'worktabs.lightTheme';
  for (const [name, mode, themes, effective] of [['worktabs', 'system', {}, true], ['worktabs', 'system', { [darkTheme]: 'Midnight' }, true],
    ['worktabs', 'light', { [darkTheme]: 'Midnight', [lightTheme]: 'Honey' }, false], ['worktabs', 'system', {}, true], ['vscode', 'system', {}, false]]) {
    await actions.saveSettings({ ...config, editorSettings: { [family]: name, [scheme]: mode, [auto]: false, ...themes } });
    assert.deepEqual(sent.splice(0), ['local', 'wsl', 'suspended'].map(id =>
      [id, { [family]: name, [scheme]: mode, [darkTheme]: 'Jade', [lightTheme]: 'Linen', ...themes, [auto]: effective }]));
    assert.equal(config.editorSettings[auto], false);
    assert.equal(local.managedSettings[auto], effective);
    assert.deepEqual(local.managedSettings, wsl.managedSettings);
  }
});

test('saving settings passes the Repositories rows on, checked, and stops when they cannot be saved', async () => {
  const saved = [];
  const { actions, calls } = setup({ saveSources: (choices) => saved.push(choices) });
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', sources: { wsl: { Ubuntu: false, Bad: 'x' }, ssh: { box: true } } });
  assert.deepEqual(saved, [{ wsl: { Ubuntu: false }, ssh: { box: true } }]);
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', sources: null });
  assert.equal(saved.length, 1);
  const failing = setup({ saveSources: () => { throw new Error('EACCES'); } });
  await assert.rejects(failing.actions.saveSettings({ agents: ['claude'], sources: { ghq: false } }), /EACCES/);
  assert.equal(failing.calls.some((call) => call[0] === 'save'), false);
  assert.ok(calls);
});

test('saving settings passes the lists of the Locations page on, checked, with the rows', async () => {
  const saved = [];
  const { actions } = setup({ saveSources: (choices, lists) => saved.push([choices, lists]) });
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', sources: null, locations: { removeRepos: ['C:\\a', 5], unclonedRepos: 'off' } });
  assert.deepEqual(saved, [[null, { removeRepos: ['C:\\a'] }]]);
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', sources: null, locations: null });
  assert.equal(saved.length, 1);
});

test('"Add…" in Settings adds a repository once and tells the page what went wrong', async () => {
  const { actions, calls, config } = setup();
  assert.deepEqual(await actions.addRepositoryFromSettings(), { root: path.resolve('picked'), added: true });
  assert.deepEqual(config.repos, [path.resolve('picked')]);
  assert.deepEqual(calls.map(([name]) => name), ['save', 'addRepo', 'refreshRepos']);
  assert.deepEqual(await actions.addRepositoryFromSettings(), { root: path.resolve('picked'), added: false });
  assert.equal(calls.length, 3);
  const outside = setup({ repoRoot: async () => null });
  assert.match((await outside.actions.addRepositoryFromSettings()).error, /not a git repository/);
  assert.deepEqual(outside.calls, []);
  const canceled = setup({ showOpenDialog: async () => ({ canceled: true, filePaths: [] }) });
  assert.deepEqual(await canceled.actions.addRepositoryFromSettings(), { canceled: true });
  const failing = setup({ saveConfig: () => { throw new Error('EACCES'); } });
  await assert.rejects(failing.actions.addRepositoryFromSettings(), /EACCES/);
  assert.deepEqual(failing.config.repos, []);
  assert.equal(failing.calls.some(([name]) => name === 'addRepo'), false);
});

test('Save takes the permission mode, idle minutes and language as sent, and keeps them when not sent', async () => {
  const sent = [];
  const { actions, calls, config, local } = setup({
    applySettings: async (id, changes) => sent.push([id, changes]),
    managedSettings: () => ({ mode: config.permissionMode }),
  });
  Object.assign(config, { codexApprovalMode: 'auto-review', permissionMode: '', idleSuspendMinutes: 0, locale: '' });
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', idleSuspendMinutes: 0 });
  assert.deepEqual(calls.find(([name]) => name === 'save'), ['save', []]);
  assert.equal(config.permissionMode, '');
  assert.deepEqual(sent, []);
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', permissionMode: 'plan', idleSuspendMinutes: 30, locale: 'ja' });
  assert.deepEqual(calls.filter(([name]) => name === 'save').at(-1), ['save', ['permissionMode', 'idleSuspendMinutes', 'locale']]);
  assert.deepEqual([config.permissionMode, config.idleSuspendMinutes, config.locale], ['plan', 30, 'ja']);
  // The next start of every tab, and the open tabs' next conversation through their helpers.
  assert.deepEqual(local.managedSettings, { mode: 'plan' });
  assert.deepEqual(sent, [['t1', { 'claudeCode.initialPermissionMode': 'plan' }]]);
  // What Settings does not offer is not taken.
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', permissionMode: 'bypassPermissions', idleSuspendMinutes: -5, locale: 'xx' });
  assert.deepEqual([config.permissionMode, config.idleSuspendMinutes, config.locale], ['plan', 30, 'ja']);
  assert.equal(sent.length, 1);
});

test('a new permission mode is not sent to the tabs while Claude Code is off', async () => {
  const sent = [];
  const { actions, config } = setup({ applySettings: async (id, changes) => sent.push([id, changes]) });
  Object.assign(config, { agents: ['codex'], defaultAgent: 'codex', permissionMode: 'auto' });
  await actions.saveSettings({ agents: ['codex'], defaultAgent: 'codex', permissionMode: 'manual' });
  assert.equal(config.permissionMode, 'manual');
  assert.deepEqual(sent, []);
});

test('the update check at start is saved at once and only as a boolean', () => {
  const { actions, calls, config } = setup();
  config.updateCheck = true;
  assert.deepEqual(actions.setUpdateCheck(false), { updateCheck: false });
  assert.deepEqual(calls, [['save', ['updateCheck']]]);
  assert.equal(config.updateCheck, false);
  assert.deepEqual(actions.setUpdateCheck(false), { updateCheck: false });
  assert.equal(calls.length, 1);
  assert.throws(() => actions.setUpdateCheck('on'), /Invalid setting/);
  assert.equal(config.updateCheck, false);
});

test('an extra extension is saved without the agents, installed as at start, and removed without uninstalling', async () => {
  const written = [];
  const { actions, calls, config } = setup({
    saveConfig: (next, keys) => written.push(Object.fromEntries(keys.map((key) => [key, next[key]]))),
    refreshResolvedExtensions: () => { config.resolvedExtensions = [...config.extensions, 'MS-CEINTL.vscode-language-pack-ja']; },
  });
  config.extensions = ['Anthropic.claude-code', 'acme.tools'];
  assert.deepEqual(await actions.addExtension(' esbenp.prettier-vscode '), { extensions: ['acme.tools', 'esbenp.prettier-vscode'] });
  assert.deepEqual(written, [{ extensions: ['acme.tools', 'esbenp.prettier-vscode'] }]);
  assert.deepEqual(config.extensions, ['Anthropic.claude-code', 'acme.tools', 'esbenp.prettier-vscode']);
  assert.deepEqual(calls.map(([name]) => name), ['ensure', 'push']);
  // WSL tabs install it at their next start.
  assert.ok(config.resolvedExtensions.includes('esbenp.prettier-vscode'));
  await assert.rejects(actions.addExtension('ACME.tools'), /already in the list/);
  await assert.rejects(actions.addExtension('anthropic.claude-code'), /managed by Worktabs/);
  await assert.rejects(actions.addExtension('not an id'), /extension ID/);
  assert.equal(written.length, 1);

  assert.deepEqual(actions.removeExtension('acme.tools'), { extensions: ['esbenp.prettier-vscode'] });
  assert.deepEqual(written.at(-1), { extensions: ['esbenp.prettier-vscode'] });
  assert.deepEqual(config.extensions, ['Anthropic.claude-code', 'esbenp.prettier-vscode']);
  assert.equal(calls.filter(([name]) => name === 'ensure').length, 1, 'nothing is uninstalled or installed');
  // An entry not in the list (or an agent's) changes nothing.
  assert.deepEqual(actions.removeExtension('anthropic.claude-code'), { extensions: ['esbenp.prettier-vscode'] });
  assert.equal(written.length, 2);
});

test('an extra extension stays saved when the install stops, and without a server it waits for the start', async () => {
  const failing = setup({ servers: () => ({ ensureExtensions: async () => { throw new Error('VSIX missing'); } }) });
  failing.config.extensions = [];
  assert.deepEqual(await failing.actions.addExtension('acme.tools'), { extensions: ['acme.tools'], error: 'VSIX missing' });
  assert.deepEqual(failing.config.extensions, ['Anthropic.claude-code', 'acme.tools']);
  const waiting = setup({ servers: () => null });
  waiting.config.extensions = [];
  assert.deepEqual(await waiting.actions.addExtension('acme.tools'), { extensions: ['acme.tools'] });
  assert.deepEqual(waiting.calls.map(([name]) => name), ['save', 'refreshResolved']);
  const unwritable = setup({ saveConfig: () => { throw new Error('EACCES'); } });
  unwritable.config.extensions = [];
  await assert.rejects(unwritable.actions.addExtension('acme.tools'), /EACCES/);
  assert.deepEqual(unwritable.config.extensions, []);
});

// Settings > Advanced and the branch-name select are gone (#517): a page from before, or a
// hand-made request, that still sends their values writes nothing.
test('Save takes none of the settings removed in #517', async () => {
  const { actions, calls, config } = setup();
  config.codexApprovalMode = 'auto-review';
  await actions.saveSettings({ agents: ['claude'], defaultAgent: 'claude', branchAgent: 'codex',
    advanced: { harnessRecord: false, visualizer: false, pasteFallback: true, restrictExtensionGallery: false, codeServerDir: 'C:\\cs', extensionsDir: 'D:\\ext' } });
  assert.deepEqual(calls.filter(([name]) => name === 'save').at(-1), ['save', []]);
  for (const key of ['branchAgent', 'harnessRecord', 'visualizer', 'pasteFallback']) assert.equal(key in config, false, key);
});
