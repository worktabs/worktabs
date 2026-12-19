const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { runPending } = require('../src/button-feedback');

class Element {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.value = '';
    this.checked = false;
    this.listeners = {};
    this.classes = new Set();
    this.classList = { contains: (name) => this.classes.has(name), add: (name) => this.classes.add(name), remove: (name) => this.classes.delete(name), toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) };
    this.attributes = {};
    this.dataset = {};
  }
  focus() { this.focused = true; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.textContent = ''; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  querySelectorAll() {
    return this.children.flatMap((child) => child.children).filter((child) => child.tag === 'input' && child.checked);
  }
}

function setup(overrides = {}, translate = null) {
  const elements = new Map();
  const calls = [];
  const data = {
    target: 'win32-x64', targets: ['win32-x64', 'linux-x64'], codeServerVersion: '4.141.0', errors: [], update: { status: 'none' },
    rows: [{ id: 'acme.agent', name: 'Agent', active: 'vscode', version: '1.0.0', desktopNewer: true, previous: '0.9.0', previousSource: 'vscode',
      desktop: { key: 'opaque', version: '2.0.0', location: 'desktop' }, release: '1.5.0', canTake: true }],
    candidates: [{ key: 'opaque', id: 'acme.agent', name: '<script>not HTML</script>', version: '2.0.0', targetPlatform: 'universal', location: 'C:\\source' }],
  };
  const document = {
    getElementById: (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement: (tag) => new Element(tag),
  };
  const context = vm.createContext({ document, settingsDialog: { id: 'settings-1' }, runPending,
    t: translate || ((text, args = {}) => text.replace(/\{(\w+)\}/g, (_, key) => args[key])),
    window: { host: {
      answer: (...args) => calls.push(['answer', ...args]),
      extensions: {
        list: async () => data, check: async () => data,
        import: async (...args) => { calls.push(['import', ...args]); return { queued: true }; },
        rollback: async (...args) => { calls.push(['rollback', ...args]); return { queued: true }; },
        openVsx: async (...args) => { calls.push(['openVsx', ...args]); return { queued: true }; },
        page: async (id) => { calls.push(['page', id]); }, openCode: async () => {}, update: async () => ({ queued: true }), browse: async () => ({ candidates: [] }), ...overrides,
      },
    } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', 'extensions.js'), 'utf8'), context);
  return { data, calls, context, element: document.getElementById, run: (js) => vm.runInContext(js, context) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('extension UI shows sources and versions as text, and requires selection and permission', async () => {
  const ui = setup();
  ui.run('showExtensionManager()');
  await tick();
  const cells = ui.element('extension-installed').children[0].children;
  assert.equal(cells[1].children[0].textContent, '1.0.0');
  assert.equal(cells[1].children[0].children[0].textContent, 'In use');
  assert.equal(cells[2].children[0].textContent, '1.5.0');
  const label = ui.element('extension-candidates').children[0];
  assert.equal(label.children[1].textContent, '<script>not HTML</script>');
  assert.equal(ui.element('extension-import').disabled, true);
  label.children[0].checked = true;
  ui.run('extensionControls()');
  assert.equal(ui.element('extension-import').disabled, true);
  ui.element('extension-permission').checked = true;
  ui.run('extensionControls()');
  assert.equal(ui.element('extension-import').disabled, false);
  await ui.run('extensionAction(() => window.host.extensions.import(extensionSelection(), extensionTargetEl.value))');
  assert.equal(ui.calls[0][1][0], 'opaque');
  assert.equal(ui.calls[0][2], 'win32-x64');
  assert.equal(ui.calls.length, 1);
  assert.equal(ui.element('extension-permission').checked, false);
});

test('Repair is available only on a broken row with a known source and uses the displayed version', async () => {
  const requests = [];
  const ui = setup({ repair: async (...args) => { requests.push(args); return { queued: true }; } });
  const row = ui.data.rows[0];
  const actions = () => ui.element('extension-installed').children[0].children[0].children;
  ui.run('showExtensionManager()');
  await tick();
  assert.ok(!actions().some((button) => button.textContent === 'Repair'));
  row.broken = true;
  await ui.run('refreshExtensions()');
  assert.ok(!actions().some((button) => button.textContent === 'Repair'));
  row.repairable = true;
  await ui.run('refreshExtensions()');
  const button = actions().find((entry) => entry.textContent === 'Repair');
  assert.equal(button.textContent, 'Repair');
  assert.match(button.title, /1\.0\.0/);
  await button.listeners.click();
  assert.deepEqual(requests, [['acme.agent', 'win32-x64', '1.0.0']]);
  assert.deepEqual(ui.calls, []);
});

test('Settings follows a live update across reopen without another check or start', async () => {
  let notify, initial, starts = 0, checks = 0, lists = 0;
  const ui = setup({
    list: async () => { lists++; return ui.data; },
    check: async () => { checks++; return ui.data; },
    update: async () => { starts++; return { queued: true }; },
  });
  const settings = {
    onUpdates: (callback) => { notify = callback; },
    updates: () => new Promise((resolve) => { initial = resolve; }),
    checkApp: async () => ({ error: 'offline' }),
  };
  ui.context.window.host.settings = settings;
  ui.context.settingsDialog.canCheckApp = true;
  ui.context.listText = (items) => items.join(', ');
  const card = ({ host, element }) => ({ host, render: (value) => { element.state = value; }, block: (busy) => { element.blocked = busy; } });
  ui.context.createAppUpdateCard = ui.context.createUpdateCard = card;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', 'settings-updates.js'), 'utf8'), ui.context);
  const open = () => ui.run('followSettingsUpdates(settingsDialog); showExtensionManager()');
  const appUpdate = { status: 'none' };
  const offered = { appUpdate, update: { status: 'available' } };
  open();
  initial(offered);
  await tick();
  await ui.element('settings-check').listeners.click();
  assert.equal(ui.element('settings-update-status').textContent, 'offline');
  await ui.run('settingsExtensionCard.host.startUpdate()');
  assert.deepEqual(ui.calls, []);
  ui.run('hideExtensionManager(); settingsDialog = { id: 2 }');
  open();
  notify({ appUpdate: { status: 'downloading', progress: 0.4 }, update: { status: 'waiting', busy: ['edits'] } });
  initial(offered);
  await tick();
  assert.equal(ui.element('settings-app-update').state.progress, 0.4);
  assert.equal(ui.element('settings-extension-update').state.status, 'waiting');
  assert.equal(ui.element('extension-check').disabled, true);
  notify({ appUpdate, update: { status: 'done' } });
  await tick();
  assert.equal(ui.element('extension-check').disabled, false);
  assert.deepEqual({ starts, checks, lists }, { starts: 1, checks: 0, lists: 3 });
});

test('an import error stays visible without closing the settings dialog', async () => {
  const ui = setup({ import: async () => ({ error: 'Wrong platform' }) });
  ui.run('showExtensionManager()');
  await tick();
  await ui.run('extensionAction(() => window.host.extensions.import([], "linux-x64"))');
  assert.equal(ui.element('extension-status').textContent, 'Wrong platform');
  assert.equal(ui.element('extension-status').classes.has('error'), true);
  assert.deepEqual(ui.calls, []);
});

test('the pane shows that an action is still running until it finishes', async () => {
  let finish;
  const ui = setup({ import: () => new Promise((resolve) => { finish = resolve; }) });
  ui.run('showExtensionManager()');
  await tick();
  const progress = ui.element('extension-progress');
  assert.equal(progress.classes.has('busy'), false);
  const action = ui.run('extensionAction(() => window.host.extensions.import(["opaque"], "win32-x64"))');
  assert.equal(progress.classes.has('busy'), true);
  assert.equal(progress.attributes['aria-hidden'], 'false');
  finish({ error: 'Wrong platform' });
  await action;
  assert.equal(progress.classes.has('busy'), false);
  assert.equal(progress.attributes['aria-hidden'], 'true');
});

test('a slow old read cannot replace the list after the manager is reopened', async () => {
  const pending = [];
  const ui = setup({ list: () => new Promise((resolve) => pending.push(resolve)) });
  ui.run('showExtensionManager(); hideExtensionManager(); showExtensionManager()');
  assert.equal(pending.length, 2);
  pending[1]({ ...ui.data, candidates: [] });
  await tick();
  pending[0](ui.data);
  await tick();
  assert.equal(ui.element('extension-candidates').children.length, 1);
  assert.equal(ui.element('extension-candidates').children[0].textContent, 'No local extension source found.');
});

test('a failed switch to WSL leaves no choices for the previous target', async () => {
  const ui = setup({ list: async (target) => target ? { error: 'offline' } : ui.data });
  ui.run('showExtensionManager()');
  await tick();
  ui.element('extension-permission').checked = true;
  ui.element('extension-target').value = 'linux-x64';
  await ui.element('extension-target').listeners.change();
  assert.equal(ui.element('extension-status').textContent, 'offline');
  assert.equal(ui.element('extension-installed').children.length, 0);
  assert.equal(ui.element('extension-candidates').children.length, 0);
  assert.equal(ui.element('extension-permission').checked, false);
});

test('prepared rows, source choices and restore links keep the displayed target and version', async () => {
  const ui = setup();
  ui.data.target = 'linux-x64';
  ui.data.rows[0].prepared = true;
  ui.run('showExtensionManager()');
  await tick();
  const cells = ui.element('extension-installed').children[0].children;
  assert.equal(cells[1].children[0].children[0].textContent, 'Prepared');
  assert.equal(cells[1].children.length, 1);
  const toggle = cells[3].children[0];
  const details = ui.element('extension-installed').children[1];
  assert.equal(details.hidden, true);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.equal(cells[1].children[0].children[1].title, 'Update to 2.0.0 available from VS Code');
  toggle.listeners.click();
  assert.equal(details.hidden, false);
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  const [update, restore] = details.children[1].children;
  assert.equal(update.textContent, 'Update to 2.0.0');
  assert.equal(restore.textContent, 'Restore 0.9.0');
  await cells[0].children[0].listeners.click();
  assert.deepEqual(ui.calls.pop(), ['page', 'acme.agent']);
  await update.listeners.click();
  assert.equal(ui.element('extension-status').textContent, 'Confirm permission before importing.');
  assert.deepEqual(ui.calls, []);
  ui.element('extension-permission').checked = true;
  await update.listeners.click();
  assert.equal(ui.calls[0][1][0], 'opaque');
  assert.equal(ui.calls[0][2], 'linux-x64');
  await cells[2].children[0].listeners.click();
  assert.deepEqual(ui.calls[1], ['openVsx', 'acme.agent', 'linux-x64', '1.5.0']);
  await restore.listeners.click();
  assert.deepEqual(ui.calls[2], ['rollback', 'acme.agent', 'linux-x64', '0.9.0']);
});

test('an Open VSX update and a desktop restore appear under their own sources', async () => {
  const ui = setup();
  Object.assign(ui.data.rows[0], { active: 'openvsx', releaseNewer: true, desktopNewer: false });
  ui.run('showExtensionManager()');
  await tick();
  const [, desktop, openVsx, actions] = ui.element('extension-installed').children[0].children;
  assert.equal(desktop.children[0].textContent, '2.0.0');
  assert.equal(openVsx.children.length, 1);
  assert.equal(openVsx.children[0].textContent, '1.0.0');
  assert.equal(openVsx.children[0].children[1].title, 'Update to 1.5.0 available from Open VSX');
  actions.children[0].listeners.click();
  const details = ui.element('extension-installed').children[1];
  assert.equal(details.children[1].children[0].textContent, 'Restore 0.9.0');
  const update = details.children[2].children[0];
  assert.equal(update.textContent, 'Update to 1.5.0');
  await update.listeners.click();
  assert.deepEqual(ui.calls[0], ['openVsx', 'acme.agent', 'win32-x64', '1.5.0']);
});

test('unverified sources and pack members have no independent source buttons', async () => {
  const ui = setup();
  Object.assign(ui.data.rows[0], { release: undefined, desktopNewer: false, previous: '' });
  ui.data.rows.push({ name: 'Audio', id: 'acme.audio', pack: { id: 'acme.agent', name: 'Agent', version: '1.0.0' } });
  ui.run('showExtensionManager()');
  await tick();
  const [main, member] = ui.element('extension-installed').children;
  assert.equal(main.children[2].children[0].textContent, 'Not checked');
  assert.equal(member.hidden, true);
  const toggle = main.children[3].children[0];
  toggle.listeners.click();
  assert.equal(member.hidden, false);
  toggle.listeners.click();
  assert.equal(member.hidden, true);
  assert.equal(member.children[1].textContent, 'Comes with Agent (1.0.0)');
  assert.equal(member.children[2].children.length, 0);
});

test('a VSIX restore has no update dot, and a row without details has no toggle', async () => {
  const ui = setup();
  Object.assign(ui.data.rows[0], { desktopNewer: false, previousSource: 'vsix' });
  ui.data.rows.push({ id: 'acme.other', name: 'Other', active: 'openvsx', version: '1.0.0' });
  ui.run('showExtensionManager()');
  await tick();
  const [row, detail, other] = ui.element('extension-installed').children;
  assert.equal(row.children[1].children[0].children.length, 1);
  row.children[3].children[0].listeners.click();
  assert.equal(detail.children[0].children[0].textContent, 'Restore 0.9.0 from a VSIX file');
  assert.equal(other.children[3].children.length, 0);
});

test('manual checks report configured-source results without claiming worldwide freshness', async () => {
  const ui = setup();
  ui.data.rows[0].desktopNewer = false;
  ui.run('showExtensionManager()');
  await tick();
  await ui.run('refreshExtensions(true)');
  assert.equal(ui.element('extension-status').textContent, 'No updates found in the configured sources.');
});

test('Japanese extension management translates target, versions, actions, permission, and status', async () => {
  const { translator } = require('../src/i18n/translate');
  const ui = setup({}, translator(require('../src/i18n/ja.json')));
  ui.data.rows[0].prepared = true;
  ui.run('showExtensionManager()');
  await tick();
  assert.equal(ui.element('extension-target').children[0].textContent, 'このコンピュータ（win32-x64）');
  assert.equal(ui.element('extension-target').children[1].textContent, 'WSL（linux-x64）');
  const cells = ui.element('extension-installed').children[0].children;
  assert.equal(cells[0].children[0].textContent, 'Agent');
  assert.equal(cells[1].children[0].children[0].textContent, '準備済み');
  assert.equal(cells[1].children[0].children[1].title, 'VS Code の 2.0.0 に更新できます');
  cells[3].children[0].listeners.click();
  const [update, restore] = ui.element('extension-installed').children[1].children[1].children;
  assert.equal(update.textContent, '2.0.0 に更新');
  assert.equal(restore.textContent, '0.9.0 に戻す');
  await update.listeners.click();
  assert.equal(ui.element('extension-status').textContent, 'インポートする前に利用権限を確認してください。');
  await ui.run('refreshExtensions(true)');
  assert.equal(ui.element('extension-status').textContent, '');
});

test('while Settings checks for extension updates, the actions that would wait are disabled and the check says so', async () => {
  const checks = [];
  const ui = setup({ check: () => new Promise((resolve, reject) => checks.push({ resolve, reject })) });
  ui.context.window.host.settings = { onUpdates: () => {}, updates: async () => ({ appUpdate: { status: 'none' }, update: { status: 'available', items: [{ name: 'Agent', from: '1', to: '2' }] } }) };
  ui.context.listText = (items) => items.join(', ');
  Object.assign(ui.context, require('../src/sidebar/update-card'), require('../src/sidebar/app-update-card'));
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', 'settings-updates.js'), 'utf8'), ui.context);
  ui.run('followSettingsUpdates(settingsDialog); showExtensionManager()');
  await tick();
  const check = ui.element('extension-check');
  const apply = () => ui.element('settings-extension-update').children.at(-1).children[0];
  const waiting = () => [apply(), ...['extension-refresh', 'extension-open-code', 'extension-browse', 'extension-vsix'].map(ui.element)];
  const rowButtons = () => ui.element('extension-installed').children.flatMap((row) => row.children)
    .flatMap((cell) => cell.children).filter((node) => node.tag === 'button' && !node.className.includes('extension-toggle') && !node.className.includes('extension-name'));
  check.textContent = 'Check for updates';
  assert.equal(apply().textContent, 'Apply updates');
  assert.ok(waiting().every((button) => !button.disabled));

  for (const outcome of ['resolve', 'reject']) {
    const done = check.listeners.click();
    check.listeners.click();
    assert.equal(checks.length, 1, 'a second activation does not check again');
    assert.equal(check.textContent, 'Checking…');
    assert.equal(check.attributes['aria-busy'], 'true');
    assert.equal(check.disabled, false, 'the focus stays on the check');
    assert.ok(waiting().every((button) => button.disabled), 'nothing looks available that would drop a click');
    assert.ok(rowButtons().length && rowButtons().every((button) => button.disabled));
    // Opening an extension's page does not wait for the check.
    const name = ui.element('extension-installed').children[0].children[0].children[0];
    await name.listeners.click();
    assert.deepEqual(ui.calls.pop(), ['page', 'acme.agent']);
    if (outcome === 'resolve') checks.pop().resolve(ui.data);
    else checks.pop().reject(new Error('offline'));
    await done;
    await tick();
    assert.equal(check.textContent, 'Check for updates');
    assert.equal(check.attributes['aria-busy'], undefined);
    assert.ok(waiting().every((button) => !button.disabled), `usable again after ${outcome}`);
    assert.ok(rowButtons().every((button) => !button.disabled));
  }
  assert.equal(ui.element('extension-status').textContent, 'offline');

  // A page the browser could not open still says so.
  ui.context.window.host.extensions.page = async () => ({ error: 'No browser' });
  await ui.element('extension-installed').children[0].children[0].children[0].listeners.click();
  assert.equal(ui.element('extension-status').textContent, 'No browser');
});
