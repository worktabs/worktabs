const assert = require('node:assert/strict');
const test = require('node:test');
const { advancedShown, checkedAdvancedSettings } = require('../src/window/advanced-settings');

test('the Advanced page shows the switches as the app reads them', () => {
  assert.deepEqual(advancedShown({ harnessRecord: true, visualizer: true }), { harnessRecord: true, visualizer: true });
  // main.js starts the viewer only for true; the record counts as on when truthy.
  assert.deepEqual(advancedShown({ harnessRecord: 1, visualizer: 'yes' }), { harnessRecord: true, visualizer: false });
  // Settings removed in #517 are not shown, whatever the file still has.
  assert.deepEqual(advancedShown({ harnessRecord: false, visualizer: false, pasteFallback: true, codeServerDir: 'C:\\cs' }), { harnessRecord: false, visualizer: false });
});

test('switches are taken only as true or false, and nothing sent changes nothing', () => {
  assert.deepEqual(checkedAdvancedSettings({ harnessRecord: false, visualizer: 'no', other: true }), { harnessRecord: false });
  // The settings removed in #517 are not taken from the page any more.
  assert.deepEqual(checkedAdvancedSettings({ pasteFallback: true, restrictExtensionGallery: false, codeServerDir: 'C:\\cs', wslCodeServerDir: '/cs', extensionsDir: 'C:\\ext' }), {});
  for (const input of [undefined, null, 'x', {}]) assert.deepEqual(checkedAdvancedSettings(input), {});
});
