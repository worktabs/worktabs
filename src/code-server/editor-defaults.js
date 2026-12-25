// Keep the choices and the values accepted from the dialog and config.json together.
// Build the labels after the app has picked its language.
const { t } = require('../i18n');

// The Worktabs themes, first the default, with the colors their cards show:
// activity and title bars, side bar, editor, accent and text. Their files are in helper-extension/themes.
const DARK_THEMES = [
  ['Jade', ['#2A2C31', '#25272C', '#212327', '#73DBBF', '#EFF0F3']],
  ['Sapphire', ['#2A2C31', '#25272C', '#212327', '#5CB2FF', '#EFF0F3']],
  ['Amethyst', ['#2A2C31', '#25272C', '#212327', '#B48CFF', '#EFF0F3']],
  ['Topaz', ['#2A2C31', '#25272C', '#212327', '#FFB547', '#EFF0F3']],
  ['Rose Quartz', ['#2A2C31', '#25272C', '#212327', '#FF7FA3', '#EFF0F3']],
  ['Midnight', ['#16161E', '#1A1B26', '#1F2130', '#7AA2F7', '#C0CAF5']],
];
const LIGHT_THEMES = [
  ['Linen', ['#EDE6D9', '#EEE9DF', '#FBF8EF', '#8E304D', '#302B29']],
  ['Mint', ['#F5F6F7', '#F2F3F5', '#FFFFFF', '#006C57', '#1C2326']],
  ['Sky', ['#F5F6F7', '#F2F3F5', '#FFFFFF', '#0B5CC4', '#1C2326']],
  ['Lilac', ['#F5F6F7', '#F2F3F5', '#FFFFFF', '#6A35C8', '#1C2326']],
  ['Honey', ['#F5F6F7', '#F2F3F5', '#FFFFFF', '#8C5300', '#1C2326']],
  ['Blossom', ['#F5F6F7', '#F2F3F5', '#FFFFFF', '#B0234F', '#1C2326']],
];
const themeChoices = themes => themes.map(([name, swatch]) => [name, name, swatch]);

function editorFields() {
  return [
    { key: 'window.menuBarVisibility', label: t('Menu bar'), initial: 'classic', choices: [
      ['classic', t('Top, except in full screen')], ['visible', t('Always on top')],
      ['compact', t('Side bar button')], ['toggle', t('Show on demand')], ['hidden', t('Hidden')],
    ] },
    { key: 'worktabs.colorTheme', section: 'appearance', label: t('Color theme'), initial: 'vscode', choices: [
      ['worktabs', t('Worktabs themes')], ['vscode', t('Follow VS Code')],
    ] },
    { key: 'worktabs.colorScheme', section: 'appearance', label: t('Light and dark'), initial: 'system', choices: [
      ['system', t('Follow system')], ['dark', t('Dark')], ['light', t('Light')],
    ] },
    { key: 'window.autoDetectColorScheme', section: 'appearance', label: t('Follow system colors'), initial: true,
      choices: [[true, t('On')], [false, t('Off')]] },
    { key: 'worktabs.darkTheme', section: 'appearance', cards: true, label: t('Dark theme'),
      initial: DARK_THEMES[0][0], choices: themeChoices(DARK_THEMES) },
    { key: 'worktabs.lightTheme', section: 'appearance', cards: true, label: t('Light theme'),
      initial: LIGHT_THEMES[0][0], choices: themeChoices(LIGHT_THEMES) },
    { key: 'agentLaunchButtons', label: t('Agent launch buttons'), initial: 'hidden',
      help: t('Use the chat pane on the right for agent conversations. This setting only affects the Claude Code and Codex buttons above the editor.'),
      choices: [['hidden', t('Hidden (recommended)')], ['show', t('Show')]] },
  ];
}

// Keep the toolbar location managed to clear 'hidden' from both Machine
// and User settings on upgrade. The new choice belongs only to Worktabs.
// 'hidden' is from v0.19-v0.22, and Settings no longer offers 'titleBar'.
// Removing this needs a decision on Title bar, and must clear the key from
// Machine and User settings, or the last value stays in Machine. See #485.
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
    let value = input?.[key];
    // The families before v0.26 have no themes of their own now. Keep the
    // Worktabs themes on, with the first of each kind. Remove after 2027-01-20 (about v0.30):
    // selections from v0.22-v0.25, mapped at each load and never written back. See #485.
    if (key === 'worktabs.colorTheme' && ['Carbon', 'Fjord', 'Paper'].includes(value)) value = 'worktabs';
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

module.exports = { DARK_THEMES, LIGHT_THEMES, LOCATION, APPEARANCE_DEFAULTS, editorFields, editorOverrides, effectiveEditorSettings };
