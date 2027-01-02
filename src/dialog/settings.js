// Agents, Appearance, VS Code and Locations share a draft until Save. Extensions has its own actions.
const settingsEl = document.getElementById('settings');
const settingsSaveEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-save'));
const settingsCancelEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-cancel'));
const settingsErrorEl = document.getElementById('settings-error');
const editorFieldsEl = document.getElementById('editor-fields');
const appearanceFieldsEl = document.getElementById('appearance-fields');
const settingsSections = ['general', 'accounts', 'appearance', 'editor', 'repos', 'extensions', 'mcp', 'network', 'credits'];
const settingsFileEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-file'));
let settingsSection = 'general';
const settingsDefaultAgentEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-default-agent'));
const settingsCodexApprovalEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-codex-approval'));
const settingsAntigravityPresetEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-antigravity-preset'));
const settingsHistoryEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-antigravity-history'));
const settingsUsageFromLogsEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-usage-from-logs'));
const settingsStalledDaysEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-stalled-days'));
const settingsOutboundRecordingEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-outbound-recording'));
const settingsPermissionEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-permission-mode'));
const settingsIdleMinutesEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-idle-minutes'));
const settingsLocaleEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-locale'));
// Each language by its own name, as language pickers show them.
const LANGUAGE_NAMES = { en: 'English', ja: '日本語' };
// What the permission mode and the language selects showed when Settings opened. Save sends each
// only when it was changed, so that a value written in the file that they do not offer (such as
// an empty permission mode, or "de" for VS Code's language) stays as it is.
let shownPermissionMode = '';
let shownLocale = '';
// The same for the idle minutes: a number written by hand outside the field's range does not stop
// Save while it is left alone.
let shownIdleMinutes = '';

let settingsDialog = null;
let editorInputs = [];

// One checkbox of "Agents to use" per agent (agent-names.js).
function agentRow(id) {
  const box = dialogCheckbox();
  const input = box.querySelector('input');
  input.name = 'settings-agents';
  input.value = id;
  const row = el('label', 'agent-row');
  row.append(box, el('span', '', AGENT_NAMES[id].label));
  return row;
}

// The rows that stand side by side are spaced by the space between them.
document.getElementById('settings-agent-list').append(...Object.keys(AGENT_NAMES).flatMap((id) => [' ', agentRow(id)]));

function agentInputs() {
  return /** @type {NodeListOf<HTMLInputElement>} */ (settingsEl.querySelectorAll('input[name="settings-agents"]'));
}

function option(value, label) {
  const node = el('option', '', label);
  node.value = value;
  return node;
}

function fillAgentSelect(select, agents, selected) {
  select.replaceChildren(...agents.map((agent) => option(agent, AGENT_NAMES[agent].label)));
  select.value = agents.includes(selected) ? selected : agents[0];
}

function updateSettingsChoices(required) {
  const inputs = agentInputs();
  const agents = readAgentChoices(inputs, required || inputs[0]);
  fillAgentSelect(settingsDefaultAgentEl, agents, settingsDefaultAgentEl.value);
  showBranchHint();
  showApprovalChoices(agents);
}

// Branch name suggestions ask the default agent, and the hint says so only for an agent that makes
// them. A hidden hint would still be read out as the select's description.
function showBranchHint() {
  const hint = document.getElementById('settings-default-agent-hint');
  hint.hidden = Boolean(settingsDialog?.noBranchNames?.includes(settingsDefaultAgentEl.value));
  if (hint.hidden) settingsDefaultAgentEl.removeAttribute('aria-describedby');
  else settingsDefaultAgentEl.setAttribute('aria-describedby', hint.id);
}

function showApprovalChoices(agents) {
  const claude = agents.includes('claude');
  const codex = agents.includes('codex');
  for (const id of ['settings-permission-label', 'settings-permission-mode', 'settings-permission-hint']) document.getElementById(id).hidden = !claude;
  for (const id of ['settings-codex-label', 'settings-codex-approval', 'settings-codex-hint']) document.getElementById(id).hidden = !codex;
  for (const id of ['settings-antigravity-label', 'settings-antigravity-preset', 'settings-antigravity-hint']) document.getElementById(id).hidden = !agents.includes('antigravity');
  document.getElementById('settings-approval-hint').hidden = !claude && !codex;
}

// Selects `value` in a select of fixed choices, adding it as a choice of its own when the select
// does not offer it (shownChoice). Resolves what is shown.
function selectShown(select, value, aliases = {}) {
  for (const extra of select.querySelectorAll('option.extra')) extra.remove();
  const offered = [...select.options].map((each) => each.value);
  const shown = shownChoice(value, offered, aliases);
  if (shown.extra) {
    const extra = option(shown.value, shown.value);
    extra.className = 'extra';
    select.append(extra);
  }
  select.value = shown.value;
  return shown.value;
}

