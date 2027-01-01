const assert = require('node:assert/strict');
const test = require('node:test');
const { addedExtension, checkedIdleMinutes, checkedLocale, checkedPermissionMode, extraExtensions } = require('../src/window/general-settings');

test('the permission mode, idle minutes and language are taken only as Settings offers them', () => {
  for (const mode of ['auto', 'manual', 'acceptEdits', 'plan']) assert.equal(checkedPermissionMode(mode), mode);
  // An empty mode and the extension's own values stay in the file, but Settings does not send them.
  for (const mode of ['', 'default', 'bypassPermissions', 'Auto', null, 1]) assert.equal(checkedPermissionMode(mode), null, String(mode));
  assert.equal(checkedIdleMinutes(0), 0);
  assert.equal(checkedIdleMinutes(1440), 1440);
  for (const minutes of [-1, 1441, 1.5, '30', NaN, null]) assert.equal(checkedIdleMinutes(minutes), null, String(minutes));
  assert.deepEqual(['', 'en', 'ja'].map(checkedLocale), ['', 'en', 'ja']);
  for (const locale of ['de', 'JA', 'ja-JP', null]) assert.equal(checkedLocale(locale), null, String(locale));
});

test('the extra extensions leave out the agents, and an ID is added once, checked', () => {
  assert.deepEqual(extraExtensions(['Anthropic.claude-code', 'acme.tools', 'OpenAI.chatgpt', 'Google.google-antigravity', '', 7, 'C:\\x.vsix', 'b.c@1.0.0']), ['acme.tools', 'C:\\x.vsix', 'b.c@1.0.0']);
  assert.deepEqual(extraExtensions(undefined), []);
  const errors = {
    invalid: (text) => new Error(`invalid ${text}`),
    duplicate: (id) => new Error(`duplicate ${id}`),
    managed: (id) => new Error(`managed ${id}`),
  };
  assert.deepEqual(addedExtension(['acme.tools'], '  esbenp.prettier-vscode ', errors), ['acme.tools', 'esbenp.prettier-vscode']);
  for (const text of ['', 'prettier', 'a.b.c', 'a/b', '-a.b', 'a .b', 42, `a.${'b'.repeat(300)}`]) {
    assert.throws(() => addedExtension([], text, errors), /^Error: invalid/, String(text));
  }
  // In any case, and with a version written in the file.
  assert.throws(() => addedExtension(['ACME.Tools'], 'acme.tools', errors), /duplicate acme.tools/);
  assert.throws(() => addedExtension(['b.c@1.0.0'], 'B.C', errors), /duplicate B.C/);
  for (const id of ['anthropic.claude-code', 'openai.chatgpt', 'google.google-antigravity', 'worktabs.worktabs-helper']) assert.throws(() => addedExtension([], id, errors), /managed/);
});
