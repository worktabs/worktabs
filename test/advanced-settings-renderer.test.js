const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Just enough of the DOM for the Advanced page's script.
class Element {
  constructor() {
    this.checked = false;
  }
}

function setup() {
  const elements = new Map();
  const document = { getElementById: (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); } };
  const context = vm.createContext({ document });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', 'advanced-settings.js'), 'utf8'), context);
  return { element: document.getElementById, run: (js) => vm.runInContext(js, context) };
}

const saved = { platform: 'win32', harnessRecord: true, visualizer: true };

test('the Advanced page shows the switches as saved', () => {
  const ui = setup();
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  assert.deepEqual(['settings-harness-record', 'settings-visualizer'].map((id) => ui.element(id).checked), [true, true]);
  ui.run(`showAdvancedSettings(${JSON.stringify({ ...saved, visualizer: 'yes' })})`);
  assert.equal(ui.element('settings-visualizer').checked, false);
});

test('Save sends only what was changed on the page', () => {
  const ui = setup();
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  assert.deepEqual({ ...ui.run('advancedChanges()') }, {});
  ui.element('settings-harness-record').checked = false;
  assert.deepEqual({ ...ui.run('advancedChanges()') }, { harnessRecord: false });
  // Opening Settings again starts from what it shows then.
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  assert.deepEqual({ ...ui.run('advancedChanges()') }, {});
});