function selectField({ key, label, choices, help }, value) {
  const row = el('label', 'editor-field');
  const title = el('span', '', label);
  title.append(el('small', '', help || key));
  const select = el('select', 'field');
  for (const [choice, text] of choices) select.append(option(String(choice), text));
  row.append(title, select);
  const set = (next) => { select.value = String(next); };
  set(value);
  if (key === 'worktabs.colorTheme') select.addEventListener('change', showAppearanceField);
  // Keep the original type of the setting, including false.
  return { row, focus: select, set, read: () => choices[select.selectedIndex][0] };
}

// A theme is a card with a small picture of its window: title bar, activity
// bar, side bar, editor and status bar, in the theme's own colors.
function themeCards({ key, label, choices }, value) {
  const row = el('fieldset', 'theme-cards');
  row.append(el('legend', '', label));
  const radios = choices.map(([name, text, [bars, side, editor, accent, fg]]) => {
    const card = el('label', 'theme-card');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = key;
    radio.value = name;
    const preview = el('span', 'theme-preview');
    preview.setAttribute('aria-hidden', 'true');
    // The page's policy blocks style attributes, but not the CSSOM.
    for (const [prop, color] of Object.entries({ bars, side, editor, accent, fg })) preview.style.setProperty(`--${prop}`, color);
    for (const part of ['title', 'activity', 'side', 'editor', 'status']) {
      const node = el('span', `theme-${part}`);
      if (part === 'editor') for (let i = 0; i < 3; i++) node.append(el('i'));
      preview.append(node);
    }
    card.append(radio, preview, el('span', '', text));
    row.append(card);
    return radio;
  });
  const set = (next) => { for (const radio of radios) radio.checked = radio.value === next; };
  set(value);
  const checked = () => radios.find(radio => radio.checked);
  return { row, focus: radios[0], set, read: () => checked()?.value ?? choices[0][0] };
}

function fillEditorFields(dialog) {
  editorFieldsEl.replaceChildren();
  appearanceFieldsEl.replaceChildren();
  editorInputs = dialog.editorFields.map((field) => {
    const section = field.section || 'editor';
    const input = (field.cards ? themeCards : selectField)(field, dialog.editorSettings[field.key] ?? field.initial);
    (section === 'appearance' ? appearanceFieldsEl : editorFieldsEl).append(input.row);
    return { ...input, key: field.key, section, initial: field.initial };
  });
  showAppearanceField();
}

// The hidden field remains part of the draft, including across a reset.
// Following VS Code leaves the Worktabs themes unused, so their cards are off.
function showAppearanceField() {
  const follow = editorInputs.find(input => input.key === 'worktabs.colorTheme').read() === 'vscode';
  for (const { key, row } of editorInputs) {
    if (key === 'worktabs.colorScheme') row.hidden = follow;
    if (key === 'window.autoDetectColorScheme') row.hidden = !follow;
    if (row instanceof HTMLFieldSetElement) row.disabled = follow;
  }
}

// On the Local MCP page the button opens that page's own file.
settingsFileEl.addEventListener('click', async () => {
  const dialog = settingsDialog;
  const result = settingsSection === 'mcp' ? await window.host.mcp.openFile() : await window.host.settings.openFile();
  if (dialog === settingsDialog && result?.error) {
    settingsErrorEl.textContent = result.error;
    settingsErrorEl.hidden = false;
  }
});

for (const section of ['appearance', 'editor']) {
  document.getElementById(`${section}-reset`).addEventListener('click', () => {
    for (const input of editorInputs) if (input.section === section) input.set(input.initial);
    showAppearanceField();
  });
}

function showCredits() {
  const list = document.getElementById('project-list');
  list.replaceChildren();
  for (const [id, project] of Object.entries(toolCredits)) {
    const row = el('div', 'project-credit');
    const info = el('div');
    const version = id === 'server' ? settingsDialog.codeServerVersion : settingsDialog.visualizerVersions[id];
    info.append(el('strong', '', project.name), el('div', '', [project.repo, version, project.license].filter(Boolean).join(' · ')));
    row.append(info);
    const link = (label, action) => {
      const button = dialogButton(label, () => window.host.openTool(id, action));
      button.setAttribute('aria-label', t('{action} ({project})', { action: label, project: project.name }));
      row.append(button);
    };
    link(t('☆ Star on GitHub ↗'), 'repo');
    if (project.sponsor) link(t('♡ Sponsor ↗'), 'sponsor');
    list.append(row);
  }
}

