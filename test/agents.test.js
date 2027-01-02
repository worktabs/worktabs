const assert = require('node:assert/strict');
const test = require('node:test');
const { agentsForLocation, codexSetupWarnings, managedAgentSettings } = require('../src/agents/agents');

test('only hosted SSH browsers omit Antigravity from the enabled agents', () => {
  const choices = ['antigravity', 'codex', 'claude'];
  assert.deepEqual(agentsForLocation(choices, false), choices);
  assert.deepEqual(agentsForLocation(choices, true), ['codex', 'claude']);
  assert.deepEqual(agentsForLocation(['antigravity'], true), []);
});

test('managedAgentSettings keeps the Claude wrapper settings', () => {
  assert.deepEqual(managedAgentSettings({ agents: ['claude'], wrapper: 'C:\\app\\claude-wrap.exe', permissionMode: 'auto', locale: 'ja' }), {
    'claudeCode.claudeProcessWrapper': 'C:\\app\\claude-wrap.exe',
    'claudeCode.initialPermissionMode': 'auto',
  });
});

test('managedAgentSettings sets Codex editor settings', () => {
  assert.deepEqual(managedAgentSettings({ agents: ['codex'], locale: 'ja' }), {
    'chatgpt.openOnStartup': false,
    'chatgpt.runCodexInWindowsSubsystemForLinux': false,
    'chatgpt.localeOverride': 'ja',
  });
});

test('managedAgentSettings clears managed optional values', () => {
  assert.deepEqual(managedAgentSettings({ agents: ['claude', 'codex'], wrapper: '/app/claude-wrap', permissionMode: '', locale: 'en' }), {
    'claudeCode.claudeProcessWrapper': '/app/claude-wrap',
    'claudeCode.initialPermissionMode': undefined,
    'chatgpt.openOnStartup': false,
    'chatgpt.runCodexInWindowsSubsystemForLinux': false,
    'chatgpt.localeOverride': undefined,
  });
});

test('codexSetupWarnings checks setup only when Codex is the default agent, which suggests branch names', async () => {
  let calls = 0;
  const resolve = async () => { calls++; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  assert.deepEqual(await codexSetupWarnings({ agents: ['claude'], resolve }), []);
  assert.deepEqual(await codexSetupWarnings({ agents: ['claude', 'codex'], defaultAgent: 'claude', resolve }), []);
  // A branchAgent left from before #517 is not read.
  assert.deepEqual(await codexSetupWarnings(/** @type {any} */ ({ agents: ['claude', 'codex'], defaultAgent: 'claude', branchAgent: 'codex', resolve })), []);
  assert.equal(calls, 0);
  const warnings = await codexSetupWarnings({ agents: ['codex'], defaultAgent: 'codex', resolve });
  assert.equal(calls, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /install it from Open VSX.*Settings > Extensions/);
});

test('codexSetupWarnings stays quiet when the extension executable is available', async () => {
  const resolve = async (folder, agent, options) => {
    assert.equal(folder, '');
    assert.equal(agent, 'codex');
    assert.equal(options.extensionsDir, '/extensions');
    return '/extensions/codex';
  };
  assert.deepEqual(await codexSetupWarnings({ agents: ['codex'], defaultAgent: 'codex', extensionsDir: '/extensions', resolve }), []);
});
