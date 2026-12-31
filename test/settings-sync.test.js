const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { localFiles } = require('../src/code-server/code-server-launch');
const { APPEARANCE_DEFAULTS } = require('../src/code-server/editor-defaults');
const { editJsonc, parseJsonc } = require('../src/code-server/jsonc');
const { SettingsSync, changedSettings, mergeSettings, repoIdFor } = require('../src/code-server/settings-sync');
const { tempDir } = require('./support');

const DEFAULTS = { 'workbench.startupEditor': 'none', 'window.autoDetectColorScheme': true };
const MANAGED = { 'claudeCode.claudeProcessWrapper': 'C:\\app\\claude-wrap.exe', 'claudeCode.initialPermissionMode': 'auto' };
const THEME = 'workbench.preferredDarkColorTheme';

// A SettingsSync on temporary folders. Its watchers are stand-ins: change() writes a file of a
// tab as its VS Code would, tells the tab's watcher, and waits until the change has gone
// everywhere, or was tried once.
function setup(t, options = {}) {
  const root = tempDir(t);
  const watchers = new Set();
  const files = {
    ...localFiles,
    async watch(folders, onChange) {
      const watcher = { folders, onChange };
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  };
  const logs = [];
  const sync = new SettingsSync({ dir: path.join(root, 'repos'), defaults: DEFAULTS, delay: 0, log: (line) => logs.push(line), ...options });
  const userDir = (id, accountKey = '') => path.join(root, 'instances', id, accountKey, 'User');
  const fileOf = (id, rel) => path.join(userDir(id), ...rel.split('/'));
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (text === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, text);
  };
  const env = {
    root,
    sync,
    logs,
    watchers,
    files,
    start: (tabId, { repo = 'C:\\repos\\app', managed = MANAGED, unshared = [], worktrees = [], using = files, apply, accountKey, resume } = {}) =>
      sync.attach({ tabId, repo, resume, files: using, userDir: id => userDir(id, accountKey), accountKey,
        managed, unshared, worktreeTabs: async () => worktrees, apply }),
    // A stand-in for a tab's running VS Code, which sets settings itself (and writes them to its
    // file), except those in `refuse`.
    vscode: (tabId, refuse = []) => {
      const calls = [];
      const apply = async (changes) => {
        calls.push(changes);
        const taken = Object.fromEntries(Object.entries(changes).filter(([key]) => !refuse.includes(key)));
        env.write(tabId, 'settings.json', editJsonc(env.file(tabId), taken));
        return true;
      };
      return { apply, calls };
    },
    // A tab's file (relative to its User folder), and one of its settings.
    file: (tabId, rel = 'settings.json') => read(fileOf(tabId, rel)),
    settings: (tabId) => parseJsonc(read(fileOf(tabId, 'settings.json'))),
    // The file as the tab's VS Code writes it, before the tab's watcher has seen it.
    write: (tabId, rel, text) => write(fileOf(tabId, rel), text),
    seen: async (tabId, rel = 'settings.json') => {
      const file = fileOf(tabId, rel);
      for (const watcher of [...watchers]) {
        const folder = watcher.folders.find((f) => f === path.dirname(file));
        if (folder) watcher.onChange(folder, path.basename(file));
      }
      await sync.settled();
    },
    change: async (tabId, rel, text) => {
      env.write(tabId, rel, text);
      await env.seen(tabId, rel);
    },
    setSettings: (tabId, changes) => {
      const next = { ...env.settings(tabId), ...changes };
      for (const [key, value] of Object.entries(changes)) if (value === undefined) delete next[key];
      return env.change(tabId, 'settings.json', `${JSON.stringify(next, null, 2)}\n`);
    },
    storeFile: (rel, repo = 'C:\\repos\\app') => path.join(root, 'repos', repoIdFor(repo), ...rel.split('/')),
    store: (rel, repo) => read(env.storeFile(rel, repo)),
    fileOf,
  };
  return env;
}

