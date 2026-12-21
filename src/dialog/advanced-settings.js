// The Advanced page of Settings (#484): the Harness record and its viewer. Part of the draft that
// Save sends; the main process checks it (advanced-settings.js in src/window). Save sends only what
// was changed here, so that a value written by hand stays while left alone.
const ADVANCED_SWITCH_FIELDS = {
  harnessRecord: 'settings-harness-record',
  visualizer: 'settings-visualizer',
};
const advancedEl = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
/** What the page showed when Settings opened. */
/** @type {Record<string, boolean>} */
let shownAdvanced = {};

/** @returns {Record<string, boolean>} */
function advancedValues() {
  return Object.fromEntries(Object.entries(ADVANCED_SWITCH_FIELDS).map(([key, id]) => [key, advancedEl(id).checked]));
}

/** @param {Record<string, unknown>} dialog */
function showAdvancedSettings(dialog) {
  for (const [key, id] of Object.entries(ADVANCED_SWITCH_FIELDS)) advancedEl(id).checked = dialog[key] === true;
  shownAdvanced = advancedValues();
}

/** The settings changed on the page since it opened. */
function advancedChanges() {
  return Object.fromEntries(Object.entries(advancedValues()).filter(([key, value]) => value !== shownAdvanced[key]));
}
