// Agents, Appearance, VS Code and Repositories share a draft until Save. Extensions has its own actions.
const settingsEl = document.getElementById('settings');
const settingsSaveEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-save'));
const settingsCancelEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-cancel'));
const settingsErrorEl = document.getElementById('settings-error');
const editorFieldsEl = document.getElementById('editor-fields');
const appearanceFieldsEl = document.getElementById('appearance-fields');
const settingsSections = ['general', 'appearance', 'editor', 'repos', 'extensions', 'mcp', 'network', 'credits'];
const settingsFileEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-file'));
let settingsSection = 'general';
const settingsDefaultAgentEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-default-agent'));
const settingsBranchAgentEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-branch-agent'));
const settingsCodexApprovalEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-codex-approval'));
const settingsStalledDaysEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-stalled-days'));
const settingsOutboundRecordingEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-outbound-recording'));
const AGENT_LABELS = { claude: 'Claude Code', codex: 'Codex' };

let settingsDialog = null;
let editorInputs = [];

function agentInputs() {
  return /** @type {NodeListOf<HTMLInputElement>} */ (settingsEl.querySelectorAll('input[name="settings-agents"]'));
}

function option(value, label) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  return node;
}

function fillAgentSelect(select, agents, selected) {
  select.replaceChildren(...agents.map((agent) => option(agent, AGENT_LABELS[agent])));
  select.value = agents.includes(selected) ? selected : agents[0];
}

function fillBranchSelect(agents, selected) {
  settingsBranchAgentEl.replaceChildren(option('default', t('Same as the default agent')), ...agents.map((agent) => option(agent, AGENT_LABELS[agent])));
  settingsBranchAgentEl.value = selected === 'default' || agents.includes(selected) ? selected : 'default';
}

function updateSettingsChoices(required) {
  const inputs = agentInputs();
  const agents = readAgentChoices(inputs, required || inputs[0]);
  fillAgentSelect(settingsDefaultAgentEl, agents, settingsDefaultAgentEl.value);
  fillBranchSelect(agents, settingsBranchAgentEl.value);
}

