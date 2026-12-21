// The settings on the Advanced page of Settings (#484): the Harness record and its viewer. What
// the page sends is checked here, without Electron, so that the tests can load it. Both are read
// once at start (main.js), so a saved change waits for a restart.
const ADVANCED_SWITCHES = ['harnessRecord', 'visualizer'];

/**
 * What the page shows for each setting, as the app reads it: visualizer only when it is true,
 * harnessRecord when it is truthy.
 * @param {Record<string, unknown>} settings
 */
function advancedShown(settings) {
  return {
    harnessRecord: Boolean(settings.harnessRecord),
    visualizer: settings.visualizer === true,
  };
}

/**
 * The switches the page sent (only those it changed), checked: those that are not true or false
 * are left out.
 * @param {unknown} input
 * @returns {Record<string, boolean>}
 */
function checkedAdvancedSettings(input) {
  /** @type {Record<string, boolean>} */
  const changes = {};
  if (!input || typeof input !== 'object') return changes;
  const sent = /** @type {Record<string, unknown>} */ (input);
  for (const key of ADVANCED_SWITCHES) if (typeof sent[key] === 'boolean') changes[key] = sent[key];
  return changes;
}

module.exports = { ADVANCED_SWITCHES, advancedShown, checkedAdvancedSettings };
