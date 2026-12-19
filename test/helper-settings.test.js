const assert = require('node:assert/strict');
const test = require('node:test');
const { applySettings } = require('../helper-extension/settings');

test('applySettings sets and removes each setting, and lists those VS Code refused', async () => {
  const calls = [];
  const update = async (key, value) => {
    calls.push([key, value]);
    if (key === 'not.registered') throw new Error('Unable to write to User Settings because not.registered is not a registered configuration.');
  };
  const failed = await applySettings({ set: { 'editor.fontSize': 15, 'not.registered': true }, remove: ['editor.wordWrap'] }, update);
  assert.deepEqual(calls, [['editor.fontSize', 15], ['not.registered', true], ['editor.wordWrap', undefined]]);
  assert.deepEqual(failed, ['not.registered']);
  assert.deepEqual(await applySettings({}, update), []);
});

const { themeSettings } = require('../helper-extension/theme-settings');
const family = 'worktabs.colorTheme';
const scheme = 'worktabs.colorScheme';
const backup = 'worktabs.themeBackup';
const auto = 'window.autoDetectColorScheme';
const active = 'workbench.colorTheme';
const dark = 'workbench.preferredDarkColorTheme';
const light = 'workbench.preferredLightColorTheme';
const darkTheme = 'worktabs.darkTheme';
const lightTheme = 'worktabs.lightTheme';
const select = (name, mode, themes = {}) => ({ [family]: name, [scheme]: mode, [auto]: mode === 'system', ...themes });

function tab(initial) {
  const values = { ...initial };
  const writes = [];
  const api = {
    read: key => values[key],
    update: async (key, value) => {
      await Promise.resolve();
      if (api.fail === key) throw new Error('write failed');
      writes.push(key);
      if (value === undefined) delete values[key];
      else values[key] = value;
    },
  };
  return { values, writes, api, apply: themeSettings(api) };
}

test('palette changes serialize, survive restart and restore absent keys independently per tab', async () => {
  for (const original of [{ [active]: 'Monokai', [dark]: 'Abyss' }, { [light]: 'Light Modern' }, {}]) {
    const user = { ...original, 'editor.fontSize': 18, 'workbench.preferredHighContrastColorTheme': 'My HC' };
    const { values, writes, api, apply } = tab(user);
    await apply();
    assert.deepEqual(writes, []);
    await Promise.all([apply(select('worktabs', 'dark', { [darkTheme]: 'Topaz' })), apply(select('worktabs', 'light', { [lightTheme]: 'Sky' }))]);
    assert.equal(writes[0], backup);
    assert.equal(writes.filter(key => key === backup).length, 1);
    assert.equal(values[active], 'Worktabs Sky');
    await apply(select('worktabs', 'system'));
    assert.equal(values[dark], 'Worktabs Topaz');
    assert.equal(values[light], 'Worktabs Sky');
    assert.equal(values[auto], true);
    const restart = themeSettings(api);
    await restart();
    await restart({ [family]: 'vscode', [scheme]: 'system', [auto]: false });
    assert.deepEqual(values, { ...user, [family]: 'vscode', [scheme]: 'system', [auto]: false, [darkTheme]: 'Topaz', [lightTheme]: 'Sky' });
  }
});

test('a restricted startup applies only explicit global choices and retries interrupted restores', async () => {
  // A family from before v0.26 selects the first dark theme.
  const { values, writes, api, apply } = tab({ ...select('Paper', 'dark'), [light]: 'My Light' });
  api.fail = backup;
  await assert.rejects(apply(), /write failed/);
  assert.deepEqual(writes, []);
  api.fail = null;
  await apply();
  assert.equal(values[active], 'Worktabs Jade');
  api.fail = dark;
  await assert.rejects(apply(select('vscode', 'system')), /write failed/);
  assert.equal(values[backup].preferredLightColorTheme, 'My Light');
  api.fail = null;
  await themeSettings(api)();
  assert.equal(values[backup], undefined);
  assert.equal(values[light], 'My Light');
  assert.equal(values[dark], undefined);
  assert.equal(values[active], undefined);
  values[backup] = { colorTheme: 'invalid' };
  await assert.rejects(apply(), /Invalid/);
});