async function until(check) {
  for (const end = Date.now() + 5000; !check();) {
    assert.ok(Date.now() < end, 'waited too long');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Another program holds the files in `held` (path -> 'read', 'write' or 'both'): the sync's reads or
// writes of them are refused. The tests' own go through.
function holder(t, code = 'EBUSY') {
  /** @type {Map<string, 'read' | 'write' | 'both'>} */
  const held = new Map();
  for (const [method, at, kind] of /** @type {const} */ ([
    ['readFile', 0, 'read'], ['readdir', 0, 'read'], ['writeFile', 0, 'write'], ['rename', 1, 'write'], ['rm', 0, 'write'],
  ])) {
    const real = /** @type {any} */ (fs.promises[method]);
    t.mock.method(fs.promises, method, async (...args) => {
      const file = String(args[at]);
      // Like Node's, the message names the temporary file of a refused replacement.
      if ([kind, 'both'].includes(held.get(file) ?? '')) throw Object.assign(new Error(`${code}: ${method} '${args.join(`' -> '`)}'`), { code, [at ? 'dest' : 'path']: file });
      return real(...args);
    });
  }
  return held;
}

// A tab's User folder as an earlier version of the app left it, last written at `time` (s).
function oldTab(env, tabId, time, settings, other = {}) {
  env.write(tabId, 'settings.json', `${JSON.stringify(settings, null, 2)}\n`);
  for (const [rel, text] of Object.entries(other)) env.write(tabId, rel, text);
  for (const rel of ['settings.json', ...Object.keys(other)]) {
    fs.utimesSync(path.join(env.root, 'instances', tabId, 'User', ...rel.split('/')), time, time);
  }
}

test('repoIdFor names one folder for each spelling of a repository', () => {
  const [spelled, respelled] = process.platform === 'win32' ? ['C:\\repos\\App', 'c:/repos/app/'] : ['/repos/App', '/repos/app/'];
  assert.equal(repoIdFor(spelled), repoIdFor(respelled));
  assert.equal(repoIdFor('\\\\wsl$\\Ubuntu\\home\\me\\app'), repoIdFor('\\\\wsl.localhost\\Ubuntu\\home\\me\\app'));
  assert.notEqual(repoIdFor('C:\\repos\\app'), repoIdFor('C:\\repos\\app2'));
  assert.match(repoIdFor('C:\\repos\\app'), /^r[0-9a-f]{10}$/);
});

test('settings and prompts stay within one repository account pair across worktrees', async (t) => {
  const env = setup(t);
  const original = await env.start('ta');
  await env.setSettings('ta', { 'editor.fontSize': 17 });
  await env.change('ta', 'prompts/work.md', 'original');
  original.stop();
  await env.sync.settled();

  const accountKey = 'abcdef1234567890';
  await env.start('ta', { accountKey });
  const read = (id, rel) => localFiles.read(path.join(env.root, 'instances', id, accountKey, 'User', rel));
  assert.equal(parseJsonc(await read('ta', 'settings.json'))['editor.fontSize'], undefined);
  assert.equal(await read('ta', 'prompts/work.md'), null);
  await env.change(path.join('ta', accountKey), 'prompts/work.md', 'selected');
  await env.start('tb', { accountKey });
  assert.equal(await read('tb', 'prompts/work.md'), 'selected');
  assert.equal(env.store('prompts/work.md'), 'original');
  assert.deepEqual(env.logs, []);
});

test('changedSettings lists what differs, removed keys too, and leaves the ignored keys out', () => {
  const from = { a: 1, b: { x: [1, 2], y: 'z' }, c: true, managed: 1 };
  const to = { b: { y: 'z', x: [1, 2] }, c: false, d: null, managed: 2 };
  assert.deepEqual(changedSettings(from, to, new Set(['managed'])), { a: undefined, c: false, d: null });
});

test('mergeSettings fills the defaults and sets the managed settings, keeping comments', async (t) => {
  const file = path.join(tempDir(t), 'User', 'settings.json');
  assert.equal(await mergeSettings(localFiles, file, DEFAULTS, MANAGED), true);
  assert.deepEqual(parseJsonc(fs.readFileSync(file, 'utf8')), { ...DEFAULTS, ...MANAGED });

  fs.writeFileSync(file, '{\n  // mine\n  "window.autoDetectColorScheme": false,\n  "claudeCode.initialPermissionMode": "plan",\n}\n');
  await mergeSettings(localFiles, file, DEFAULTS, { ...MANAGED, 'claudeCode.initialPermissionMode': undefined });
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /\/\/ mine/);
  assert.deepEqual(parseJsonc(text), {
    'window.autoDetectColorScheme': false,
    'workbench.startupEditor': 'none',
    'claudeCode.claudeProcessWrapper': MANAGED['claudeCode.claudeProcessWrapper'],
  });

  fs.writeFileSync(file, '{ "broken": ');
  assert.equal(await mergeSettings(localFiles, file, DEFAULTS, MANAGED), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "broken": ');
});

test('the first tab to start makes the shared settings from the worktrees\' tabs', async (t) => {
  const env = setup(t);
  oldTab(env, 'ta', 1000, { [THEME]: 'One Dark Pro', 'editor.fontSize': 14, ...MANAGED }, {
    'keybindings.json': '[{"key": "a"}]',
    'snippets/js.json': '{"a": {}}',
  });
  oldTab(env, 'tb', 2000, { 'editor.fontSize': 16, 'claudeCode.hideOnboarding': true, 'claudeCode.initialPermissionMode': 'plan' }, {
    'keybindings.json': '[{"key": "b"}]',
    'snippets/notes.txt': 'not a snippet file',
  });
  await env.start('tc', { worktrees: ['ta', 'tb', 'tc', 'never-opened'] });

  const shared = {
    [THEME]: 'One Dark Pro',
    'editor.fontSize': 16,
    'claudeCode.hideOnboarding': true,
    ...DEFAULTS,
  };
  assert.deepEqual(parseJsonc(env.store('settings.json')), shared);
  assert.deepEqual(env.settings('tc'), { ...shared, ...MANAGED });
  assert.equal(env.file('tc', 'keybindings.json'), '[{"key": "b"}]');
  assert.equal(env.file('tc', 'snippets/js.json'), '{"a": {}}');
  assert.equal(env.file('tc', 'snippets/notes.txt'), null);
  assert.deepEqual(JSON.parse(env.store('repo.json')), { repo: 'C:\\repos\\app', tabs: ['ta', 'tb', 'tc', 'never-opened'] });

  // The other tabs get them when they start.
  await env.start('ta');
  assert.deepEqual(env.settings('ta'), { ...shared, ...MANAGED });
  assert.equal(env.file('ta', 'keybindings.json'), '[{"key": "b"}]');
});

test('global editor settings win over old repository values and stay out of sync between worktrees', async (t) => {
  const env = setup(t);
  const menu = 'window.menuBarVisibility';
  await env.start('ta');
  await env.setSettings('ta', { [menu]: 'compact', 'editor.fontSize': 16 });
  const managed = { ...MANAGED, ...APPEARANCE_DEFAULTS };
  await env.start('ta', { managed });
  await env.start('tb', { managed });
  await env.start('tc', { repo: 'other', managed });
  for (const id of ['ta', 'tb', 'tc']) assert.equal(env.settings(id)[menu], 'classic');
  await env.setSettings('ta', { [menu]: 'hidden', 'editor.fontSize': 17, 'workbench.startupEditor': 'readme' });
  assert.equal(env.settings('tb')[menu], 'classic');
  assert.equal(env.settings('tb')['editor.fontSize'], 17);
  assert.equal(env.settings('tb')['workbench.startupEditor'], 'readme');
  assert.equal(env.settings('tc')['workbench.startupEditor'], 'none');
  await env.start('ta', { managed: { ...managed, [menu]: 'visible' } });
  assert.equal(env.settings('ta')[menu], 'visible');
});

test('a change in a running tab goes to the other running tabs, which keep their comments', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  await env.change('tb', 'settings.json', env.file('tb').replace('{', '{\n  // my comment'));

  await env.setSettings('ta', { [THEME]: 'Tokyo Night', 'editor.fontSize': 15 });
  assert.equal(env.settings('tb')[THEME], 'Tokyo Night');
  assert.equal(env.settings('tb')['editor.fontSize'], 15);
  assert.match(env.file('tb'), /\/\/ my comment/);
  assert.equal(parseJsonc(env.store('settings.json'))[THEME], 'Tokyo Night');

  // Back to the default: the key goes from every tab.
  await env.setSettings('ta', { 'editor.fontSize': undefined });
  assert.equal(Object.hasOwn(env.settings('tb'), 'editor.fontSize'), false);
  assert.equal(Object.hasOwn(parseJsonc(env.store('settings.json')), 'editor.fontSize'), false);

  // A repository's settings do not reach another's tabs.
  await env.start('tz', { repo: 'C:\\repos\\other' });
  await env.setSettings('ta', { [THEME]: 'Monokai' });
  assert.equal(env.settings('tz')[THEME], undefined);
});

test('a running tab\'s VS Code sets the settings itself, and what it refuses goes into its file', async (t) => {
  const env = setup(t);
  const b = env.vscode('tb', ['unknown.setting']);
  await env.start('tb', { apply: b.apply });
  // Not while it starts: its VS Code reads the file then.
  assert.deepEqual(b.calls, []);
  await env.start('ta');
  assert.deepEqual(b.calls, []);

  await env.setSettings('ta', { [THEME]: 'Tokyo Night', 'unknown.setting': 1, 'editor.fontSize': undefined });
  assert.deepEqual(b.calls, [{ [THEME]: 'Tokyo Night', 'unknown.setting': 1 }]);
  assert.equal(env.settings('tb')[THEME], 'Tokyo Night');
  assert.equal(env.settings('tb')['unknown.setting'], 1);

  // Its own write, once seen, goes nowhere.
  const store = env.store('settings.json');
  await env.seen('tb');
  assert.equal(env.store('settings.json'), store);
  assert.equal(b.calls.length, 1);

  await env.setSettings('ta', { [THEME]: undefined });
  assert.deepEqual(b.calls[1], { [THEME]: undefined });
  assert.equal(Object.hasOwn(env.settings('tb'), THEME), false);
});

test('two tabs changing different settings at once keep both', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  env.write('ta', 'settings.json', JSON.stringify({ ...env.settings('ta'), 'editor.fontSize': 18 }));
  env.write('tb', 'settings.json', JSON.stringify({ ...env.settings('tb'), 'editor.wordWrap': 'on' }));
  await env.seen('ta');
  await env.seen('tb');
  for (const id of ['ta', 'tb']) {
    assert.equal(env.settings(id)['editor.fontSize'], 18);
    assert.equal(env.settings(id)['editor.wordWrap'], 'on');
  }
});

