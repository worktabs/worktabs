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
    target: 'win32-x64', targets: ['win32-x64'], codeServerVersion: '4.141.0', errors: [], update: { status: 'none' },
    releaseAges: { default: { days: 7, own: false, fallback: 7 }, 'code-server': { days: 7, own: false, fallback: 7 } },
    rows: [{ id: 'acme.agent', name: 'Agent', active: 'vscode', version: '1.0.0', desktopNewer: true, previous: '0.9.0', previousSource: 'vscode',
      desktop: { key: 'opaque', version: '2.0.0', location: 'desktop' }, release: '1.5.0', canTake: true }],
    candidates: [{ key: 'opaque', id: 'acme.agent', name: '<script>not HTML</script>', version: '2.0.0', targetPlatform: 'universal', location: 'C:\\source' }],
  };
  const document = {
    getElementById: (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    createElement: (tag) => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
  };
  const context = vm.createContext({ document, settingsDialog: { id: 'settings-1' }, runPending, pageLanguage: 'en',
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

function comparison(overrides = {}) {
  const linux = { id: 'acme.agent', name: 'Agent', active: 'openvsx', version: '1.0.0', prepared: true,
    previous: '0.8.0', previousSource: 'openvsx', release: '1.5.0', releaseNewer: true, canTake: true };
  const reads = [];
  const ui = setup({
    list: async (target = 'win32-x64') => {
      reads.push(target);
      if (target === 'win32-x64') return ui.data;
      const only = { id: 'acme.linux', name: 'Other', prepared: true, active: 'vsix', version: '2.0.0' };
      return { ...ui.data, target, rows: target === 'linux-x64' ? [only, linux] : [], candidates: [] };
    }, ...overrides,
  });
  ui.data.targets.push('linux-x64', 'linux-arm64');
  ui.data.wslTargets = ['linux-x64', 'linux-arm64'];
  Object.assign(ui.data.rows[0], { active: 'openvsx', version: '1.5.0', desktopNewer: false, age: { days: 2, fallback: 2 } });
  const rows = () => ui.element('extension-installed').children;
  return { ...ui, rows, reads, linux };
}

test('hide WSL views until a target is known or selected for import', async () => {
  const ui = comparison();
  ui.data.wslTargets = [];
  ui.run('showExtensionManager()');
  await tick();
  assert.deepEqual(ui.reads, ['win32-x64']);
  assert.equal(ui.element('extension-views').hidden, true);
  assert.equal(ui.element('extension-arch').hidden, true);
  assert.equal(ui.element('extension-second').textContent, 'Open VSX');
  const target = ui.element('extension-target');
  assert.deepEqual(target.children.map((entry) => entry.value), ['win32-x64', 'linux-x64', 'linux-arm64']);
  target.value = 'linux-arm64';
  await target.listeners.change();
  assert.equal(ui.element('extension-views').hidden, false);
  assert.equal(ui.element('extension-arch').hidden, true);
  assert.equal(ui.element('extension-second').textContent, 'WSL (linux-arm64)');
  assert.equal(ui.rows()[0].children[2].children[0].textContent, '—');
  await ui.element('extension-wsl').listeners.click();
  assert.equal(ui.element('extension-wsl').textContent, 'WSL (linux-arm64)');
  assert.equal(target.value, 'linux-arm64');
  target.value = 'linux-x64';
  await target.listeners.change();
  assert.equal(target.value, 'linux-x64');
  assert.equal(ui.element('extension-wsl').textContent, 'WSL (linux-x64)');
});

test('the only relevant architecture needs no picker, but imports can still select the other architecture', async () => {
  const ui = comparison();
  ui.data.wslTargets = ['linux-arm64'];
  ui.run('showExtensionManager()');
  await tick();
  assert.deepEqual(ui.reads, ['win32-x64', 'linux-arm64']);
  assert.equal(ui.element('extension-arch').hidden, true);
  const target = ui.element('extension-target');
  target.value = 'linux-x64';
  await target.listeners.change();
  assert.equal(ui.element('extension-arch').hidden, false);
  assert.equal(ui.element('extension-second').textContent, 'WSL (linux-x64)');
  await ui.rows()[0].children[2].children[2].listeners.click();
  assert.deepEqual(ui.calls[0], ['openVsx', 'acme.agent', 'linux-x64', '1.5.0']);
  ui.element('extension-arch').value = 'linux-arm64';
  await ui.element('extension-arch').listeners.change();
  assert.equal(target.value, 'linux-arm64');
  assert.equal(ui.element('extension-arch').hidden, true);
});

test('compare matches by ID across Windows and WSL, shares Wait, and binds actions to the displayed target', async () => {
  const ui = comparison();
  ui.run('showExtensionManager()');
  await tick();
  assert.deepEqual(ui.reads, ['win32-x64', 'linux-x64']);
  assert.equal(ui.element('extension-compare').getAttribute('aria-pressed'), 'true');
  assert.equal(ui.element('extension-first').textContent, 'Windows');
  assert.equal(ui.element('extension-second').textContent, 'WSL (linux-x64)');
  const [main, detail, only, onlyDetail] = ui.rows();
  const [, local, linux, wait] = main.children;
  assert.equal(local.children[0].textContent, '1.5.0');
  assert.equal(local.children[1].textContent, 'In use · Open VSX');
  assert.equal(linux.children[0].textContent, '1.0.0');
  assert.equal(linux.children[1].textContent, 'Prepared · Open VSX');
  assert.equal(wait.children.length, 1);
  assert.equal(only.children[1].children[0].textContent, '—');
  assert.equal(only.children[2].children[0].textContent, '2.0.0');
  assert.equal(detail.hidden, true);
  ui.element('extension-expand').listeners.click();
  assert.equal(onlyDetail.hidden, false);
  assert.equal(detail.hidden, false);
  assert.equal(ui.element('extension-expand').textContent, 'Close all details');
  const [windowsPanel, wslPanel] = detail.children[0].children[0].children;
  await linux.children[2].listeners.click();
  await wslPanel.children.at(-1).listeners.click();
  await windowsPanel.children.at(-1).listeners.click();
  assert.deepEqual(ui.calls, [
    ['openVsx', 'acme.agent', 'linux-x64', '1.5.0'],
    ['rollback', 'acme.agent', 'linux-x64', '0.8.0'],
    ['rollback', 'acme.agent', 'win32-x64', '0.9.0'],
  ]);
});

test('a shared waiting version appears once, with separate early installs for the two targets', async () => {
  const installs = [];
  const ui = comparison({ installEarly: async (...args) => { installs.push(args); return { queued: true }; } });
  const waiting = { version: '1.6.0', published: new Date().toISOString() };
  ui.data.rows[0].waiting = waiting;
  Object.assign(ui.linux, { waiting, age: { days: 2 } });
  ui.run('showExtensionManager()');
  await tick();
  const [main, details] = ui.rows();
  assert.equal(main.children[0].children[1].children[1].textContent, '1.6.0 is waiting');
  for (const panel of details.children[0].children[0].children) {
    await panel.children.at(-1).children[1].listeners.click();
  }
  assert.deepEqual(installs, [['acme.agent', 'win32-x64', '1.6.0'], ['acme.agent', 'linux-x64', '1.6.0']]);
  ui.linux.waiting = { ...waiting, version: '1.7.0' };
  await ui.run('refreshExtensions()');
  const [name, windows, wsl] = ui.rows()[0].children;
  assert.equal(name.children.length, 1);
  assert.equal(windows.children.at(-1).children[1].textContent, '1.6.0 is waiting');
  assert.equal(wsl.children.at(-1).children[1].textContent, '1.7.0 is waiting');
});

test('a failed update labels only its target until the card is dismissed', async () => {
  const ui = comparison();
  ui.data.update = { status: 'failed', items: [{ id: ui.linux.id, target: 'linux-x64', from: '1.0.0', to: '1.5.0' }] };
  ui.run('showExtensionManager()');
  await tick();
  const [, local, linux] = ui.rows()[0].children;
  assert.equal(local.children.length, 2);
  assert.equal(linux.children[2].children[1].textContent, 'Could not update to 1.5.0');
  ui.data.update = { status: 'none' };
  ui.run("extensionUpdateChanged('none', 'failed')");
  await tick();
  assert.equal(ui.rows()[0].children[2].children[2].textContent, 'Update to 1.5.0');
});

test('a source choice belongs to the row target even while batch imports point elsewhere', async () => {
  const ui = comparison();
  ui.run('showExtensionManager()');
  await tick();
  ui.element('extension-target').value = 'linux-x64';
  await ui.element('extension-target').listeners.change();
  ui.element('extension-permission').checked = true;
  ui.element('extension-expand').listeners.click();
  const windows = ui.rows()[1].children[0].children[0].children[0];
  await windows.children[1].children[1].listeners.click();
  assert.equal(ui.calls[0][0], 'import');
  assert.equal(ui.calls[0][1][0], 'opaque');
  assert.equal(ui.calls[0][2], 'win32-x64');
});

test('a pack member that is a standalone extension on the other target keeps its version', async () => {
  const ui = comparison();
  ui.linux.pack = { id: 'acme.linux', name: 'Other', version: '2.0.0' };
  ui.run('showExtensionManager()');
  await tick();
  const [main, details] = ui.rows();
  assert.equal(main.children[2].children[0].textContent, '1.0.0');
  const wsl = details.children[0].children[0].children[1];
  assert.equal(wsl.children[1].textContent, 'Comes with Other (2.0.0)');
  assert.equal(wsl.children.length, 2);
});

test('switching views and architecture never sends the import selection to a different target', async () => {
  const ui = comparison();
  ui.run('showExtensionManager()');
  await tick();
  ui.element('extension-permission').checked = true;
  await ui.element('extension-wsl').listeners.click();
  assert.equal(ui.element('extension-target').value, 'linux-x64');
  assert.equal(ui.element('extension-permission').checked, false);
  assert.equal(ui.element('extension-first').textContent, 'VS Code');
  assert.equal(ui.element('extension-second').textContent, 'Open VSX');
  assert.equal(ui.element('extension-candidates').children[0].textContent, 'No local extension source found.');
  ui.element('extension-arch').value = 'linux-arm64';
  await ui.element('extension-arch').listeners.change();
  assert.equal(ui.rows().length, 0);
  assert.equal(ui.element('extension-target').value, 'linux-arm64');
  await ui.element('extension-compare').listeners.click();
  assert.equal(ui.element('extension-second').textContent, 'WSL (linux-arm64)');
  assert.equal(ui.rows()[0].children[2].children[0].textContent, '—');
  await ui.element('extension-windows').listeners.click();
  assert.equal(ui.element('extension-target').value, 'win32-x64');
  assert.equal(ui.element('extension-arch').hidden, true);
  assert.equal(ui.element('extension-candidates').children[0].children[0].value, 'opaque');
});

test('a failed follow-up refreshes both versions, a manual check asks the gallery only once', async () => {
  const checks = [];
  const ui = comparison({ check: async (...args) => { checks.push(args); return ui.data; } });
  ui.run('showExtensionManager()');
  await tick();
  ui.data.rows[0].version = '1.6.0';
  ui.run("extensionUpdateChanged('failed', 'preparing')");
  await tick();
  assert.equal(ui.rows()[0].children[1].children[0].textContent, '1.6.0');
  assert.equal(ui.rows()[0].children[2].children[0].textContent, '1.0.0');
  assert.deepEqual(checks, []);
  await ui.run('refreshExtensions(true)');
  assert.deepEqual(checks, [['win32-x64', 'linux-x64']]);
  assert.deepEqual(ui.reads, ['win32-x64', 'linux-x64', 'win32-x64', 'linux-x64', 'linux-x64']);
});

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

test('the installed preview label stays when leaving previews and only a saved change allows a return', async () => {
  const ui = setup();
  const saved = [];
  let returns = 0;
  ui.context.settingsDialog = { appVersion: '0.7.0-preview.1', previewReleases: true, canCheckApp: true };
  ui.context.window.host.settings = {
    onUpdates: () => {}, updates: async () => ({ appUpdate: { status: 'none' }, update: { status: 'none' } }),
    setPreviewReleases: async (value) => saved.push(value) === 1 ? { error: 'read only' } : { ok: true },
    returnToStable: async () => { returns++; return { offered: true }; },
  };
  ui.context.listText = String;
  ui.context.createAppUpdateCard = ui.context.createUpdateCard = () => ({ render: () => {}, block: () => {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'dialog', 'settings-updates.js'), 'utf8'), ui.context);
  ui.run('followSettingsUpdates(settingsDialog)');
  await tick();
  const check = ui.element('settings-previews');
  const stable = ui.element('settings-stable');
  assert.equal(check.checked, true);
  assert.equal(stable.hidden, true);
  check.checked = false;
  await check.listeners.change();
  assert.equal(check.checked, true);
  assert.equal(ui.element('settings-update-status').textContent, 'read only');
  check.checked = false;
  await check.listeners.change();
  assert.deepEqual(saved, [false, false]);
  assert.equal(stable.hidden, false);
  assert.equal(returns, 0);
  assert.equal(ui.element('settings-version').textContent, 'Preview v0.7.0-preview.1');
  await stable.listeners.click();
  assert.equal(returns, 1);
  ui.run("settingsDialog = { appVersion: '0.6.0', canCheckApp: true }; followSettingsUpdates(settingsDialog)");
  assert.equal(ui.element('settings-version').textContent, 'Stable v0.6.0');
  assert.equal(stable.hidden, true);
  assert.equal(check.checked, false);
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
  const toggle = cells[4].children[0];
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
  const [, desktop, openVsx, , actions] = ui.element('extension-installed').children[0].children;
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
  const toggle = main.children[4].children[0];
  toggle.listeners.click();
  assert.equal(member.hidden, false);
  toggle.listeners.click();
  assert.equal(member.hidden, true);
  assert.equal(member.children[1].textContent, 'Comes with Agent (1.0.0)');
  assert.equal(member.children[3].children.length, 0);
});

test('a VSIX restore has no update dot, and a row without details has no toggle', async () => {
  const ui = setup();
  Object.assign(ui.data.rows[0], { desktopNewer: false, previousSource: 'vsix' });
  ui.data.rows.push({ id: 'acme.other', name: 'Other', active: 'openvsx', version: '1.0.0' });
  ui.run('showExtensionManager()');
  await tick();
  const [row, detail, other] = ui.element('extension-installed').children;
  assert.equal(row.children[1].children[0].children.length, 1);
  row.children[4].children[0].listeners.click();
  assert.equal(detail.children[0].children[0].textContent, 'Restore 0.9.0 from a VSIX file');
  assert.equal(other.children[4].children.length, 0);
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
  ui.data.targets.push('linux-x64');
  ui.data.rows[0].prepared = true;
  ui.run('showExtensionManager()');
  await tick();
  await ui.element('extension-windows').listeners.click();
  assert.equal(ui.element('extension-target').children[0].textContent, 'このコンピュータ（win32-x64）');
  assert.equal(ui.element('extension-target').children[1].textContent, 'WSL（linux-x64）');
  const cells = ui.element('extension-installed').children[0].children;
  assert.equal(cells[0].children[0].textContent, 'Agent');
  assert.equal(cells[1].children[0].children[0].textContent, '準備済み');
  assert.equal(cells[1].children[0].children[1].title, 'VS Code の 2.0.0 に更新できます');
  cells[4].children[0].listeners.click();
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
  assert.equal(apply().type, 'button');
  assert.equal(apply().className, 'text-button primary');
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

test('a configured extension that is not installed says why, and a held-back one can install its release this once (#396)', async () => {
  const installs = [];
  let finish;
  const ui = setup({ installHeld: (...args) => { installs.push(args); return new Promise((resolve) => { finish = resolve; }); } });
  const published = new Date(Date.now() - 2.5 * 24 * 60 * 60 * 1000).toISOString();
  const eligibleAt = Date.parse('2026-12-24T00:00:00Z');
  ui.data.rows = [
    { id: 'esbenp.prettier-vscode', name: 'Prettier', active: '', version: '', release: null, missing: { reason: 'held', days: 7, version: '3.6.1', published, eligibleAt }, age: { days: 7, own: false, fallback: 7 } },
    { id: 'ms-python.vscode-pylance', name: 'Pylance', active: '', version: '', release: null, missing: { reason: 'unavailable', vscode: '1.104.2' } },
    { id: 'acme.other', name: 'Other', active: '', version: '', release: null, missing: null },
  ];
  ui.run('showExtensionManager()');
  await tick();
  const rows = ui.element('extension-installed').children;
  const nameCell = (row) => row.children[0].children;
  // Held back: the clock, the age and when it installs; the release and its date in the tooltip.
  const [, held, when] = nameCell(rows[0]);
  assert.equal(held.className, 'extension-state held');
  assert.equal(held.children[1].textContent, 'Waiting 7 days after release');
  assert.match(held.title, /^3\.6\.1 was released on .+\. Worktabs installs a release once it is 7 days old \(minimumReleaseAge\)\.$/);
  assert.equal(when.textContent, `Installs on the first start after ${new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(eligibleAt)}`);
  // Its details hold the one-off install and how to stop waiting for it altogether.
  const details = rows[1];
  assert.equal(details.className, 'extension-details');
  assert.equal(details.hidden, true);
  const [now, always] = details.children[0].children;
  const [install, note] = now.children;
  assert.equal(install.textContent, 'Install 3.6.1 without waiting');
  assert.ok(!install.className.includes('primary'));
  assert.equal(note.textContent, 'Released 2 days ago · this time only. Settings stay unchanged.');
  // It points to the row's own Wait field, which saves without opening the settings file.
  assert.equal(always.textContent, 'To always install this extension without waiting, set its Wait to 0 days.');
  assert.equal(always.children.length, 0);
  const wait = rows[0].children[3];
  assert.equal(wait.className, 'extension-wait');
  assert.equal(wait.children[0].children[0].getAttribute('aria-label'), 'Days to wait after a release of Prettier');
  // Not on Open VSX: a grey state, no details, no button; any other missing row says "Not installed".
  const unavailable = rows[2];
  assert.equal(nameCell(unavailable)[1].className, 'extension-state unavailable');
  assert.equal(nameCell(unavailable)[1].children[1].textContent, 'Not on Open VSX');
  assert.equal(nameCell(unavailable)[1].title, 'Open VSX has no release of ms-python.vscode-pylance for win32-x64 that runs on VS Code 1.104.2.');
  assert.equal(unavailable.children[4].children.length, 0);
  assert.equal(nameCell(rows[3])[1].textContent, 'Not installed');

  // Pending until the install ends, then the list is read again; a failure shows and leaves it usable.
  const pending = install.listeners.click();
  assert.deepEqual(installs, [['esbenp.prettier-vscode', 'win32-x64', '3.6.1']]);
  assert.equal(install.textContent, 'Installing…');
  assert.equal(install.attributes['aria-busy'], 'true');
  assert.equal(install.disabled, false);
  finish({ error: 'The Open VSX release changed. Check for updates again.' });
  await pending;
  assert.equal(install.textContent, 'Install 3.6.1 without waiting');
  assert.equal(install.disabled, false);
  assert.equal(ui.element('extension-status').textContent, 'The Open VSX release changed. Check for updates again.');
  let reads = 0;
  ui.context.window.host.extensions.list = async () => { reads++; return ui.data; };
  const again = install.listeners.click();
  finish({ installed: true });
  await again;
  assert.equal(reads, 1);
});

test('a failed install shows its error on one line and Retry, pending until done, with the list read again either way (#400)', async () => {
  const retries = [];
  let finish;
  const ui = setup({ retry: (...args) => { retries.push(args); return new Promise((resolve) => { finish = resolve; }); } });
  ui.data.rows = [
    { id: 'golang.go', name: 'golang.go', active: '', version: '', release: null, missing: { reason: 'failed', version: '0.48.0', error: 'golang.go@0.48.0: read ECONNRESET' } },
    { id: 'acme.lookup', name: 'acme.lookup', active: '', version: '', release: null, missing: { reason: 'failed', version: null, error: 'Open VSX: HTTP 503' } },
    { id: 'acme.agent', name: 'Agent', active: 'vscode', version: '1.0.0', release: null },
  ];
  ui.run('showExtensionManager()');
  await tick();
  const rows = ui.element('extension-installed').children;
  const [, state, error, retry] = rows[0].children[0].children;
  assert.equal(state.className, 'extension-state failed');
  assert.equal(state.children[1].textContent, 'Could not install');
  // The row names the extension: the line leaves out its ID and version, the tooltip has them.
  assert.equal(error.className, 'extension-error-line');
  assert.equal(error.textContent, 'read ECONNRESET');
  assert.equal(error.title, 'golang.go@0.48.0: read ECONNRESET');
  assert.equal(rows[1].children[0].children[2].textContent, 'Open VSX: HTTP 503');
  assert.equal(rows[1].children[0].children[2].title, 'acme.lookup: Open VSX: HTTP 503');
  assert.equal(retry.textContent, 'Retry');
  assert.ok(!retry.className.includes('primary'));

  let reads = 0;
  ui.context.window.host.extensions.list = async () => { reads++; return ui.data; };
  const pending = retry.listeners.click();
  assert.deepEqual(retries, [['golang.go', 'win32-x64']]);
  assert.equal(retry.textContent, 'Installing…');
  assert.equal(retry.disabled, false);
  // The other actions wait for it.
  const other = rows[1].children[0].children[3];
  assert.equal(other.disabled, true);
  finish({ error: 'golang.go: getaddrinfo ENOTFOUND' });
  await pending;
  assert.equal(reads, 1);
  assert.equal(retry.textContent, 'Retry');
  assert.equal(retry.disabled, false);
  assert.equal(ui.element('extension-status').textContent, 'golang.go: getaddrinfo ENOTFOUND');
  const again = retry.listeners.click();
  finish({ installed: true });
  await again;
  assert.equal(reads, 2);
});

test('release ages save from their fields, and a waiting release installs early at the shown version (#414)', async () => {
  const saved = [];
  const early = [];
  let refused = '';
  let lists = 0;
  const ui = setup({
    releaseAge: async (key, days) => { saved.push([key, days]); return refused ? { error: refused } : { ok: true }; },
    installEarly: async (...args) => { early.push(args); return refused ? { error: refused } : { queued: true }; },
  });
  ui.context.window.host.extensions.list = async () => { lists++; return ui.data; };
  const published = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  Object.assign(ui.data.rows[0], { active: 'openvsx', desktopNewer: false, previous: '', release: '1.1.0', releaseNewer: true,
    age: { days: 2, own: true, fallback: 7 }, waiting: { version: '1.2.0', published, eligibleAt: null } });
  ui.data.rows.push({ id: 'acme.other', name: 'Other', active: 'openvsx', version: '1.0.0', age: { days: 7, own: false, fallback: 7 } });
  ui.data.releaseAges['code-server'] = { days: 14, own: true, fallback: 7 };
  ui.run('showExtensionManager()');
  await tick();

  // An explicit code-server value can go back to its default.
  const [serverInput, , serverReset] = ui.element('extension-code-server-age').children[0].children;
  assert.equal(serverInput.value, '14');
  assert.equal(serverReset.title, 'Back to the default (7 days)');
  const [label, field] = ui.element('extension-default-age').children;
  assert.equal(label.textContent, 'Default');
  assert.equal(field.className, 'release-age-field');
  assert.equal(field.children.length, 2);

  const rows = ui.element('extension-installed').children;
  const [main, details, waiting] = rows;
  assert.equal(details.className, 'extension-details');
  // The waiting row shows without expanding the details.
  assert.equal(waiting.className, 'extension-waiting');
  assert.equal(waiting.hidden, undefined);
  const wait = main.children[3].children[0];
  assert.equal(wait.className, 'release-age-field own');
  const [input, unit, reset] = wait.children;
  assert.equal(input.value, '2');
  assert.equal(unit.textContent, 'days');
  assert.equal(input.title, 'Set in the settings file. The default is 7 days.');
  // An inherited value has no reset.
  assert.equal(rows[3].children[3].children[0].children.length, 2);
  assert.equal(rows[3].children[3].children[0].children[0].title, 'The default: 7 days');

  input.value = '0';
  await input.listeners.change();
  assert.deepEqual(saved, [['acme.agent', 0]]);
  assert.equal(ui.element('extension-status').textContent, 'Saved. Check for updates to look again with these days.');
  await reset.listeners.click();
  assert.deepEqual(saved.at(-1), ['acme.agent', null]);
  // A value that is not a number is sent as one the main process refuses, and the list is read again.
  refused = 'Enter a whole number of days from 0 to 365.';
  input.value = '';
  const before = lists;
  await input.listeners.change();
  assert.ok(Number.isNaN(saved.at(-1)[1]));
  assert.equal(lists, before + 1);
  assert.equal(ui.element('extension-status').textContent, refused);
  refused = '';

  // The waiting release: when it was published, when it is an ordinary update (from today's days), and the early install.
  const line = waiting.children[0].children[0];
  const [state, button, note] = line.children;
  const format = (time) => new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(time);
  assert.equal(state.children[1].textContent,
    `1.2.0 is waiting: released ${format(Date.parse(published))}, an ordinary update from ${format(Date.parse(published) + 2 * 24 * 60 * 60 * 1000)}`);
  assert.equal(note.textContent, 'This time only. Settings stay unchanged.');
  assert.equal(button.textContent, 'Install 1.2.0 without waiting');
  await button.listeners.click();
  assert.deepEqual(early, [['acme.agent', 'win32-x64', '1.2.0']]);
  // A stale selection reads the list again and says why.
  refused = 'The Open VSX release changed. Check for updates again.';
  const reads = lists;
  await button.listeners.click();
  assert.equal(lists, reads + 1);
  assert.equal(ui.element('extension-status').textContent, refused);

  // Days lowered below its age since the check: no longer waiting, so no line until the next check.
  ui.data.rows[0].age = { days: 0, own: true, fallback: 2 };
  await ui.run('refreshExtensions()');
  assert.ok(!ui.element('extension-installed').children.some((row) => row.className === 'extension-waiting'));
});
