const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Just enough of the DOM for the Advanced page's script.
class Element {
  constructor() {
    this.value = '';
    this.textContent = '';
    this.checked = false;
    this.hidden = false;
    this.listeners = {};
  }
  focus() { this.focused = true; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
}

function setup(browseFolder = async (kind) => ({ path: `C:\\picked\\${kind}` })) {
  const elements = new Map();
  const calls = [];
  const document = { getElementById: (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); } };
  const context = vm.createContext({ document, settingsDialog: { id: 'settings-1' },
    window: { host: { settings: { browseFolder: async (kind) => { calls.push(kind); return browseFolder(kind); } } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', 'advanced-settings.js'), 'utf8'), context);
  return { calls, element: document.getElementById, run: (js) => vm.runInContext(js, context) };
}

const saved = { platform: 'win32', harnessRecord: true, visualizer: true, pasteFallback: false, restrictExtensionGallery: true,
  codeServerDir: '', wslCodeServerDir: '/opt/cs', extensionsDir: 'D:\\ext' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the Advanced page shows the settings, and the WSL folder only on Windows', () => {
  const ui = setup();
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  assert.deepEqual(['settings-harness-record', 'settings-visualizer', 'settings-paste-fallback', 'settings-restrict-gallery'].map((id) => ui.element(id).checked), [true, true, false, true]);
  assert.deepEqual(['settings-code-server-dir', 'settings-wsl-code-server-dir', 'settings-extensions-dir'].map((id) => ui.element(id).value), ['', '/opt/cs', 'D:\\ext']);
  assert.equal(ui.element('settings-wsl-code-server').hidden, false);
  ui.run(`showAdvancedSettings(${JSON.stringify({ ...saved, platform: 'darwin', visualizer: 'yes', codeServerDir: 5 })})`);
  assert.equal(ui.element('settings-wsl-code-server').hidden, true);
  assert.equal(ui.element('settings-visualizer').checked, false);
  assert.equal(ui.element('settings-code-server-dir').value, '');
});

test('Save sends only what was changed on the page, with the folders trimmed', () => {
  const ui = setup();
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  assert.deepEqual({ ...ui.run('advancedChanges()') }, {});
  // Spaces around a folder as it was are no change.
  ui.element('settings-extensions-dir').value = '  D:\\ext ';
  assert.deepEqual({ ...ui.run('advancedChanges()') }, {});
  ui.element('settings-paste-fallback').checked = true;
  ui.element('settings-harness-record').checked = false;
  ui.element('settings-code-server-dir').value = ' C:\\cs ';
  ui.element('settings-wsl-code-server-dir').value = '';
  assert.deepEqual({ ...ui.run('advancedChanges()') }, { harnessRecord: false, pasteFallback: true, codeServerDir: 'C:\\cs', wslCodeServerDir: '' });
  // Opening Settings again starts from what it shows then.
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  assert.deepEqual({ ...ui.run('advancedChanges()') }, {});
});

test('Browse puts the folder picked in its field, and says why it could not', async () => {
  const ui = setup();
  ui.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  await ui.element('settings-code-server-browse').listeners.click();
  await ui.element('settings-extensions-browse').listeners.click();
  assert.deepEqual(ui.calls, ['codeServerDir', 'extensionsDir']);
  assert.equal(ui.element('settings-code-server-dir').value, 'C:\\picked\\codeServerDir');
  assert.equal(ui.element('settings-extensions-dir').focused, true);
  assert.deepEqual({ ...ui.run('advancedChanges()') }, { codeServerDir: 'C:\\picked\\codeServerDir', extensionsDir: 'C:\\picked\\extensionsDir' });

  const canceled = setup(async () => ({ canceled: true }));
  canceled.run(`showAdvancedSettings(${JSON.stringify(saved)})`);
  await canceled.element('settings-extensions-browse').listeners.click();
  assert.equal(canceled.element('settings-extensions-dir').value, 'D:\\ext');

  const failing = setup(async () => { throw new Error('busy'); });
  failing.element('settings-error').hidden = true;
  await failing.element('settings-code-server-browse').listeners.click();
  await tick();
  assert.deepEqual([failing.element('settings-error').textContent, failing.element('settings-error').hidden], ['busy', false]);
});
