const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { runPending } = require('../src/button-feedback');

// Just enough of the DOM for the Extensions and updates page's scripts.
class Element {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.value = '';
    this.textContent = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.listeners = {};
    this.classes = new Set();
    this.classList = { contains: (name) => this.classes.has(name), add: (name) => this.classes.add(name), remove: (name) => this.classes.delete(name), toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) };
    this.attributes = {};
    this.dataset = {};
  }
  set className(value) { this.classes = new Set(String(value).split(' ').filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  focus() { this.focused = true; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  querySelectorAll() { return []; }
}

function setup(host = {}) {
  const elements = new Map();
  const calls = [];
  const data = { target: 'win32-x64', targets: ['win32-x64'], codeServerVersion: '4.141.0', errors: [], update: { status: 'none' },
    releaseAges: { default: { days: 7, own: false, fallback: 7 }, 'code-server': { days: 7, own: false, fallback: 7 } }, rows: [], candidates: [] };
  const document = {
    getElementById: (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement: (tag) => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
  };
  const context = vm.createContext({ document, settingsDialog: { id: 'settings-1' }, runPending, pageLanguage: 'en',
    t: (text, args = {}) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]),
    window: { host: {
      settings: { setUpdateCheck: async (on) => { calls.push(['updateCheck', on]); return { updateCheck: on }; }, ...host.settings },
      extensions: {
        list: async () => { calls.push(['list']); return data; },
        addExtra: async (id) => { calls.push(['add', id]); return { extensions: ['acme.tools', id] }; },
        removeExtra: async (entry) => { calls.push(['remove', entry]); return { extensions: [] }; },
        ...host.extensions,
      },
    } },
  });
  const source = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', file), 'utf8');
  // The page loads these as plain scripts that share one scope.
  vm.runInContext([source('settings-choice.js'), source('extensions.js'), source('extra-extensions.js')].join('\n;\n'), context);
  return { calls, element: document.getElementById, run: (js) => vm.runInContext(js, context) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const entries = (ui) => ui.element('extra-extensions').children.map((row) => row.children.length ? row.children[0].textContent : row.textContent);

test('the extra extensions show as a list with Remove from list, or say there are none', async () => {
  const ui = setup();
  ui.run('showExtraSettings({ updateCheck: false, extensions: ["acme.tools", "b.c@1.0.0"] })');
  assert.deepEqual(entries(ui), ['acme.tools', 'b.c@1.0.0']);
  const remove = ui.element('extra-extensions').children[0].children[1];
  assert.equal(remove.textContent, 'Remove from list');
  assert.equal(remove.getAttribute('aria-label'), 'Remove from list: acme.tools');
  assert.equal(ui.element('settings-update-check').checked, false);
  ui.run('showExtraSettings({ extensions: [] })');
  assert.deepEqual(entries(ui), ['No extensions added.']);
  assert.equal(ui.element('settings-update-check').checked, true);
});

test('an ID that is not one, or is listed, is told under the field without asking the main process', async () => {
  const ui = setup();
  ui.run('showExtensionManager(); showExtraSettings({ extensions: ["Acme.Tools"] })');
  await tick();
  const field = ui.element('extra-extension-id');
  const error = ui.element('extra-extension-error');
  field.value = 'prettier';
  ui.element('extra-extension-add').listeners.click();
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, 'Enter an extension ID such as publisher.name.');
  field.value = 'acme.tools';
  ui.element('extra-extension-add').listeners.click();
  assert.equal(error.textContent, 'acme.tools is already in the list.');
  field.listeners.input();
  assert.equal(error.hidden, true);
  assert.equal(ui.calls.some(([name]) => name === 'add'), false);
});

test('adding saves and installs, then reads the table again; a refusal keeps the text under its reason', async () => {
  const ui = setup();
  ui.run('showExtensionManager(); showExtraSettings({ extensions: ["acme.tools"] })');
  await tick();
  ui.calls.length = 0;
  const field = ui.element('extra-extension-id');
  field.value = ' esbenp.prettier-vscode ';
  field.listeners.keydown({ key: 'Enter', preventDefault() {} });
  await tick();
  await tick();
  assert.deepEqual(ui.calls, [['add', 'esbenp.prettier-vscode'], ['list']]);
  assert.deepEqual(entries(ui), ['acme.tools', 'esbenp.prettier-vscode']);
  assert.equal(field.value, '');

  const refused = setup({ extensions: { addExtra: async () => ({ error: 'openai.chatgpt is managed by Worktabs.' }) } });
  refused.run('showExtensionManager(); showExtraSettings({ extensions: [] })');
  await tick();
  refused.element('extra-extension-id').value = 'openai.chatgpt';
  refused.element('extra-extension-add').listeners.click();
  await tick();
  await tick();
  assert.equal(refused.element('extra-extension-error').textContent, 'openai.chatgpt is managed by Worktabs.');
  assert.equal(refused.element('extra-extension-id').value, 'openai.chatgpt');
  assert.deepEqual(entries(refused), ['No extensions added.']);
});

test('removing takes the entry out of the list and reads the table again', async () => {
  const ui = setup();
  ui.run('showExtensionManager(); showExtraSettings({ extensions: ["acme.tools"] })');
  await tick();
  ui.calls.length = 0;
  ui.element('extra-extensions').children[0].children[1].listeners.click();
  await tick();
  await tick();
  assert.deepEqual(ui.calls, [['remove', 'acme.tools'], ['list']]);
  assert.deepEqual(entries(ui), ['No extensions added.']);
});

test('the update check is saved at once, and put back when it cannot be', async () => {
  const ui = setup();
  ui.run('showExtensionManager(); showExtraSettings({ updateCheck: true, extensions: [] })');
  await tick();
  const box = ui.element('settings-update-check');
  box.checked = false;
  await box.listeners.change();
  assert.deepEqual(ui.calls.filter(([name]) => name === 'updateCheck'), [['updateCheck', false]]);
  assert.equal(box.checked, false);
  assert.equal(box.disabled, false);
  const failing = setup({ settings: { setUpdateCheck: async () => ({ error: 'EACCES' }) } });
  failing.run('showExtensionManager(); showExtraSettings({ updateCheck: true, extensions: [] })');
  await tick();
  const other = failing.element('settings-update-check');
  other.checked = false;
  await other.listeners.change();
  assert.equal(other.checked, true);
  assert.equal(failing.element('extension-status').textContent, 'EACCES');
});
