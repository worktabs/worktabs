// Agents and VS Code share a draft until Save. Extensions has its own actions.
const settingsEl = document.getElementById('settings');
const settingsSaveEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-save'));
const settingsCancelEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-cancel'));
const settingsCheckEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-check'));
const settingsStatusEl = document.getElementById('settings-update-status');
const settingsErrorEl = document.getElementById('settings-error');
const editorFieldsEl = document.getElementById('editor-fields');
const settingsSections = ['general', 'editor', 'extensions', 'credits'];
const settingsDefaultAgentEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-default-agent'));
const settingsBranchAgentEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-branch-agent'));
const settingsCodexApprovalEl = /** @type {HTMLSelectElement} */ (document.getElementById('settings-codex-approval'));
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

function fillEditorFields(dialog) {
  editorFieldsEl.replaceChildren();
  editorInputs = dialog.editorFields.map(({ key, label, initial, choices, help }) => {
    const row = document.createElement('label');
    row.className = 'editor-field';
    const title = document.createElement('span');
    title.textContent = label;
    const name = document.createElement('small');
    name.textContent = help || key;
    title.append(name);
    const select = document.createElement('select');
    select.className = 'field';
    for (const [value, text] of choices) select.append(option(String(value), text));
    select.value = String(dialog.editorSettings[key] ?? initial);
    row.append(title, select);
    editorFieldsEl.append(row);
    // Keep the original type of the setting, including false.
    if (key === 'worktabs.colorTheme') select.addEventListener('change', showAppearanceField);
    return { key, row, select, initial, read: () => choices[select.selectedIndex][0] };
  });
  showAppearanceField();
}

// The hidden field remains part of the draft, including across a reset.
function showAppearanceField() {
  const follow = editorInputs.find(input => input.key === 'worktabs.colorTheme').read() === 'vscode';
  for (const { key, row } of editorInputs) {
    if (key === 'worktabs.colorScheme') row.hidden = follow;
    if (key === 'window.autoDetectColorScheme') row.hidden = !follow;
  }
}

document.getElementById('settings-file').addEventListener('click', async () => {
  const dialog = settingsDialog;
  const result = await window.host.settings.openFile();
  if (dialog === settingsDialog && result?.error) {
    settingsErrorEl.textContent = result.error;
    settingsErrorEl.hidden = false;
  }
});

document.getElementById('editor-reset').addEventListener('click', () => {
  for (const { select, initial } of editorInputs) select.value = String(initial);
  showAppearanceField();
});

settingsCheckEl.addEventListener('click', async () => {
  const dialog = settingsDialog;
  if (!dialog?.canCheckApp || settingsCheckEl.disabled) return;
  settingsCheckEl.disabled = true;
  settingsStatusEl.hidden = false;
  settingsStatusEl.classList.remove('error');
  settingsStatusEl.textContent = t('Checking…');
  const result = await window.host.settings.checkApp().catch((error) => ({ error: error.message, message: '' }));
  if (settingsDialog !== dialog) return;
  settingsCheckEl.disabled = false;
  settingsStatusEl.classList.toggle('error', Boolean(result?.error));
  settingsStatusEl.textContent = result?.error || result?.message || '';
  settingsStatusEl.hidden = !settingsStatusEl.textContent;
});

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
  settingsCheckEl.hidden = !dialog.canCheckApp;
  settingsCheckEl.disabled = false;
  settingsStatusEl.hidden = true;
  settingsErrorEl.hidden = true;
  fillEditorFields(dialog);
  const inputs = agentInputs();
  const enabled = new Set(dialog.agents);
  for (const input of inputs) input.checked = enabled.has(input.value);
  const agents = readAgentChoices(inputs, inputs[0]);
  fillAgentSelect(settingsDefaultAgentEl, agents, dialog.defaultAgent);
  fillBranchSelect(agents, dialog.branchAgent);
  settingsCodexApprovalEl.value = dialog.codexApprovalMode || 'auto-review';
  settingsEl.hidden = false;
  showSettingsSection(dialog.section || 'general');
}

function hideSettingsForm() {
  settingsDialog = null;
  settingsEl.hidden = true;
  hideExtensionManager();
}

function showSettingsSection(section) {
  const extensions = section === 'extensions';
  for (const name of settingsSections) {
    const panel = document.getElementById(`settings-${name}`);
    panel.hidden = section !== name;
    if (!panel.hidden) panel.scrollTop = 0;
    document.getElementById(`settings-${name}-tab`).setAttribute('aria-selected', String(section === name));
  }
  settingsSaveEl.hidden = extensions || section === 'credits';
  if (extensions) showExtensionManager();
  else {
    hideExtensionManager();
    if (section === 'credits') showCredits();
    else if (section === 'editor') editorInputs[0].select.focus({ preventScroll: true });
    else settingsDefaultAgentEl.focus({ preventScroll: true });
  }
}

for (const section of settingsSections) {
  document.getElementById(`settings-${section}-tab`).addEventListener('click', () => showSettingsSection(section));
}

async function saveSettings() {
  if (!settingsDialog || settingsSaveEl.disabled) return;
  const dialog = settingsDialog;
  settingsErrorEl.hidden = true;
  settingsSaveEl.disabled = true;
  const inputs = agentInputs();
  const agents = readAgentChoices(inputs, inputs[0]);
  const result = await window.host.settings.save({
    agents,
    defaultAgent: settingsDefaultAgentEl.value,
    branchAgent: settingsBranchAgentEl.value,
    codexApprovalMode: settingsCodexApprovalEl.value,
    editorSettings: Object.fromEntries(editorInputs.map(({ key, read }) => [key, read()])),
  }).catch((error) => ({ error: error.message }));
  settingsSaveEl.disabled = false;
  if (settingsDialog !== dialog) return;
  if (result?.error) {
    settingsErrorEl.textContent = result.error;
    settingsErrorEl.hidden = false;
    return;
  }
  window.host.answer(dialog.id, 0, false);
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