test('a change the tab has made but that has not been seen yet is not overwritten', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  env.write('tb', 'settings.json', JSON.stringify({ ...env.settings('tb'), 'editor.fontSize': 20 }));
  await env.setSettings('ta', { 'editor.fontSize': 10, 'editor.wordWrap': 'on' });
  assert.equal(env.settings('tb')['editor.fontSize'], 20);
  assert.equal(env.settings('tb')['editor.wordWrap'], 'on');
  // Once seen, the later change wins everywhere.
  await env.seen('tb');
  assert.equal(env.settings('ta')['editor.fontSize'], 20);
  assert.equal(parseJsonc(env.store('settings.json'))['editor.fontSize'], 20);
});

test('the managed settings are not shared, and a tab keeps its own while it runs', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb', { managed: { ...MANAGED, 'claudeCode.claudeProcessWrapper': '/home/me/.worktabs/bin/claude-wrap' } });
  await env.setSettings('ta', { 'claudeCode.initialPermissionMode': 'plan', 'claudeCode.claudeProcessWrapper': 'x' });
  assert.equal(env.settings('ta')['claudeCode.initialPermissionMode'], 'plan');
  assert.equal(env.settings('tb')['claudeCode.initialPermissionMode'], 'auto');
  assert.equal(env.settings('tb')['claudeCode.claudeProcessWrapper'], '/home/me/.worktabs/bin/claude-wrap');
  assert.doesNotMatch(env.store('settings.json'), /claudeCode\.(initialPermissionMode|claudeProcessWrapper)/);
  // The next start sets them again.
  await env.start('ta');
  assert.equal(env.settings('ta')['claudeCode.initialPermissionMode'], 'auto');
  assert.equal(env.settings('ta')['claudeCode.claudeProcessWrapper'], MANAGED['claudeCode.claudeProcessWrapper']);
});

test('linked onboarding overrides stay isolated through migration, live changes, and restart', async (t) => {
  const { ONBOARDING_SETTINGS, onboardingSettings } = require('../src/agents/agent-onboarding');
  const key = ONBOARDING_SETTINGS[0];
  for (const first of ['primary', 'linked']) {
    const env = setup(t);
    oldTab(env, 'primary', 1000, { [key]: false, 'editor.fontSize': 14 });
    oldTab(env, 'linked', 2000, { [key]: true, 'editor.fontSize': 16 });
    const options = (id) => ({ unshared: ONBOARDING_SETTINGS, worktrees: ['primary', 'linked'],
      managed: { ...MANAGED, ...onboardingSettings(id !== 'primary') }, apply: env.vscode(id).apply });
    await env.start(first, options(first));
    await env.start(first === 'primary' ? 'linked' : 'primary', options(first === 'primary' ? 'linked' : 'primary'));
    assert.equal(env.settings('primary')[key], false);
    assert.equal(env.settings('linked')[key], true);
    assert.equal(parseJsonc(env.store('settings.json'))[key], undefined);
    await env.setSettings('primary', { [key]: true, 'editor.fontSize': 18 });
    await env.setSettings('linked', { [key]: false });
    assert.equal(env.settings('primary')[key], true);
    assert.equal(env.settings('linked')[key], false);
    assert.equal(env.settings('linked')['editor.fontSize'], 18);
    await env.start('linked', options('linked'));
    assert.equal(env.settings('linked')[key], true);
    assert.equal(env.settings('primary')[key], true);
    await env.start('another', options('another'));
    assert.equal(env.settings('another')[key], true);
  }
});

test('a stale shared onboarding preference is not copied into a new primary', async (t) => {
  const env = setup(t), key = 'claudeCode.hideOnboarding';
  await env.start('old');
  await env.setSettings('old', { [key]: true });
  await env.start('primary', { unshared: [key] });
  assert.equal(env.settings('primary')[key], undefined);
});

test('a tab that stops passes on its last change, and on its next start gets what changed meanwhile', async (t) => {
  const env = setup(t);
  await env.start('ta');
  const b = await env.start('tb');
  // Written just before it stopped; its watcher had not told yet.
  env.write('tb', 'settings.json', JSON.stringify({ ...env.settings('tb'), 'editor.wordWrap': 'on' }));
  b.stop();
  await env.sync.settled();
  assert.equal(env.settings('ta')['editor.wordWrap'], 'on');

  await env.setSettings('ta', { [THEME]: 'Tokyo Night', 'editor.wordWrap': undefined });
  assert.equal(env.settings('tb')[THEME], undefined);
  await env.start('tb');
  assert.equal(env.settings('tb')[THEME], 'Tokyo Night');
  assert.equal(Object.hasOwn(env.settings('tb'), 'editor.wordWrap'), false);
});

test('a tab whose folder went with its worktree takes nothing away, and gets nothing', async (t) => {
  const env = setup(t);
  await env.start('ta');
  const b = await env.start('tb');
  await env.change('ta', 'snippets/js.json', '{"log": {}}');
  fs.rmSync(path.join(env.root, 'instances', 'tb'), { recursive: true });
  b.stop();
  await env.sync.settled();
  assert.equal(env.store('snippets/js.json'), '{"log": {}}');
  assert.ok(env.store('settings.json').includes('workbench.startupEditor'));
  await env.change('ta', 'keybindings.json', '[]');
  assert.equal(fs.existsSync(path.join(env.root, 'instances', 'tb')), false);
});

test('keybindings, snippets and prompts go whole, removals too', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  await env.change('ta', 'keybindings.json', '// mine\n[{"key": "ctrl+k"}]');
  await env.change('ta', 'snippets/js.json', '{"log": {}}');
  await env.change('tb', 'prompts/review.prompt.md', '# Review');
  assert.equal(env.file('tb', 'keybindings.json'), '// mine\n[{"key": "ctrl+k"}]');
  assert.equal(env.file('tb', 'snippets/js.json'), '{"log": {}}');
  assert.equal(env.file('ta', 'prompts/review.prompt.md'), '# Review');

  await env.change('tb', 'snippets/js.json', null);
  assert.equal(env.file('ta', 'snippets/js.json'), null);
  assert.equal(env.store('snippets/js.json'), null);

  // A tab starting later gets them.
  await env.start('tc');
  assert.equal(env.file('tc', 'keybindings.json'), '// mine\n[{"key": "ctrl+k"}]');
  assert.equal(env.file('tc', 'prompts/review.prompt.md'), '# Review');
});

test('a tab new to the repository adds the settings it alone has, and takes the rest', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.setSettings('ta', { [THEME]: 'Tokyo Night' });
  // A folder inside the repository, say, opened before tabs shared their settings.
  oldTab(env, 'td', 5000, { [THEME]: 'One Dark Pro', 'editor.fontSize': 13 }, { 'keybindings.json': '[]' });
  await env.start('td');
  assert.equal(env.settings('td')[THEME], 'Tokyo Night');
  assert.equal(env.settings('ta')['editor.fontSize'], 13);
  assert.equal(env.file('ta', 'keybindings.json'), '[]');
  assert.ok(JSON.parse(env.store('repo.json')).tabs.includes('td'));
});

