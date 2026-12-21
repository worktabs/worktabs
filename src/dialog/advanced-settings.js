// The Advanced page of Settings (#484): the Harness record and its viewer, the paste workaround,
// the pinned gallery, and the folders of code-server and the extensions. Part of the draft that
// Save sends; the main process checks the folders (advanced-settings.js in src/window). Save
// sends only what was changed here, so that a value written by hand stays while left alone.
const ADVANCED_SWITCH_FIELDS = {
  harnessRecord: 'settings-harness-record',
  visualizer: 'settings-visualizer',
  pasteFallback: 'settings-paste-fallback',
  restrictExtensionGallery: 'settings-restrict-gallery',
};
const ADVANCED_FOLDER_FIELDS = {
  codeServerDir: 'settings-code-server-dir',
  wslCodeServerDir: 'settings-wsl-code-server-dir',
  extensionsDir: 'settings-extensions-dir',
};
const advancedEl = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
/** What the page showed when Settings opened, trimmed. */
/** @type {Record<string, boolean | string>} */
let shownAdvanced = {};

/** @returns {Record<string, boolean | string>} */
function advancedValues() {
  return {
    ...Object.fromEntries(Object.entries(ADVANCED_SWITCH_FIELDS).map(([key, id]) => [key, advancedEl(id).checked])),
    ...Object.fromEntries(Object.entries(ADVANCED_FOLDER_FIELDS).map(([key, id]) => [key, advancedEl(id).value.trim()])),
  };
}

/** @param {Record<string, unknown>} dialog */
function showAdvancedSettings(dialog) {
  for (const [key, id] of Object.entries(ADVANCED_SWITCH_FIELDS)) advancedEl(id).checked = dialog[key] === true;
  for (const [key, id] of Object.entries(ADVANCED_FOLDER_FIELDS)) advancedEl(id).value = typeof dialog[key] === 'string' ? dialog[key] : '';
  // WSL tabs run only on Windows.
  document.getElementById('settings-wsl-code-server').hidden = dialog.platform !== 'win32';
  shownAdvanced = advancedValues();
}

/** The settings changed on the page since it opened. */
function advancedChanges() {
  return Object.fromEntries(Object.entries(advancedValues()).filter(([key, value]) => value !== shownAdvanced[key]));
}

// "Browse…" puts the folder picked in the field; Save checks it like one typed there.
for (const [kind, button] of [['codeServerDir', 'settings-code-server-browse'], ['extensionsDir', 'settings-extensions-browse']]) {
  document.getElementById(button).addEventListener('click', async () => {
    const dialog = settingsDialog;
    /** @type {{ path?: string, canceled?: boolean, error?: string }} */
    const result = await window.host.settings.browseFolder(/** @type {'codeServerDir' | 'extensionsDir'} */ (kind)).catch((error) => ({ error: error.message }));
    if (dialog !== settingsDialog) return;
    if (result?.error) {
      const error = document.getElementById('settings-error');
      error.textContent = result.error;
      error.hidden = false;
      return;
    }
    if (typeof result?.path !== 'string') return;
    const field = advancedEl(ADVANCED_FOLDER_FIELDS[kind]);
    field.value = result.path;
    field.focus();
  });
}
