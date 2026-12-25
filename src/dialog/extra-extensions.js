// On the Extensions and updates page (#484): "Check for updates at start" (updateCheck) and the
// extra extensions to install from Open VSX (extensions). Like the rest of the page, which has
// no Save button, both are saved at once. Adding one installs it as a start would; removing one
// only takes it out of the list. Worktabs adds the agents' extensions and the language pack
// itself, so they are not in this list.
const updateCheckEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-update-check'));
const extraListEl = document.getElementById('extra-extensions');
const extraFieldEl = /** @type {HTMLInputElement} */ (document.getElementById('extra-extension-id'));
const extraAddEl = /** @type {HTMLButtonElement} */ (document.getElementById('extra-extension-add'));
const extraErrorEl = document.getElementById('extra-extension-error');
/** The entries as last saved. */
/** @type {string[]} */
let extraEntries = [];
/** The Remove buttons of the list, disabled with the page's other actions. */
/** @type {HTMLButtonElement[]} */
let extraButtons = [];
// Whether one of the page's actions runs (extensionBusyListeners).
let extraBusy = false;

/** @param {{ updateCheck?: boolean, extensions?: string[] }} dialog */
function showExtraSettings(dialog) {
  updateCheckEl.checked = dialog.updateCheck !== false;
  updateCheckEl.disabled = false;
  extraEntries = Array.isArray(dialog.extensions) ? dialog.extensions : [];
  extraFieldEl.value = '';
  showExtraError('');
  renderExtraExtensions();
}

/** @param {string} message */
function showExtraError(message) {
  extraErrorEl.textContent = message;
  extraErrorEl.hidden = !message;
}

// A button pending its own result keeps its state (runPending); the others wait.
function extraControls(busy = extraBusy) {
  extraBusy = busy;
  for (const button of [extraAddEl, ...extraButtons]) button.disabled = busy && button.getAttribute('aria-busy') !== 'true';
}

function renderExtraExtensions() {
  extraButtons = [];
  const rows = extraEntries.map((entry) => {
    const row = extensionNode('div', '', 'src-row');
    const remove = /** @type {HTMLButtonElement} */ (extensionNode('button', t('Remove from list'), 'button'));
    remove.type = 'button';
    remove.setAttribute('aria-label', `${t('Remove from list')}: ${entry}`);
    remove.addEventListener('click', () => extensionAction(() => removeExtra(entry)));
    extraButtons.push(remove);
    row.append(extensionNode('span', entry, 'name'), remove);
    return row;
  });
  extraListEl.replaceChildren(...(rows.length ? rows : [extensionNode('div', t('No extensions added.'), 'src-empty')]));
  extraControls();
}

/** @param {string} entry */
async function removeExtra(entry) {
  const dialog = settingsDialog;
  const result = await window.host.extensions.removeExtra(entry);
  if (dialog !== settingsDialog) return;
  if (result?.error) throw new Error(result.error);
  extraEntries = result.extensions;
  showExtraError('');
  renderExtraExtensions();
  // A row it had while missing goes from the table.
  await refreshExtensions();
}

// Checks the ID here first, so that a typo is told under the field without a round trip. The
// install can take a while: the button says so until the table shows the extension, or why it
// is missing.
function addExtra() {
  const entry = extensionIdEntry(extraFieldEl.value, extraEntries);
  if ('error' in entry) {
    showExtraError(entry.error === 'empty' ? '' : entry.error === 'duplicate'
      ? t('{id} is already in the list.', { id: extraFieldEl.value.trim() })
      : t('Enter an extension ID such as publisher.name.'));
    extraFieldEl.focus();
    return;
  }
  showExtraError('');
  const dialog = settingsDialog;
  return runPending(extraAddEl, t('Installing…'), () => extensionAction(async () => {
    const result = await window.host.extensions.addExtra(entry.id);
    if (dialog !== settingsDialog) return;
    // Not saved: the reason goes under the field, which keeps the text to fix.
    if (!Array.isArray(result?.extensions)) {
      showExtraError(result?.error || '');
      return;
    }
    extraEntries = result.extensions;
    extraFieldEl.value = '';
    renderExtraExtensions();
    await refreshExtensions();
    // Saved, but the install stopped on something else.
    if (result.error) throw new Error(result.error);
  }));
}

extraAddEl.addEventListener('click', () => addExtra());
extraFieldEl.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  if (!extraAddEl.disabled) addExtra();
});
extraFieldEl.addEventListener('input', () => showExtraError(''));
extensionBusyListeners.push(extraControls);

// Saved at once. A change that is not saved puts the box back and says why.
updateCheckEl.addEventListener('change', async () => {
  const dialog = settingsDialog;
  const wanted = updateCheckEl.checked;
  updateCheckEl.disabled = true;
  /** @type {{ updateCheck?: boolean, error?: string }} */
  const result = await window.host.settings.setUpdateCheck(wanted).catch((error) => ({ error: error.message }));
  if (dialog !== settingsDialog) return;
  updateCheckEl.disabled = false;
  if (result?.error || typeof result?.updateCheck !== 'boolean') {
    updateCheckEl.checked = !wanted;
    showExtensionError(new Error(result?.error || t('Invalid setting.')));
    return;
  }
  updateCheckEl.checked = result.updateCheck;
});