test('settings that cannot be read are left alone, and pass on what they changed once they can', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  const good = env.file('tb');
  await env.change('tb', 'settings.json', '{ "editor.fontSize": ');
  await env.setSettings('ta', { 'editor.wordWrap': 'on' });
  assert.equal(env.file('tb'), '{ "editor.fontSize": ');

  await env.change('tb', 'settings.json', good.replace('{', '{\n  "editor.fontSize": 12,'));
  assert.equal(env.settings('ta')['editor.fontSize'], 12);
  assert.equal(env.settings('tb')['editor.wordWrap'], 'on');
});

test('an empty or missing settings.json while the tab runs removes nothing', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  await env.setSettings('ta', { [THEME]: 'Tokyo Night' });
  await env.change('tb', 'settings.json', '');
  await env.change('tb', 'settings.json', null);
  assert.equal(env.settings('ta')[THEME], 'Tokyo Night');
  assert.equal(parseJsonc(env.store('settings.json'))[THEME], 'Tokyo Night');
});

test('a tab whose settings cannot be shared starts with its own', async (t) => {
  const env = setup(t);
  const broken = { ...env.files, watch: async () => { throw new Error('no watching here'); } };
  const handle = await env.start('ta', { using: broken });
  handle.stop();
  assert.deepEqual(env.settings('ta'), { ...DEFAULTS, ...MANAGED });
  assert.match(env.logs.join('\n'), /no watching here/);
  await env.start('tb');
  await env.setSettings('tb', { 'editor.fontSize': 11 });
  assert.equal(env.settings('ta')['editor.fontSize'], undefined);
});

test('shared settings accept only single file names from a remote directory', async (t) => {
  const sync = new SettingsSync({ dir: tempDir(t) });
  const files = {
    join: path.posix.join,
    list: async (dir) => dir.endsWith('/snippets')
      ? ['ok.json', 'extra/sub.json', 'other\\sub.json', 'file:stream.json']
      : ['ok.md', 'other\\sub.md'],
  };
  const names = await sync.sharedNames(files, '/home/dev/User');
  assert.deepEqual(names.filter((file) => file.includes('/')), ['snippets/ok.json', 'prompts/ok.md']);
});

test('migration and joining keep the original themes without importing a temporary palette or backup', async t => {
  const env = setup(t);
  const active = 'workbench.colorTheme';
  const light = 'workbench.preferredLightColorTheme';
  const backup = 'worktabs.themeBackup';
  const palette = {
    'worktabs.colorTheme': 'Carbon', 'worktabs.colorScheme': 'light',
    [active]: 'Worktabs Carbon Light', [THEME]: 'Worktabs Carbon Dark', [light]: 'Worktabs Carbon Light',
    [backup]: { colorTheme: 'Monokai', preferredDarkColorTheme: 'Abyss', preferredLightColorTheme: null },
  };
  oldTab(env, 'ta', 100, palette);
  oldTab(env, 'tb', 200, { [active]: 'Worktabs Fjord Dark', 'worktabs.colorTheme': 'Fjord' });
  await env.start('ta', { worktrees: ['tb'] });
  const stored = () => parseJsonc(env.store('settings.json'));
  assert.deepEqual(stored(), { ...DEFAULTS, [active]: 'Monokai', [THEME]: 'Abyss' });
  assert.equal(env.settings('ta')[active], palette[active]);
  oldTab(env, 'tc', 300, { ...palette, 'editor.fontSize': 16 });
  await env.start('tc');
  assert.deepEqual(stored(), { ...DEFAULTS, [active]: 'Monokai', [THEME]: 'Abyss', 'editor.fontSize': 16 });
  await env.start('td');
  assert.equal(env.settings('td')[THEME], 'Abyss');
  assert.equal(env.settings('td')[light], undefined);
  assert.equal(env.settings('td')[backup], undefined);
});

test('a missing helper cannot erase the earlier theme when a folder joins a repository', async t => {
  const env = setup(t);
  oldTab(env, 'folder', 100, { 'worktabs.colorTheme': 'Paper', [THEME]: 'Abyss' });
  await env.start('folder', { managed: APPEARANCE_DEFAULTS });
  await env.setSettings('folder', { 'editor.fontSize': 18 });
  assert.equal(env.settings('folder')[THEME], 'Abyss');
  assert.equal(parseJsonc(env.store('settings.json'))[THEME], 'Abyss');
});

test('two-way sync isolates in-flight themes, keeps font changes live and resumes after restoration', async t => {
  const env = setup(t);
  const family = 'worktabs.colorTheme';
  const backup = 'worktabs.themeBackup';
  const original = { colorTheme: null, preferredDarkColorTheme: 'Abyss', preferredLightColorTheme: null };
  await env.start('ta');
  await env.setSettings('ta', { [THEME]: 'Abyss' });
  await env.start('tb');
  await env.setSettings('ta', { [backup]: original });
  await env.setSettings('ta', { [family]: 'worktabs', [THEME]: 'Worktabs Rose Quartz', 'editor.fontSize': 15 });
  assert.equal(env.settings('tb')[THEME], 'Abyss');
  assert.equal(env.settings('tb')['editor.fontSize'], 15);
  await env.setSettings('tb', { [THEME]: 'Monokai', 'editor.fontSize': 19 });
  assert.equal(env.settings('ta')[THEME], 'Worktabs Rose Quartz');
  assert.equal(env.settings('ta')['editor.fontSize'], 19);
  await env.setSettings('ta', { [family]: 'vscode' });
  assert.equal(env.settings('ta')[THEME], 'Worktabs Rose Quartz');
  await env.setSettings('ta', { [THEME]: 'Abyss', [backup]: undefined });
  assert.equal(env.settings('ta')[THEME], 'Monokai');
  await env.setSettings('ta', { [THEME]: 'Nord' });
  assert.equal(env.settings('tb')[THEME], 'Nord');
  assert.doesNotMatch(env.store('settings.json'), /Worktabs Rose|worktabs\./);
});

test('linked tabs, a suspended tab and another repository restore their own global themes after restart', async t => {
  const { themeSettings } = require('../helper-extension/theme-settings');
  const env = setup(t);
  const choices = (family, scheme) => ({
    'worktabs.colorTheme': family, 'worktabs.colorScheme': scheme, 'window.autoDetectColorScheme': scheme === 'system',
  });
  const saved = {
    a: { [THEME]: 'Abyss', 'workbench.colorTheme': 'Monokai', 'editor.fontSize': 16 },
    b: { 'workbench.preferredLightColorTheme': 'Light Modern', 'editor.fontSize': 18 },
  };
  const linked = { a: 'a', sibling: 'a', b: 'b' };
  const tabs = new Map();
  async function start(id, settings) {
    const handle = await env.start(id, { repo: linked[id], managed: { ...APPEARANCE_DEFAULTS, ...settings } });
    const select = themeSettings({
      read: key => env.settings(id)[key],
      update: (key, value) => env.setSettings(id, { [key]: value }),
    });
    tabs.set(id, { handle, select });
    await select();
  }
  const follow = { ...choices('vscode', 'system'), 'window.autoDetectColorScheme': false };
  for (const id of Object.keys(linked)) {
    if (saved[id]) oldTab(env, id, 100, saved[id]);
    await start(id, follow);
  }
  for (const { select } of tabs.values()) await select({ ...choices('worktabs', 'light'), 'worktabs.lightTheme': 'Sky' });
  tabs.get('sibling').handle.stop();
  tabs.delete('sibling');
  await env.sync.settled();
  for (const { select, handle } of tabs.values()) {
    await select(choices('worktabs', 'system'));
    handle.stop();
  }
  await env.sync.settled();
  for (const id of Object.keys(linked)) {
    await start(id, { ...choices('worktabs', 'dark'), 'worktabs.darkTheme': 'Midnight' });
    assert.equal(env.settings(id)['workbench.colorTheme'], 'Worktabs Midnight');
    assert.doesNotMatch(env.store('settings.json', linked[id]), /Worktabs |worktabs\./);
  }
  for (const [id, { select }] of tabs) {
    await select(follow);
    // The chosen theme stays for the next time the Worktabs themes are on.
    assert.deepEqual(env.settings(id), { ...DEFAULTS, ...saved[linked[id]], ...APPEARANCE_DEFAULTS, ...follow, 'worktabs.darkTheme': 'Midnight' });
  }
  assert.deepEqual(env.logs, []);
});