function showSettingsForm(dialog) {
  settingsDialog = dialog;
  showAccountProfiles(dialog);
  settingsErrorEl.hidden = true;
  followSettingsUpdates(dialog);
  resetRepoSources(dialog.platform);
  fillEditorFields(dialog);
  const inputs = agentInputs();
  const enabled = new Set(dialog.agents);
  for (const input of inputs) input.checked = enabled.has(input.value);
  const agents = readAgentChoices(inputs, inputs[0]);
  fillAgentSelect(settingsDefaultAgentEl, agents, dialog.defaultAgent);
  showBranchHint();
  settingsCodexApprovalEl.value = !enabled.has('codex') && dialog.unsetApprovals?.includes('codexApprovalMode') ? '' : dialog.codexApprovalMode;
  // An empty mode starts conversations in Manual, as does the extension's 'default'.
  shownPermissionMode = selectShown(settingsPermissionEl, dialog.permissionMode, { '': 'manual', default: 'manual' });
  if (!enabled.has('claude') && dialog.unsetApprovals?.includes('permissionMode')) settingsPermissionEl.value = shownPermissionMode = '';
  const preset = dialog.antigravityPermissionPreset;
  settingsAntigravityPresetEl.disabled = preset == null;
  for (const item of settingsAntigravityPresetEl.options) {
    if (item.value === '' || item.value === 'turbo') item.hidden = item.value !== preset;
  }
  const offerAutoOnEnable = preset === '' && !enabled.has('antigravity');
  settingsAntigravityPresetEl.value = offerAutoOnEnable ? 'auto' : preset ?? 'unavailable';
  showApprovalChoices(agents);
  settingsStalledDaysEl.value = String(dialog.stalledDays);
  settingsUsageFromLogsEl.checked = dialog.usageFromLogs === true;
  settingsHistoryEl.checked = dialog.antigravityHistory === true;
  settingsHistoryEl.disabled = !settingsUsageFromLogsEl.checked;
  settingsUsageFromLogsEl.onchange = () => { settingsHistoryEl.disabled = !settingsUsageFromLogsEl.checked; };
  settingsOutboundRecordingEl.checked = dialog.outboundRecording === true;
  settingsIdleMinutesEl.value = shownIdleMinutes = String(dialog.idleSuspendMinutes);
  document.getElementById('settings-locale-system').textContent = t('Follow the system ({language})', { language: LANGUAGE_NAMES[dialog.systemLanguage] || LANGUAGE_NAMES.en });
  shownLocale = selectShown(settingsLocaleEl, dialog.locale);
  showExtraSettings(dialog);
  settingsEl.hidden = false;
  showSettingsSection(dialog.section || 'general');
  if (dialog.focus === 'usageFromLogs' && settingsSection === 'general') settingsUsageFromLogsEl.focus();
  if (dialog.focus === 'stalledDays' && settingsSection === 'general') settingsStalledDaysEl.focus({ preventScroll: false });
}

function hideSettingsForm() {
  settingsDialog = null;
  settingsEl.hidden = true;
  hideExtensionManager();
  resetLocalMcp();
  resetRepoSources();
}

function showSettingsSection(section) {
  if (section === 'accounts' && document.getElementById('settings-accounts-tab').hidden) section = 'general';
  const accounts = section === 'accounts';
  const extensions = section === 'extensions';
  settingsSection = section;
  for (const name of settingsSections) {
    const panel = document.getElementById(`settings-${name}`);
    panel.hidden = section !== name;
    if (!panel.hidden) panel.scrollTop = 0;
    document.getElementById(`settings-${name}-tab`).setAttribute('aria-selected', String(section === name));
  }
  const immediate = accounts || section === 'mcp';
  settingsSaveEl.hidden = extensions || section === 'credits' || immediate;
  settingsFileEl.hidden = accounts;
  document.getElementById('account-footnote').hidden = !accounts;
  settingsFileEl.textContent = section === 'mcp' ? t('Open local-mcp.json') : t('Open settings file');
  settingsCancelEl.textContent = immediate ? t('Close') : t('Cancel');
  if (extensions) showExtensionManager();
  else {
    hideExtensionManager();
    if (accounts) document.getElementById('settings-accounts-tab').focus({ preventScroll: true });
    else if (section === 'credits') showCredits();
    else if (section === 'mcp') showLocalMcp();
    else if (section === 'repos') showRepoSources();
    else if (section === 'network') settingsOutboundRecordingEl.focus({ preventScroll: true });
    else if (section === 'appearance' || section === 'editor') {
      editorInputs.find(input => input.section === section).focus.focus({ preventScroll: true });
    }
    else settingsDefaultAgentEl.focus({ preventScroll: true });
  }
}

for (const section of settingsSections) {
  document.getElementById(`settings-${section}-tab`).addEventListener('click', () => showSettingsSection(section));
}

