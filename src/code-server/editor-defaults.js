// Keep the choices and the values accepted from the dialog and config.json together.
// Build the labels after the app has picked its language.
const { t } = require('../i18n');

function editorFields() {
  return [
    { key: 'window.menuBarVisibility', label: t('Menu bar'), initial: 'classic', choices: [
      ['classic', t('Top, except in full screen')], ['visible', t('Always on top')],
      ['compact', t('Side bar button')], ['toggle', t('Show on demand')], ['hidden', t('Hidden')],
    ] },
    { key: 'worktabs.colorTheme', label: t('Color theme'), initial: 'vscode', choices: [
      ['vscode', t('Follow VS Code')], ['Carbon', 'Carbon'], ['Fjord', 'Fjord'], ['Paper', 'Paper'],
    ] },
    { key: 'worktabs.colorScheme', label: t('Appearance'), initial: 'system', choices: [
      ['system', t('Follow system')], ['dark', t('Dark')], ['light', t('Light')],
    ] },
    { key: 'window.autoDetectColorScheme', label: t('Follow system colors'), initial: true,
      choices: [[true, t('On')], [false, t('Off')]] },
    { key: 'workbench.editor.editorActionsLocation', label: t('Editor actions'), initial: 'default', choices: [
      ['default', t('Tab bar (default)')], ['titleBar', t('Title bar')], ['hidden', t('Hidden')],
    ] },
  ];
}

const APPEARANCE_DEFAULTS = Object.fromEntries(editorFields().map(({ key, initial }) => [key, initial]));

// Save only overrides, so a later release can change a default.
function editorOverrides(input) {
  const overrides = {};
  for (const { key, initial, choices } of editorFields()) {
    const value = input?.[key];
    if (value !== initial && choices.some(([choice]) => choice === value)) overrides[key] = value;
  }
  return overrides;
}

// Keep the independent Follow VS Code preference in config.json. Only
// the running editor needs the effective value for the selected family.
function effectiveEditorSettings(input) {
  const settings = { ...APPEARANCE_DEFAULTS, ...input };
  if (settings['worktabs.colorTheme'] !== 'vscode') {
    settings['window.autoDetectColorScheme'] = settings['worktabs.colorScheme'] === 'system';
  }
  return settings;
}

module.exports = { APPEARANCE_DEFAULTS, editorFields, editorOverrides, effectiveEditorSettings };