test('resuming an SSH editor preserves live files and watches subsequent changes in both directions', async (t) => {
  const env = setup(t);
  const first = await env.start('a');
  await env.setSettings('a', { previous: 1 });
  await env.change('a', 'tasks.json', 'original');
  first.stop();
  await env.sync.settled();
  await env.start('b');
  const live = '{"previous":2,"claudeCode.initialPermissionMode":"live"}';
  env.write('a', 'settings.json', live);
  env.write('a', 'tasks.json', 'live tasks');
  const editor = env.vscode('a');
  const resumed = await env.start('a', { resume: true, apply: editor.apply });
  assert.equal(env.file('a'), live);
  assert.equal(env.file('a', 'tasks.json'), 'live tasks');
  await env.setSettings('a', { sent: 3 });
  assert.equal(env.settings('b').sent, 3);
  await env.setSettings('b', { received: 4 });
  assert.deepEqual(editor.calls, [{ received: 4 }]);
  assert.deepEqual(env.settings('a'), { previous: 2, 'claudeCode.initialPermissionMode': 'live', sent: 3, received: 4 });
  assert.equal(env.file('a', 'tasks.json'), 'live tasks');
  await env.change('b', 'tasks.json', 'updated');
  assert.equal(env.file('a', 'tasks.json'), 'updated');
  resumed.stop();
  assert.equal(env.watchers.size, 1);
});

test('a change survives shared settings that cannot be read or saved, and reaches the other tabs later', async (t) => {
  for (const kind of /** @type {const} */ (['read', 'write'])) {
    for (const rel of ['settings.json', 'keybindings.json', 'repo.json']) {
      const env = setup(t);
      const held = holder(t);
      await env.start('ta');
      await env.start('tb');
      await env.change('ta', 'keybindings.json', '[1]');
      await env.setSettings('ta', { 'editor.fontSize': 10, 'editor.wordWrap': 'on' });
      const store = env.store('settings.json');
      held.set(env.storeFile(rel), kind);
      env.write('ta', 'settings.json', JSON.stringify({ ...env.settings('ta'), 'editor.fontSize': 11, 'editor.wordWrap': undefined }));
      await env.change('ta', 'keybindings.json', '[2]');
      await env.setSettings('tb', { 'editor.tabSize': 3 });
      await env.sync.settled();
      const name = `${rel} ${kind}`;
      if (kind === 'read') assert.equal(env.store('settings.json'), store, name);
      assert.equal(env.settings('ta')['editor.fontSize'], 11, name);
      assert.equal(env.settings('tb')['editor.tabSize'], 3, name);
      held.clear();
      await env.sync.settled();
      for (const settings of [env.settings('ta'), env.settings('tb'), parseJsonc(env.store('settings.json'))]) {
        assert.equal(settings['editor.fontSize'], 11, name);
        assert.equal(settings['editor.tabSize'], 3, name);
        assert.equal(Object.hasOwn(settings, 'editor.wordWrap'), false, name);
      }
      assert.deepEqual([env.file('ta', 'keybindings.json'), env.file('tb', 'keybindings.json'), env.store('keybindings.json')], ['[2]', '[2]', '[2]'], name);
      t.mock.restoreAll();
    }
  }
});

test('a refused sync is tried again without another change, and its refusal is logged once', async (t) => {
  const env = setup(t, { retry: 20 });
  const held = holder(t);
  await env.start('ta');
  await env.start('tb');
  held.set(env.storeFile('settings.json'), 'write');
  await env.setSettings('ta', { 'editor.fontSize': 11 });
  const refusals = () => env.logs.filter((line) => line.includes('EBUSY')).length;
  await until(() => refusals() > 0);
  await env.sync.settled();
  await env.sync.settled();
  assert.equal(refusals(), 1);
  held.clear();
  // Its settings.json can be empty for a moment while it is written.
  await until(() => env.settings('tb')?.['editor.fontSize'] === 11);
  held.set(env.storeFile('settings.json'), 'write');
  await env.setSettings('ta', { 'editor.fontSize': 12 });
  await until(() => refusals() === 2);
});

test('a file removed in one tab is removed for the others once the shared copy can be removed', async (t) => {
  const env = setup(t);
  const held = holder(t);
  await env.start('ta');
  await env.start('tb');
  await env.change('ta', 'snippets/js.json', '{}');
  held.set(env.storeFile('snippets/js.json'), 'write');
  await env.change('ta', 'snippets/js.json', null);
  held.clear();
  await env.sync.settled();
  assert.deepEqual([env.file('ta', 'snippets/js.json'), env.file('tb', 'snippets/js.json'), env.store('snippets/js.json')], [null, null, null]);
});

test('a tab that stops while the shared settings are refused still passes on its last change', async (t) => {
  for (const restart of [null, 'after', 'before']) {
    const env = setup(t, { startWaits: [] });
    const held = holder(t);
    const a = await env.start('ta');
    await env.start('tb');
    await env.setSettings('ta', { 'editor.fontSize': 10 });
    held.set(env.storeFile('settings.json'), 'write');
    env.write('ta', 'settings.json', JSON.stringify({ ...env.settings('ta'), 'editor.fontSize': 11 }));
    a.stop();
    await env.sync.settled();
    // Its start then fails to join, and it goes on with its own settings.
    if (restart === 'before') await env.start('ta');
    held.clear();
    if (restart === 'after') await env.start('ta');
    await env.sync.settled();
    await env.start('ta');
    assert.equal(env.settings('ta')['editor.fontSize'], 11);
    assert.equal(env.settings('tb')['editor.fontSize'], 11);
    t.mock.restoreAll();
  }
});

test('a file of a tab that cannot be read is not taken for a removed one', async (t) => {
  for (const [rel, refused] of [['keybindings.json', 'keybindings.json'], ['snippets/js.json', 'snippets/js.json'], ['snippets/js.json', 'snippets']]) {
    const env = setup(t);
    const held = holder(t);
    await env.start('ta');
    await env.start('tb');
    await env.change('ta', rel, '[1]');
    held.set(env.fileOf('ta', refused), 'both');
    await env.setSettings('ta', { 'editor.fontSize': 11 });
    assert.equal(env.settings('tb')['editor.fontSize'], 11, 'its settings go on');
    await env.change('ta', rel, '[2]');
    assert.notEqual(env.file('tb', rel), null);
    assert.notEqual(env.store(rel), null);
    held.clear();
    await env.sync.settled();
    assert.deepEqual([env.file('ta', rel), env.file('tb', rel), env.store(rel)], ['[2]', '[2]', '[2]']);
    t.mock.restoreAll();
  }
});

