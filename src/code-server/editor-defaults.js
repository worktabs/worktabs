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
    { key: 'agentLaunchButtons', label: t('Agent launch buttons'), initial: 'hidden',
      help: t('Use the chat pane on the right for agent conversations. This setting only affects the Claude Code and Codex buttons above the editor.'),
      choices: [['hidden', t('Hidden (recommended)')], ['show', t('Show')]] },
  ];
}

// Keep the toolbar location managed to clear 'hidden' from both Machine
// and User settings on upgrade. The new choice belongs only to Worktabs.
const LOCATION = 'workbench.editor.editorActionsLocation';
const APPEARANCE_DEFAULTS = {
  ...Object.fromEntries(editorFields().filter(({ key }) => key !== 'agentLaunchButtons').map(({ key, initial }) => [key, initial])),
  [LOCATION]: 'default',
};

// Save only overrides, so a later release can change a default.
function editorOverrides(input) {
  const overrides = {};
  if (input?.[LOCATION] === 'titleBar') overrides[LOCATION] = 'titleBar';
  for (const { key, initial, choices } of editorFields()) {
    const value = input?.[key];
    if (value !== initial && choices.some(([choice]) => choice === value)) overrides[key] = value;
  }
  return overrides;
}

// Keep the independent Follow VS Code preference in config.json. Only
// the running editor needs the effective value for the selected family.
function effectiveEditorSettings(input) {
  /** @type {Record<string, string | boolean>} */
  const settings = { ...APPEARANCE_DEFAULTS, ...editorOverrides(input) };
  delete settings.agentLaunchButtons;
  if (settings['worktabs.colorTheme'] !== 'vscode') {
    settings['window.autoDetectColorScheme'] = settings['worktabs.colorScheme'] === 'system';
  }
  return settings;
}

module.exports = { LOCATION, APPEARANCE_DEFAULTS, editorFields, editorOverrides, effectiveEditorSettings };