// Saving writes the settings and applies them to the open tabs, which can take a moment: the
// button says so until the dialog closes or shows the error. Ctrl+Enter meanwhile saves nothing more.
async function saveSettings() {
  if (!settingsDialog || settingsSaveEl.hidden) return;
  const dialog = settingsDialog;
  for (const select of [settingsCodexApprovalEl, settingsPermissionEl]) {
    if (!select.hidden && !select.value) {
      showSettingsSection('general');
      select.focus();
      settingsErrorEl.textContent = t('Choose how to handle approvals for each new agent.');
      settingsErrorEl.hidden = false;
      return;
    }
  }
  // A period that is not a whole number of days in range is not saved as something else.
  if (!settingsStalledDaysEl.checkValidity()) {
    showSettingsSection('general');
    settingsStalledDaysEl.focus();
    settingsErrorEl.textContent = t('Enter a whole number of days from 1 to 365.');
    settingsErrorEl.hidden = false;
    return;
  }
  // Nor are minutes for idle suspension.
  const idleChanged = settingsIdleMinutesEl.value !== shownIdleMinutes;
  if (idleChanged && !settingsIdleMinutesEl.checkValidity()) {
    showSettingsSection('general');
    settingsIdleMinutesEl.focus();
    settingsErrorEl.textContent = t('Enter a whole number of minutes from 0 to {max}.', { max: settingsIdleMinutesEl.max });
    settingsErrorEl.hidden = false;
    return;
  }
  // A host typed under "GitHub Enterprise Server hosts" but not added yet is saved too; one that
  // is not a host name stops Save on the Locations page.
  if (!takeTypedGithubHost()) {
    showSettingsSection('repos');
    /** @type {HTMLInputElement | null} */ (document.querySelector('#settings-repos .src-host-field'))?.focus();
    return;
  }
  await runPending(settingsSaveEl, t('Saving…'), async () => {
    settingsErrorEl.hidden = true;
    const inputs = agentInputs();
    const agents = readAgentChoices(inputs, inputs[0]);
    const preset = settingsAntigravityPresetEl.value;
    const changePreset = agents.includes('antigravity') && !settingsAntigravityPresetEl.disabled &&
      ['auto', 'request-review'].includes(preset) && preset !== dialog.antigravityPermissionPreset;
    const result = await window.host.settings.save({
      agents,
      defaultAgent: settingsDefaultAgentEl.value,
      ...(!settingsCodexApprovalEl.hidden ? { codexApprovalMode: settingsCodexApprovalEl.value } : {}),
      ...(changePreset ? { antigravityPermissionPreset: preset, previousAntigravityPermissionPreset: dialog.antigravityPermissionPreset } : {}),
      stalledDays: Number(settingsStalledDaysEl.value),
      usageFromLogs: settingsUsageFromLogsEl.checked,
      antigravityHistory: settingsHistoryEl.checked,
      outboundRecording: settingsOutboundRecordingEl.checked,
      ...(idleChanged ? { idleSuspendMinutes: Number(settingsIdleMinutesEl.value) } : {}),
      ...(!settingsPermissionEl.hidden && settingsPermissionEl.value !== shownPermissionMode ? { permissionMode: settingsPermissionEl.value } : {}),
      ...(settingsLocaleEl.value !== shownLocale ? { locale: settingsLocaleEl.value } : {}),
      editorSettings: Object.fromEntries(editorInputs.map(({ key, read }) => [key, read()])),
      sources: repoSourceChoices(),
      locations: repoLocationChanges(),
    }).catch((error) => ({ error: error.message }));
    if (settingsDialog !== dialog) return;
    if (result?.error) {
      settingsErrorEl.textContent = result.error;
      settingsErrorEl.hidden = false;
      return;
    }
    window.host.answer(dialog.id, 0, false);
  });
}

function settingsFormKey(event) {
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault();
    if (settingsSection === 'accounts') {
      const cancel = /** @type {HTMLButtonElement} */ (document.querySelector('#account-list .account-cancel'));
      if (cancel) return cancel.click();
    }
    window.host.answer(settingsDialog.id, 1, false);
  } else if (event.key === 'Enter' && event.ctrlKey && !settingsSaveEl.hidden) {
    event.preventDefault();
    saveSettings();
  }
}

settingsEl.addEventListener('change', (event) => {
  const target = /** @type {HTMLInputElement | null} */ (event.target);
  if (target && target.name === 'settings-agents') updateSettingsChoices(target);
  else if (target === /** @type {EventTarget} */ (settingsDefaultAgentEl)) showBranchHint();
});
settingsSaveEl.addEventListener('click', saveSettings);
settingsCancelEl.addEventListener('click', () => {
  if (settingsDialog) window.host.answer(settingsDialog.id, 1, false);
});