test('a tab whose files are refused does not keep a change from the others, and gets it later', async (t) => {
  for (const kind of /** @type {const} */ (['read', 'write'])) {
    const env = setup(t);
    const held = holder(t);
    for (const id of ['ta', 'tb', 'tc']) await env.start(id);
    await env.change('ta', 'tasks.json', 'old');
    for (const rel of ['settings.json', 'keybindings.json']) held.set(env.fileOf('tb', rel), kind);
    await env.change('ta', 'keybindings.json', '[1]');
    await env.change('ta', 'tasks.json', 'new');
    await env.setSettings('ta', { 'editor.fontSize': 11 });
    assert.equal(env.settings('tc')['editor.fontSize'], 11);
    assert.equal(env.file('tc', 'keybindings.json'), '[1]');
    assert.equal(env.file('tb', 'tasks.json'), 'new');
    held.clear();
    await env.sync.settled();
    assert.equal(env.settings('tb')['editor.fontSize'], 11);
    assert.equal(env.file('tb', 'keybindings.json'), '[1]');
    t.mock.restoreAll();
  }
});

test('a start waits for a shared folder that is refused for a moment, and does not take it for a new one', async (t) => {
  for (const [rel, code] of [['repo.json', 'EPERM'], ['settings.json', 'EBUSY'], ['keybindings.json', 'EACCES'], ['snippets', 'EBUSY']]) {
    const env = setup(t);
    const held = holder(t, code);
    const a = await env.start('ta');
    await env.start('tb');
    await env.setSettings('ta', { 'editor.fontSize': 10 });
    await env.change('ta', 'keybindings.json', '[1]');
    await env.change('ta', 'snippets/js.json', '[1]');
    a.stop();
    await env.sync.settled();
    await env.setSettings('tb', { 'editor.fontSize': 11 });
    await env.change('tb', 'keybindings.json', '[2]');
    // A new folder would be made from the file that changed last: this tab's older settings.
    const later = Date.now() / 1000 + 100;
    fs.utimesSync(env.fileOf('ta', 'settings.json'), later, later);
    held.set(env.storeFile(rel), 'read');
    setTimeout(() => held.clear(), 300);
    await env.start('ta', { worktrees: ['tb'] });
    for (const id of ['ta', 'tb']) {
      assert.equal(env.settings(id)['editor.fontSize'], 11, rel);
      assert.equal(env.file(id, 'keybindings.json'), '[2]', rel);
      assert.equal(env.file(id, 'snippets/js.json'), '[1]', rel);
    }
    assert.deepEqual(env.logs, [], rel);
    t.mock.restoreAll();
  }
});

test('a tab starts with its own settings when the shared folder stays refused, and changes nothing there', async (t) => {
  const env = setup(t, { startWaits: [10] });
  const held = holder(t);
  await env.start('ta');
  await env.setSettings('ta', { 'editor.fontSize': 10 });
  const store = env.store('settings.json');
  oldTab(env, 'tb', 1000, { 'editor.fontSize': 9 }, { 'keybindings.json': '[9]' });
  held.set(env.storeFile('repo.json'), 'both');
  await env.start('tb');
  held.clear();
  await env.sync.settled();
  assert.deepEqual(env.settings('tb'), { 'editor.fontSize': 9, ...DEFAULTS, ...MANAGED });
  assert.equal(env.file('tb', 'keybindings.json'), '[9]');
  assert.equal(env.store('settings.json'), store);
  assert.equal(env.settings('ta')['editor.fontSize'], 10);
  assert.match(env.logs.join(), /EBUSY/);
});

test('an empty or missing shared settings.json removes nothing, and is made again from the tabs', async (t) => {
  for (const text of ['', ' \n', null]) {
    for (const when of ['running', 'start', 'start of the only one']) {
      const env = setup(t);
      const a = await env.start('ta');
      const b = await env.start('tb');
      await env.setSettings('ta', { 'editor.fontSize': 10, 'editor.wordWrap': 'on' });
      if (when !== 'running') b.stop();
      if (when === 'start of the only one') a.stop();
      await env.sync.settled();
      if (text === null) fs.rmSync(env.storeFile('settings.json'));
      else fs.writeFileSync(env.storeFile('settings.json'), text);
      if (when === 'running') await env.setSettings('tb', { 'editor.fontSize': 11, 'editor.wordWrap': undefined });
      else await env.start('tb', { worktrees: ['ta', 'tb'] });
      const want = when === 'running' ? { 'editor.fontSize': 11 } : { 'editor.fontSize': 10, 'editor.wordWrap': 'on' };
      const name = `${JSON.stringify(text)} ${when}`;
      assert.deepEqual(env.settings('tb'), { ...DEFAULTS, ...MANAGED, ...want }, name);
      assert.deepEqual(parseJsonc(env.store('settings.json')), { ...DEFAULTS, ...want }, name);
      if (when !== 'start of the only one') assert.deepEqual(env.settings('ta'), env.settings('tb'), name);
    }
  }
});

test('a save that fails halfway leaves the shared settings whole', async (t) => {
  const env = setup(t);
  await env.start('ta');
  const store = env.store('settings.json');
  const { open, writeFile } = fs.promises;
  let failed = 0;
  const half = async (write, text) => {
    await write(String(text).slice(0, 10));
    failed += 1;
    throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' });
  };
  const inStore = (file) => String(file).startsWith(path.dirname(env.storeFile('settings.json')));
  t.mock.method(fs.promises, 'writeFile', async (file, text) => (inStore(file) ? half((part) => writeFile(file, part), text) : writeFile(file, text)));
  t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest);
    if (inStore(file)) {
      const real = handle.writeFile.bind(handle);
      handle.writeFile = (text) => half(real, text);
    }
    return handle;
  });
  await env.setSettings('ta', { 'editor.fontSize': 11 });
  assert.ok(failed > 0);
  assert.equal(env.store('settings.json'), store);
  t.mock.restoreAll();
  await env.sync.settled();
  assert.equal(parseJsonc(env.store('settings.json'))['editor.fontSize'], 11);
});

test('of two changes to one key or file, the last one wins', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  // The tab that started first changes last.
  const seen = ['tb', 'ta'].map((id) => {
    env.write(id, 'settings.json', JSON.stringify({ ...env.settings(id), 'editor.fontSize': id }));
    env.write(id, 'keybindings.json', `["${id}"]`);
    return env.seen(id);
  });
  await Promise.all(seen);
  await env.sync.settled();
  for (const id of ['ta', 'tb']) {
    assert.equal(env.settings(id)['editor.fontSize'], 'ta');
    assert.equal(env.file(id, 'keybindings.json'), '["ta"]');
  }
});