function selectField({ key, label, choices, help }, value) {
  const row = document.createElement('label');
  row.className = 'editor-field';
  const title = document.createElement('span');
  title.textContent = label;
  const name = document.createElement('small');
  name.textContent = help || key;
  title.append(name);
  const select = document.createElement('select');
  select.className = 'field';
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
  const row = document.createElement('fieldset');
  row.className = 'theme-cards';
  const legend = document.createElement('legend');
  legend.textContent = label;
  row.append(legend);
  const radios = choices.map(([name, text, [bars, side, editor, accent, fg]]) => {
    const card = document.createElement('label');
    card.className = 'theme-card';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = key;
    radio.value = name;
    const preview = document.createElement('span');
    preview.className = 'theme-preview';
    preview.setAttribute('aria-hidden', 'true');
    // The page's policy blocks style attributes, but not the CSSOM.
    for (const [prop, color] of Object.entries({ bars, side, editor, accent, fg })) preview.style.setProperty(`--${prop}`, color);
    for (const part of ['title', 'activity', 'side', 'editor', 'status']) {
      const node = document.createElement('span');
      node.className = `theme-${part}`;
      if (part === 'editor') for (let i = 0; i < 3; i++) node.append(document.createElement('i'));
      preview.append(node);
    }
    const caption = document.createElement('span');
    caption.textContent = text;
    card.append(radio, preview, caption);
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
    const row = document.createElement('div');
    row.className = 'project-credit';
    const info = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = project.name;
    const version = id === 'server' ? settingsDialog.codeServerVersion : settingsDialog.visualizerVersions[id];
    const detail = document.createElement('div');
    detail.textContent = [project.repo, version, project.license].filter(Boolean).join(' · ');
    info.append(name, detail);
    row.append(info);
    const link = (label, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button';
      button.textContent = label;
      button.setAttribute('aria-label', t('{action} ({project})', { action: label, project: project.name }));
      button.addEventListener('click', () => window.host.openTool(id, action));
      row.append(button);
    };
    link(t('☆ Star on GitHub ↗'), 'repo');
    if (project.sponsor) link(t('♡ Sponsor ↗'), 'sponsor');
    list.append(row);
  }
}

function showSettingsForm(dialog) {
  settingsDialog = dialog;
  document.getElementById('settings-version').textContent = dialog.appVersion ? `v${dialog.appVersion}` : '';
  settingsErrorEl.hidden = true;
  followSettingsUpdates(dialog);
  resetRepoSources(dialog.platform);
  fillEditorFields(dialog);
  const inputs = agentInputs();
  const enabled = new Set(dialog.agents);
  for (const input of inputs) input.checked = enabled.has(input.value);
  const agents = readAgentChoices(inputs, inputs[0]);
  fillAgentSelect(settingsDefaultAgentEl, agents, dialog.defaultAgent);
  fillBranchSelect(agents, dialog.branchAgent);
  settingsCodexApprovalEl.value = dialog.codexApprovalMode || 'auto-review';
  settingsStalledDaysEl.value = String(dialog.stalledDays);
  settingsOutboundRecordingEl.checked = dialog.outboundRecording === true;
  settingsEl.hidden = false;
  showSettingsSection(dialog.section || 'general');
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
  const extensions = section === 'extensions';
  settingsSection = section;
  for (const name of settingsSections) {
    const panel = document.getElementById(`settings-${name}`);
    panel.hidden = section !== name;
    if (!panel.hidden) panel.scrollTop = 0;
    document.getElementById(`settings-${name}-tab`).setAttribute('aria-selected', String(section === name));
  }
  settingsSaveEl.hidden = extensions || section === 'credits' || section === 'mcp';
  settingsFileEl.textContent = section === 'mcp' ? t('Open local-mcp.json') : t('Open settings file');
  // Local MCP saves each change at once, so there is nothing to cancel there.
  settingsCancelEl.textContent = section === 'mcp' ? t('Close') : t('Cancel');
  if (extensions) showExtensionManager();
  else {
    hideExtensionManager();
    if (section === 'credits') showCredits();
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
  // A period that is not a whole number of days in range is not saved as something else.
  if (!settingsStalledDaysEl.checkValidity()) {
    showSettingsSection('general');
    settingsStalledDaysEl.focus();
    settingsErrorEl.textContent = t('Enter a whole number of days from 1 to 365.');
    settingsErrorEl.hidden = false;
    return;
  }
  await runPending(settingsSaveEl, t('Saving…'), async () => {
    settingsErrorEl.hidden = true;
    const inputs = agentInputs();
    const agents = readAgentChoices(inputs, inputs[0]);
    const result = await window.host.settings.save({
      agents,
      defaultAgent: settingsDefaultAgentEl.value,
      branchAgent: settingsBranchAgentEl.value,
      codexApprovalMode: settingsCodexApprovalEl.value,
      stalledDays: Number(settingsStalledDaysEl.value),
      outboundRecording: settingsOutboundRecordingEl.checked,
      editorSettings: Object.fromEntries(editorInputs.map(({ key, read }) => [key, read()])),
      sources: repoSourceChoices(),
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
  if (event.key === 'Escape') {
    event.preventDefault();
    window.host.answer(settingsDialog.id, 1, false);
  } else if (event.key === 'Enter' && event.ctrlKey && !settingsSaveEl.hidden) {
    event.preventDefault();
    saveSettings();
  }
}

settingsEl.addEventListener('change', (event) => {
  const target = /** @type {HTMLInputElement | null} */ (event.target);
  if (target && target.name === 'settings-agents') updateSettingsChoices(target);
});
settingsSaveEl.addEventListener('click', saveSettings);
settingsCancelEl.addEventListener('click', () => {
  if (settingsDialog) window.host.answer(settingsDialog.id, 1, false);
});
