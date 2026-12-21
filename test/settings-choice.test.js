const assert = require('node:assert/strict');
const test = require('node:test');
const { readAgentChoices } = require('../src/dialog/settings-choice');

function input(value, checked) {
  return { value, checked };
}

test('agent choices keep every checked provider in display order', () => {
  const inputs = [input('claude', true), input('codex', true), input('future', false)];
  assert.deepEqual(readAgentChoices(inputs, inputs[0]), ['claude', 'codex']);
});

test('the last agent cannot be unchecked', () => {
  const inputs = [input('claude', false), input('codex', false)];
  assert.deepEqual(readAgentChoices(inputs, inputs[1]), ['codex']);
  assert.equal(inputs[1].checked, true);
});

test('a select shows a value it does not offer as a choice of its own, and an alias as what it stands for', () => {
  const { shownChoice } = require('../src/dialog/settings-choice');
  const offered = ['auto', 'manual', 'acceptEdits', 'plan'];
  const aliases = { '': 'manual', default: 'manual' };
  assert.deepEqual(shownChoice('plan', offered, aliases), { value: 'plan', extra: false });
  assert.deepEqual(shownChoice('', offered, aliases), { value: 'manual', extra: false });
  assert.deepEqual(shownChoice('default', offered, aliases), { value: 'manual', extra: false });
  assert.deepEqual(shownChoice('bypassPermissions', offered, aliases), { value: 'bypassPermissions', extra: true });
  assert.deepEqual(shownChoice('de', ['', 'en', 'ja']), { value: 'de', extra: true });
});

test('an extension ID typed in Settings is checked before it is sent', () => {
  const { extensionIdEntry } = require('../src/dialog/settings-choice');
  assert.deepEqual(extensionIdEntry('  esbenp.prettier-vscode ', []), { id: 'esbenp.prettier-vscode' });
  assert.deepEqual(extensionIdEntry('  ', []), { error: 'empty' });
  for (const text of ['prettier', 'a.b.c', 'https://open-vsx.org/extension/a/b', 'a.b@1.0.0']) assert.deepEqual(extensionIdEntry(text, []), { error: 'invalid' }, text);
  assert.deepEqual(extensionIdEntry('Acme.Tools', ['acme.tools']), { error: 'duplicate' });
  assert.deepEqual(extensionIdEntry('b.c', ['B.C@1.0.0']), { error: 'duplicate' });
});