test('a file with a change that has not been seen yet is not written over', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.start('tb');
  await env.change('ta', 'keybindings.json', '[1]');
  env.write('tb', 'keybindings.json', '["mine"]');
  await env.change('ta', 'keybindings.json', '[2]');
  assert.equal(env.file('tb', 'keybindings.json'), '["mine"]');
  await env.seen('tb', 'keybindings.json');
  assert.deepEqual([env.file('ta', 'keybindings.json'), env.store('keybindings.json')], ['["mine"]', '["mine"]']);
});

test('a settings file that cannot be read is not replaced by the defaults', async (t) => {
  const held = holder(t);
  const file = path.join(tempDir(t), 'settings.json');
  fs.writeFileSync(file, '{"mine": 1}');
  held.set(file, 'read');
  await assert.rejects(mergeSettings(localFiles, file, DEFAULTS, MANAGED), { code: 'EBUSY' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"mine": 1}');
  setTimeout(() => held.clear(), 30);
  assert.equal(await mergeSettings(localFiles, file, DEFAULTS, MANAGED), true, 'a refusal for a moment is waited for');
  assert.deepEqual(parseJsonc(fs.readFileSync(file, 'utf8')), { mine: 1, ...DEFAULTS, ...MANAGED });
});

test('only a file or folder that does not exist counts as missing', async (t) => {
  const held = holder(t);
  const dir = tempDir(t);
  assert.equal(await localFiles.read(path.join(dir, 'none')), null);
  assert.deepEqual(await localFiles.list(path.join(dir, 'none')), []);
  held.set(dir, 'read');
  await assert.rejects(localFiles.list(dir), { code: 'EBUSY' });
  // Another program can take a file away for a moment to replace it.
  t.mock.restoreAll();
  let tries = 0;
  t.mock.method(fs.promises, 'readFile', async () => {
    tries += 1;
    const code = tries === 1 ? 'EBUSY' : 'ENOENT';
    throw Object.assign(new Error(code), { code });
  });
  await assert.rejects(localFiles.read(path.join(dir, 'replaced')), { code: 'EBUSY' });
});

test('a file of a stopped tab that is refused for a moment is still taken', async (t) => {
  const env = setup(t);
  const held = holder(t);
  const a = await env.start('ta');
  await env.start('tb');
  env.write('ta', 'keybindings.json', '[1]');
  held.set(env.fileOf('ta', 'keybindings.json'), 'read');
  a.stop();
  await env.sync.settled();
  held.clear();
  await env.sync.settled();
  assert.equal(env.file('tb', 'keybindings.json'), '[1]');
});

test('a worktree removed while its settings are refused does not remove files from the other tabs', async (t) => {
  for (const refused of ['settings.json', 'tasks.json']) {
    const env = setup(t);
    const held = holder(t);
    const a = await env.start('ta');
    await env.start('tb');
    for (const rel of ['keybindings.json', 'snippets/js.json']) await env.change('ta', rel, '[1]');
    held.set(env.fileOf('ta', refused), 'both');
    a.stop();
    await env.sync.settled();
    // Its folder goes, but settings.json stays until the program lets go of it.
    for (const rel of ['keybindings.json', 'snippets/js.json']) env.write('ta', rel, null);
    held.clear();
    await env.setSettings('tb', { 'editor.fontSize': 11 });
    await env.sync.settled();
    for (const rel of ['keybindings.json', 'snippets/js.json']) {
      assert.deepEqual([env.file('tb', rel), env.store(rel)], ['[1]', '[1]'], `${rel}, ${refused} refused`);
    }
    t.mock.restoreAll();
  }
});

test('a file removed in a running tab after a refusal is removed for the others', async (t) => {
  const env = setup(t);
  const held = holder(t);
  await env.start('ta');
  await env.start('tb');
  await env.change('ta', 'keybindings.json', '[1]');
  held.set(env.fileOf('ta', 'settings.json'), 'read');
  await env.seen('ta');
  held.clear();
  await env.change('ta', 'keybindings.json', null);
  assert.deepEqual([env.file('tb', 'keybindings.json'), env.store('keybindings.json')], [null, null]);
});

test('a worktree removed while its tab is read does not remove files from the other tabs', async (t) => {
  for (const [when, at] of [['stopped', 'settings.json'], ['running', 'keybindings.json']]) {
    const env = setup(t);
    let going = false;
    let a;
    // Its tab stops, if it has not yet, and its folder goes while the file `at` is read.
    const using = { ...env.files, read: async (file) => {
      if (!going || file !== env.fileOf('ta', at)) return env.files.read(file);
      going = false;
      const text = at === 'settings.json' ? await env.files.read(file) : null;
      a.stop();
      fs.rmSync(path.dirname(file), { recursive: true });
      return text;
    } };
    a = await env.start('ta', { using });
    await env.start('tb');
    for (const rel of ['keybindings.json', 'snippets/js.json']) await env.change('ta', rel, '[1]');
    going = true;
    if (when === 'stopped') a.stop();
    else await env.seen('ta');
    await env.sync.settled();
    assert.equal(env.file('ta'), null);
    for (const rel of ['keybindings.json', 'snippets/js.json']) assert.deepEqual([env.file('tb', rel), env.store(rel)], ['[1]', '[1]'], `${rel}, ${when}`);
  }
});

test('a change of another tab while a start writes the managed settings is kept', async (t) => {
  const env = setup(t);
  await env.start('tb');
  let change;
  const using = { ...env.files, write: async (file, text) => {
    if (!change && text.includes('claudeProcessWrapper')) {
      change = env.setSettings('tb', { 'editor.fontSize': 11 });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return env.files.write(file, text);
  } };
  await env.start('ta', { using });
  await change;
  assert.equal(env.settings('ta')['editor.fontSize'], 11);
  assert.equal(env.settings('ta')['claudeCode.initialPermissionMode'], 'auto');
});

test('a start waits for the settings of its own tab when they are refused for a moment', async (t) => {
  for (const kind of /** @type {const} */ (['read', 'write'])) {
    const env = setup(t);
    const held = holder(t);
    const a = await env.start('ta');
    await env.start('tb');
    a.stop();
    await env.sync.settled();
    await env.setSettings('tb', { 'editor.fontSize': 11 });
    held.set(env.fileOf('ta', 'settings.json'), kind);
    setTimeout(() => held.clear(), 200);
    // The path of the wrapper changed since, so the start has a setting to write.
    await env.start('ta', { managed: { ...MANAGED, 'claudeCode.claudeProcessWrapper': '/new' } });
    assert.equal(env.settings('ta')['claudeCode.claudeProcessWrapper'], '/new', kind);
    await env.setSettings('tb', { 'editor.fontSize': 12 });
    assert.equal(env.settings('ta')['editor.fontSize'], 12, kind);
    await env.setSettings('ta', { 'editor.fontSize': 13 });
    assert.equal(env.settings('tb')['editor.fontSize'], 13, kind);
    t.mock.restoreAll();
  }
});

test('a shared folder that takes no new file is logged once', async (t) => {
  const env = setup(t, { retry: 20 });
  await env.start('ta');
  let tries = 0;
  t.mock.method(fs.promises, 'open', async (file) => {
    tries += 1;
    throw Object.assign(new Error(`EPERM: open '${file}'`), { code: 'EPERM', path: file });
  });
  await env.setSettings('ta', { 'editor.fontSize': 11 });
  await until(() => tries > 3);
  await env.sync.settled();
  assert.equal(env.logs.length, 1, env.logs.join('\n'));
});

test('a tab that starts again does not lose a change that could not be taken a moment before', async (t) => {
  const env = setup(t, { startWaits: [1] });
  let refuse = 0;
  const using = { ...env.files, read: async (file) => {
    if (refuse && file === env.fileOf('ta', 'settings.json')) {
      refuse -= 1;
      throw Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' });
    }
    return env.files.read(file);
  } };
  const a = await env.start('ta', { using });
  await env.start('tb');
  env.write('ta', 'settings.json', JSON.stringify({ ...env.settings('ta'), 'editor.fontSize': 11 }));
  refuse = 2;
  a.stop();
  await env.start('ta', { using });
  assert.equal(env.settings('ta')['editor.fontSize'], 11);
  assert.equal(env.settings('tb')['editor.fontSize'], 11);
});

test('shared settings that were lost are made again without what only tabs out of step have', async (t) => {
  const later = Date.now() / 1000 + 100;
  const lose = (env) => fs.writeFileSync(env.storeFile('settings.json'), '');
  for (const start of [false, true]) {
    // tb stopped before the others changed a setting and removed one.
    const env = setup(t);
    await env.start('ta');
    const b = await env.start('tb');
    await env.setSettings('ta', { 'editor.fontSize': 10, 'editor.wordWrap': 'on' });
    b.stop();
    await env.sync.settled();
    await env.setSettings('ta', { 'editor.fontSize': 11, 'editor.wordWrap': undefined });
    fs.utimesSync(env.fileOf('tb', 'settings.json'), later, later);
    lose(env);
    if (start) await env.start('tb', { worktrees: ['ta', 'tb'] });
    else await env.setSettings('ta', { 'editor.tabSize': 3 });
    assert.deepEqual(parseJsonc(env.store('settings.json')), { ...DEFAULTS, 'editor.fontSize': 11, ...(start ? {} : { 'editor.tabSize': 3 }) });
  }
  // The tab that starts has not shared them before.
  const env = setup(t);
  const a = await env.start('ta');
  await env.setSettings('ta', { 'editor.fontSize': 10 });
  a.stop();
  await env.sync.settled();
  oldTab(env, 'tn', later, { 'editor.fontSize': 99 });
  lose(env);
  await env.start('tn', { worktrees: ['ta', 'tn'] });
  assert.equal(env.settings('tn')['editor.fontSize'], 10);
});

test('a start does not wait when the shared settings fail for another reason than a refusal', async (t) => {
  const env = setup(t, { startWaits: [4000] });
  const from = Date.now();
  await env.sync.attach({ tabId: 'ta', repo: 'C:\\repos\\app', files: env.files, userDir: (id) => path.join(env.root, 'instances', id, 'User'),
    worktreeTabs: async () => { throw new Error('no git'); } });
  assert.ok(Date.now() - from < 3000);
  assert.match(env.logs.join(), /no git/);
});

test('the last change of a key or file also wins when the shared one was refused meanwhile', async (t) => {
  for (const kind of /** @type {const} */ (['read', 'write'])) {
    const env = setup(t);
    const held = holder(t);
    await env.start('ta');
    await env.start('tb');
    held.set(env.storeFile('settings.json'), kind);
    await env.change('ta', 'keybindings.json', '["ta"]');
    await env.setSettings('ta', { 'editor.fontSize': 1 });
    await env.change('tb', 'keybindings.json', '["tb"]');
    await env.setSettings('tb', { 'editor.fontSize': 2 });
    await env.setSettings('ta', { 'editor.tabSize': 3 });
    held.clear();
    await env.sync.settled();
    for (const id of ['ta', 'tb']) {
      assert.equal(env.settings(id)['editor.fontSize'], 2, kind);
      assert.equal(env.settings(id)['editor.tabSize'], 3, kind);
      assert.equal(env.file(id, 'keybindings.json'), '["tb"]', kind);
    }
    t.mock.restoreAll();
  }
});

test('a change waits while the shared settings are broken, also after the tab stopped', async (t) => {
  const env = setup(t);
  const a = await env.start('ta');
  await env.start('tb');
  const store = env.store('settings.json');
  fs.writeFileSync(env.storeFile('settings.json'), store.slice(0, 20));
  env.write('ta', 'settings.json', JSON.stringify({ ...env.settings('ta'), 'editor.fontSize': 11 }));
  a.stop();
  await env.sync.settled();
  await env.start('tc');
  assert.equal(env.store('settings.json'), store.slice(0, 20));
  fs.writeFileSync(env.storeFile('settings.json'), store);
  await env.setSettings('tb', { 'editor.tabSize': 3 });
  assert.equal(env.settings('tb')['editor.fontSize'], 11);
  await env.start('ta');
  assert.equal(env.settings('ta')['editor.fontSize'], 11);
});

test('tabs that start together wait for a refused shared folder at the same time', async (t) => {
  const env = setup(t, { startWaits: [800] });
  const held = holder(t);
  await env.start('ta');
  held.set(env.storeFile('repo.json'), 'read');
  const from = Date.now();
  await Promise.all(['tb', 'tc', 'td'].map((id) => env.start(id)));
  assert.ok(Date.now() - from < 2400);
});

test('a tab whose joining could not be saved at first is kept in step after it joined', async (t) => {
  const env = setup(t, { startWaits: [300] });
  const held = holder(t);
  await env.start('ta');
  held.set(env.storeFile('repo.json'), 'write');
  setTimeout(() => held.clear(), 200);
  await env.start('tb');
  await env.setSettings('ta', { 'editor.fontSize': 11 });
  assert.equal(env.settings('tb')['editor.fontSize'], 11);
  await env.setSettings('tb', { 'editor.fontSize': 12 });
  assert.equal(env.settings('ta')['editor.fontSize'], 12);
});

test('a setting removed earlier is not removed again when a new tab brings it back', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.setSettings('ta', { 'editor.fontSize': 11 });
  await env.setSettings('ta', { 'editor.fontSize': undefined });
  oldTab(env, 'tb', 1000, { 'editor.fontSize': 9 });
  await env.start('tb');
  await env.setSettings('ta', { 'editor.tabSize': 3 });
  for (const id of ['ta', 'tb']) assert.equal(env.settings(id)['editor.fontSize'], 9);
});

test('a tab whose settings were broken when it started passes them on once they are whole', async (t) => {
  const env = setup(t);
  await env.start('ta');
  await env.setSettings('ta', { 'editor.fontSize': 10, 'editor.wordWrap': 'on' });
  env.write('tb', 'settings.json', '{ "editor.fontSize": ');
  await env.start('tb');
  assert.equal(env.file('tb'), '{ "editor.fontSize": ');
  await env.change('tb', 'settings.json', '{ "editor.fontSize": 12 }');
  for (const id of ['ta', 'tb']) {
    assert.equal(env.settings(id)['editor.fontSize'], 12);
    assert.equal(env.settings(id)['editor.wordWrap'], 'on');
  }
});

test('a tab that starts again without a stop takes the place of its last run', async (t) => {
  const env = setup(t);
  const first = await env.start('ta');
  await env.start('ta');
  assert.equal(env.watchers.size, 1);
  first.stop();
  await env.start('tb');
  await env.setSettings('tb', { 'editor.fontSize': 11 });
  assert.equal(env.settings('ta')['editor.fontSize'], 11);
});
