const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadConfig, saveConfig } = require('../src/config');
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

test('turning off the Visualizer leaves Harness enabled', (t) => {
  assert.equal(configFrom(t).visualizer, true);
  const config = configFrom(t, { visualizer: false });
  assert.equal(config.harnessRecord, true);
  assert.equal(config.visualizer, false);
  saveConfig(config);
  assert.equal(JSON.parse(fs.readFileSync(config.file, 'utf8')).visualizer, false);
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
  assert.equal(config.branchAgent, 'claude');
  assert.deepEqual(config.extensions, ['Anthropic.claude-code']);
});

test('config normalizes Codex-only agent settings and installs only its extension', (t) => {
  const config = configFrom(t, {
    agents: ['codex'],
    defaultAgent: 'claude',
    branchAgent: 'default',
    extensions: ['Anthropic.claude-code', 'publisher.extra'],
  });
  assert.deepEqual(config.agents, ['codex']);
  assert.equal(config.defaultAgent, 'codex');
  assert.equal(config.branchAgent, 'default');
  assert.deepEqual(config.extensions, ['OpenAI.chatgpt', 'publisher.extra']);
});

test('config can enable both agents and keep branch generation on one of them', (t) => {
  const config = configFrom(t, { agents: ['claude', 'codex'], defaultAgent: 'codex', branchAgent: 'claude' });
  assert.deepEqual(config.agents, ['claude', 'codex']);
  assert.equal(config.defaultAgent, 'codex');
  assert.equal(config.branchAgent, 'claude');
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
  assert.deepEqual(configFrom(t).minimumReleaseAge, { default: 7, 'anthropic.claude-code': 2, 'openai.chatgpt': 2 });
  assert.deepEqual(configFrom(t, { minimumReleaseAge: { 'Anthropic.claude-code': 0, 'code-server': 14 } }).minimumReleaseAge,
    { default: 7, 'anthropic.claude-code': 0, 'openai.chatgpt': 2, 'code-server': 14 });
  assert.deepEqual(configFrom(t, { minimumReleaseAge: 0 }).minimumReleaseAge, { default: 0 });
});
