const assert = require('node:assert/strict');
const test = require('node:test');
const { appIpcRoutes } = require('../src/window/ipc-table');
const { registerIpc } = require('../src/window/ipc-routes');

// The channels as a page calls them: through registerIpc, with an event.
function setup(overrides = {}) {
  const calls = [];
  const app = new Proxy({ addingTo: () => true, fromDialog: () => true, fromSettingsDialog: () => true, groupName: (repo) => repo || 'Other folders', ...overrides }, {
    get: (target, name) => (name in target ? target[name] : (...args) => {
      calls.push([name, ...args]);
      return `${String(name)} done`;
    }),
  });
  const handlers = {};
  const ipcMain = {
    handle: (channel, handler) => { handlers[channel] = handler; },
    on: (channel, handler) => { handlers[channel] = handler; },
  };
  registerIpc(ipcMain, appIpcRoutes(app));
  const call = (channel, ...args) => handlers[channel]({ sender: 'page', returnValue: undefined }, ...args);
  return { call, calls, handlers };
}

test('New chat asks for a folder only on explicit request and respects cancellation', async () => {
  const choices = [null, '/picked'];
  const { call, calls } = setup({ chooseFolder: async () => choices.shift() });
  for (const invalid of [undefined, [], 1, '']) assert.equal(await call('sessions:new-chat', invalid), false);
  assert.equal(await call('sessions:new-chat', null), false);
  assert.deepEqual(calls, []);
  await call('sessions:new-chat', null);
  await call('sessions:new-chat', '/repo');
  assert.deepEqual(calls, [['newChat', '/picked'], ['newChat', '/repo']]);
});

test('what a page sends is taken only with the expected types', () => {
  const { call, calls } = setup();
  call('repos:menu', 42, ['t1', 3, 't2']);
  call('tabs:close-together', null, 'not a list');
  call('sessions:next', 'waiting');
  call('sessions:next', 'done');
  call('worktrees:remove', 7);
  call('uncloned:owner-menu', {});
  assert.deepEqual(calls, [['showRepoMenu', null, ['t1', 't2']], ['closeTabsTogether', [], 'Other folders'], ['revealNext', 'waiting']]);
});

test('the card about a new WSL distribution answers only with a name and a yes or no', () => {
  const { call, calls } = setup();
  call('repos:answer-distro', 'Debian', true);
  call('repos:answer-distro', 'Debian', 'yes');
  call('repos:answer-distro', ['Debian'], false);
  call('repos:answer-distro', 'Alpine', false);
  call('repos:put-off-distros');
  call('extensions:dismiss-failures');
  assert.deepEqual(calls, [['answerDistro', 'Debian', true], ['answerDistro', 'Alpine', false], ['putOffDistros'], ['dismissFailedInstalls']]);
});

test('tool links only open known projects from a trusted main frame', async () => {
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const { handlers, calls } = setup({ canOpenToolLink: (page) => page === sender });
  const open = handlers['tools:open'];
  await open({ sender, senderFrame: {} }, 'office', 'repo');
  await open({ ...event, sender: { mainFrame: sender.mainFrame } }, 'office', 'repo');
  for (const id of ['overview', 'constructor', '__proto__', ['office'], 'https://example.org']) {
    await open(event, id, 'repo');
  }
  await open(event, 'server', 'file:///etc');
  await open(event, 'office', 'sponsor');
  assert.deepEqual(calls, []);
  for (const id of ['office', 'rungraph', 'server']) await open(event, id, 'repo');
  assert.deepEqual(calls, [
    ['openExternal', 'https://github.com/Charonyuu/whatsmyagentdoing'],
    ['openExternal', 'https://github.com/fayzan123/rungraph'],
    ['openExternal', 'https://github.com/coder/code-server'],
  ]);
});

test('only a main frame can send a GitHub command for the header sender check', () => {
  const { handlers, calls } = setup();
  const sender = { mainFrame: {} };
  handlers['github:command']({ sender, senderFrame: {} }, 'external');
  handlers['github:command']({ sender, senderFrame: sender.mainFrame }, 'show');
  assert.deepEqual(calls, [['githubCommand', sender, 'show']]);
});

test('the title bar opens Settings and the current harness', () => {
  const { call, calls } = setup();
  call('header:settings');
  call('harness:current');
  assert.deepEqual(calls, [['openSettingsDialog'], ['openCurrentHarness']]);
});

test('the Harness view opens for a repository named by a string, closes, and gives its data', () => {
  const { call, calls, handlers } = setup();
  call('harness:open', 'C:\\repo');
  call('harness:open', { not: 'a path' });
  call('harness:close');
  call('harness:get');
  assert.deepEqual(calls, [['openHarness', 'C:\\repo'], ['openHarness', null], ['closeHarness'], ['harnessData']]);
  call('harness:file', 8, 'CLAUDE.md');
  call('harness:file', 9, {});
  assert.deepEqual(calls.slice(-2), [['openHarnessFile', 'page', 8, 'CLAUDE.md'], ['openHarnessFile', 'page', 9, null]]);
  calls.length = 0;
  const sender = { mainFrame: {} };
  const command = handlers['visualizer:command'];
  command({ sender, senderFrame: {} }, { type: 'download', id: 1 });
  command({ sender, senderFrame: sender.mainFrame }, { type: 'show' });
  assert.deepEqual(calls, [['graphCommand', sender, { type: 'show' }]]);
});

test('the pull requests of the worktree rows need lists of strings', () => {
  const { call, calls } = setup();
  assert.equal(call('github:pulls', '/src/app', 'main'), null);
  assert.equal(call('github:pulls', '/src/app', ['main'], [], [1]), null);
  call('github:pulls', '/src/app', ['a', 'b'], [['a', 3], ['b', 0], 'x', [4, 4]], ['abc']);
  assert.deepEqual(calls, [['pullRequests', '/src/app', ['a', 'b'], new Map([['a', 3]]), ['abc']]]);
});

test('the add-worktree dialog answers only for its repository', async () => {
  const closed = setup({ addingTo: () => false });
  assert.deepEqual(await closed.call('worktree:create', '/src/app', 'fix'), { error: 'The dialog that adds a worktree is closed' });
  assert.deepEqual(closed.calls, []);
  const open = setup();
  assert.deepEqual(await open.call('worktree:suggest', '/src/app', null), { error: 'Enter an issue, a PR, or what to do' });
});

test('update controls require the current Settings page and share the sidebar operations', async () => {
  const actions = [];
  const selfUpdate = { state: { notesUrl: 'https://example.test/release' },
    start: () => actions.push('start'), installOnQuit: () => actions.push('defer') };
  const channels = ['settings:updates', 'settings:app-update:start', 'settings:app-update:notes',
    'settings:install-on-quit', 'settings:update:cancel'];
  const closed = setup({ fromSettingsDialog: () => false, selfUpdate });
  for (const name of channels) assert.deepEqual(await closed.call(name), { error: 'Open Settings first.' });
  assert.deepEqual(actions, []);
  assert.deepEqual(closed.calls, []);
  const page = setup({ selfUpdate });
  for (const name of channels) await page.call(name);
  assert.deepEqual(actions, ['start', 'defer']);
  assert.deepEqual(page.calls, [['settingsUpdates'], ['openExternal', selfUpdate.state.notesUrl], ['cancelUpdate']]);
});

test('only the active Settings dialog can check a release build for app updates', async () => {
  const saved = [];
  const selfUpdate = { check: (options) => options, setPreviewReleases: (enabled) => saved.push(enabled) };
  for (const allowed of [false, true]) {
    const page = setup({ canCheckApp: () => allowed, selfUpdate });
    assert.deepEqual(await page.call('settings:check-app'), allowed ? { manual: true } : null);
    assert.deepEqual(await page.call('settings:return-to-stable'), allowed ? { manual: true, returnToStable: true } : null);
    await page.call('settings:preview-releases', 'yes');
    await page.call('settings:preview-releases', true);
    assert.deepEqual(saved, allowed ? [true] : []);
  }
  const other = setup({ fromSettingsDialog: () => false, canCheckApp: () => true, selfUpdate });
  assert.deepEqual(await other.call('settings:check-app'), { error: 'Open Settings first.' });
});

test('the Extensions pane answers only from Settings, and a failure resolves an error', async () => {
  const elsewhere = setup({ fromSettingsDialog: () => false });
  assert.deepEqual(await elsewhere.call('settings:open-file'), { error: 'Open Settings first.' });
  assert.deepEqual(await elsewhere.call('settings:save', {}), { error: 'Open Settings first.' });
  assert.deepEqual(await elsewhere.call('extensions:list', 'local'), { error: 'Open Settings first.' });
  assert.deepEqual(await elsewhere.call('extensions:repair', 'acme.demo', 'win32-x64', '1.0.0'), { error: 'Open Settings first.' });
  const settings = setup({ updateAvailable: () => false });
  await settings.call('extensions:check', 'linux-x64');
  assert.deepEqual(settings.calls.splice(0), [['checkForUpdates', { compareTargets: ['linux-x64'] }], ['extensionState', 'linux-x64']]);
  await settings.call('extensions:check', 'win32-x64', 'linux-arm64');
  assert.deepEqual(settings.calls.splice(0), [['checkForUpdates', { compareTargets: ['win32-x64', 'linux-arm64'] }], ['extensionState', 'win32-x64']]);
  await settings.call('extensions:open-vsx', 'acme.demo', 'linux-x64', '1.0.0');
  assert.deepEqual(settings.calls.pop(), ['useOpenVsx', ['acme.demo'], 'linux-x64', [], '1.0.0']);
  await settings.call('extensions:repair', 'acme.demo', 'win32-x64', '1.0.0');
  assert.deepEqual(settings.calls.pop(), ['repairExtension', 'acme.demo', 'win32-x64', '1.0.0']);
  await settings.call('extensions:install-held', 'acme.demo', 'linux-x64', '1.2.0');
  assert.deepEqual(settings.calls.pop(), ['installHeldExtension', 'acme.demo', 'linux-x64', '1.2.0']);
  assert.deepEqual(await elsewhere.call('extensions:install-held', 'acme.demo', 'win32-x64', '1.2.0'), { error: 'Open Settings first.' });
  await settings.call('extensions:retry', 'golang.go', 'linux-x64');
  assert.deepEqual(settings.calls.pop(), ['retryExtension', 'golang.go', 'linux-x64']);
  assert.deepEqual(await elsewhere.call('extensions:retry', 'golang.go', 'win32-x64'), { error: 'Open Settings first.' });
  const refused = setup({ retryExtension: () => { throw new Error('The extension changed. Refresh the list and try again.'); } });
  assert.deepEqual(await refused.call('extensions:retry', 'golang.go', 'win32-x64'), { error: 'The extension changed. Refresh the list and try again.' });
  assert.deepEqual(await settings.call('extensions:page', 'not an id'), { error: 'Invalid extension ID.' });
  assert.deepEqual(await settings.call('extensions:update'), { error: 'No updates are available.' });
  await settings.call('extensions:retry-update', 'ignored');
  assert.deepEqual(settings.calls.pop(), ['retryUpdate']);
  assert.deepEqual(await elsewhere.call('extensions:retry-update'), { error: 'Open Settings first.' });
  await settings.call('settings:open-file');
  assert.deepEqual(settings.calls.pop(), ['openConfigFile']);
  await settings.call('extensions:page', 'openai.chatgpt');
  assert.deepEqual(settings.calls, [['openExternal', 'https://marketplace.visualstudio.com/items?itemName=openai.chatgpt']]);
});

test('a late WSL reply cannot overwrite a newer worktree list in the cache', async () => {
  const repo = '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo';
  const replies = [];
  const { call, calls } = setup({ listWorktrees: () => new Promise((resolve) => replies.push(resolve)) });
  const slow = call('repos:worktrees', repo);
  const next = call('repos:worktrees', repo);
  const latest = [{ path: repo, branch: 'new' }];
  replies[1](latest);
  assert.deepEqual(await next, latest);
  replies[0]([]);
  assert.deepEqual(await slow, []);
  assert.deepEqual(calls, [['rememberWorktrees', repo, latest]]);
});

test('Projects can read counts for a worktree and omit them when Git fails', async () => {
  const counts = { uncommitted: 2, unpushed: null };
  const { call } = setup({ worktreeCounts: async (folder) => {
    if (folder === '/src/app-topic') return counts;
    throw new Error('worktree removed');
  } });
  assert.deepEqual(await call('worktrees:counts', '/src/app-topic'), counts);
  assert.equal(await call('worktrees:counts', '/src/gone'), null);
  assert.equal(await call('worktrees:counts', 10), null);
});

test('a worktree list that cannot be read resolves what git said', async () => {
  const failing = setup({ listWorktrees: async () => { throw new Error('fatal: not a git repository'); }, gitMessage: (error) => error.message });
  assert.deepEqual(await failing.call('repos:worktrees', '/src/app'), { error: 'fatal: not a git repository' });
  const reading = setup({ listWorktrees: async () => [{ path: '/src/app' }] });
  assert.deepEqual(await reading.call('repos:worktrees', '/src/app'), [{ path: '/src/app' }]);
  assert.deepEqual(reading.calls, [['rememberWorktrees', '/src/app', [{ path: '/src/app' }]]]);
});

test('only the current dialog page can read, copy or answer a prompt', () => {
  const { handlers, calls } = setup({ fromDialog: sender => sender === 'current' });
  handlers['clone:start']({ sender: 'old' }, 'dest');
  handlers['worktree:create']({ sender: 'old' }, '/src/app', 'branch');
  for (const sender of ['old', 'current']) {
    handlers['dialog:ready']({ sender });
    handlers['dialog:copy']({ sender });
    handlers['dialog:answer']({ sender }, 7, 1, true);
  }
  assert.deepEqual(calls, [['dialogReady'], ['copyDialog'], ['answerDialog', 7, 1, true]]);
});

test('the Local MCP page answers only from Settings and passes only the fields it names', async () => {
  const calls = [];
  const localMcp = new Proxy({}, { get: (_target, name) => (...args) => { calls.push([name, ...args]); return {}; } });
  const elsewhere = setup({ fromSettingsDialog: () => false, localMcp });
  for (const channel of ['mcp:state', 'mcp:enable', 'mcp:add', 'mcp:rotate', 'mcp:test', 'mcp:restart']) {
    assert.deepEqual(await elsewhere.call(channel, 'claude-code'), { error: 'Open Settings first.' });
  }
  assert.deepEqual(calls, []);
  const page = setup({ localMcp });
  await page.call('mcp:enable', 'yes');
  await page.call('mcp:port', '48800');
  await page.call('mcp:update', 'codex', { name: 'Codex', exclude: ['C:\\a', 7], tokenHash: 'f'.repeat(64) });
  await page.call('mcp:update', 'codex', { preset: 'send' });
  await page.call('mcp:test', 'codex', '');
  await page.call('mcp:copy', 'x'.repeat(5000));
  assert.deepEqual(calls, [
    ['enable', false], ['port', 48800],
    ['update', 'codex', { name: 'Codex', exclude: ['C:\\a'] }],
    // Leaving the exclusions out keeps them; it does not clear them.
    ['update', 'codex', { preset: 'send' }],
    ['test', 'codex', null],
  ]);
  assert.match((await page.call('mcp:update', 7, {})).error, /client/);
});

test('the Locations page reads and adds a root only from Settings, with a folder as text', async () => {
  const sources = { state: async () => ({ view: 'v' }), browseRoot: async () => ({ root: 'r' }), addRoot: async (root) => ({ added: root }) };
  const page = setup({ sources });
  assert.deepEqual(await page.call('sources:state'), { view: 'v' });
  assert.deepEqual(await page.call('sources:browse-root'), { root: 'r' });
  assert.deepEqual(await page.call('sources:add-root', 'C:\\src'), { added: 'C:\\src' });
  assert.match((await page.call('sources:add-root', ['C:\\src'])).error, /folder/);
  const added = setup({ sources, addRepositoryFromSettings: async () => ({ root: 'C:\\r', added: true }) });
  assert.deepEqual(await added.call('sources:add-repo'), { root: 'C:\\r', added: true });
  const elsewhere = setup({ fromSettingsDialog: () => false, sources, addRepositoryFromSettings: async () => ({ root: 'x' }) });
  assert.ok((await elsewhere.call('sources:add-repo')).error);
  assert.ok((await elsewhere.call('sources:state')).error);
  assert.ok((await elsewhere.call('sources:add-root', 'C:\\src')).error);
});

test('only the Harness view’s own main frame reaches the Security view’s channels', async () => {
  const page = { mainFrame: {} };
  const { handlers, calls } = setup({ isSecurityPage: (sender) => sender === page });
  const trusted = { sender: page, senderFrame: page.mainFrame };
  // An embedded frame, another page, or the same page without its frame.
  const others = [{ sender: page, senderFrame: {} }, { sender: { mainFrame: {} }, senderFrame: page.mainFrame }, { sender: page }];
  for (const event of others) {
    assert.equal(await handlers['security:get'](event), null);
    assert.equal(await handlers['security:open'](event), null);
    assert.deepEqual(await handlers['security:history'](event, { since: 0, until: 1 }), { records: [], before: null });
    assert.equal(await handlers['security:clear-history'](event), false);
    assert.equal(await handlers['security:check-hosts'](event, { through: 9 }), null);
    // Nothing but the view's own page answers a card or saves a rule.
    assert.deepEqual(await handlers['security:answer'](event, 'card', 'allowOnce'), { answered: 0 });
    assert.ok((await handlers['security:rule-preview'](event, { live: 1 }, {})).error);
    assert.ok((await handlers['security:rule-save'](event, { live: 1 }, {})).error);
  }
  assert.deepEqual(calls, []);
  assert.equal(await handlers['security:get'](trusted), 'securitySnapshot done');
  await handlers['security:open'](trusted);
  // The history is asked for by two times and a record's number alone; anything else in the request is dropped.
  await handlers['security:history'](trusted, { since: 5, until: 9, before: 70, path: 'C:/elsewhere', limit: 1e9 });
  await handlers['security:history'](trusted, { since: '5', until: Infinity });
  await handlers['security:history'](trusted, null);
  await handlers['security:clear-history'](trusted);
  assert.deepEqual(calls, [['securitySnapshot'], ['openSecurity'], ['securityHistory', { since: 5, until: 9, before: 70 }],
    ['securityHistory', { since: undefined, until: undefined, before: undefined }], ['securityHistory', { since: undefined, until: undefined, before: undefined }], ['clearSecurityHistory']]);
  calls.length = 0;
  await handlers['security:check-hosts'](trusted, { host: 'a.example' });
  assert.deepEqual(calls.splice(0), [['checkSecurityHosts', { host: 'a.example' }]]);
  await handlers['security:answer'](trusted, 'card', 'allowOnce');
  await handlers['security:rule-preview'](trusted, { prompt: 'card' }, { action: 'allow' });
  await handlers['security:rule-save'](trusted, { live: 3 }, { action: 'deny' }, { action: 'deny', host: 'x' });
  assert.deepEqual(calls, [['securityAnswer', 'card', 'allowOnce'], ['securityRulePreview', { prompt: 'card' }, { action: 'allow' }],
    ['securityRuleSave', { live: 3 }, { action: 'deny' }, { action: 'deny', host: 'x' }]]);
});

test('the update check and the extra extensions change only from Settings, with an entry as text', async () => {
  const page = setup({
    setUpdateCheck: (on) => ({ updateCheck: on }),
    addExtension: async (id) => ({ extensions: [id] }),
    removeExtension: (entry) => ({ extensions: [], removed: entry }),
  });
  assert.deepEqual(await page.call('settings:update-check', false), { updateCheck: false });
  assert.deepEqual(await page.call('extensions:add-extra', 'acme.tools'), { extensions: ['acme.tools'] });
  assert.deepEqual(await page.call('extensions:remove-extra', 'acme.tools'), { extensions: [], removed: 'acme.tools' });
  assert.match((await page.call('extensions:remove-extra', ['acme.tools'])).error, /extension/);
  const elsewhere = setup({ fromSettingsDialog: () => false, setUpdateCheck: () => ({ updateCheck: true }), addExtension: async () => ({}), removeExtension: () => ({}) });
  for (const [channel, value] of [['settings:update-check', true], ['extensions:add-extra', 'a.b'], ['extensions:remove-extra', 'a.b']]) {
    assert.ok((await elsewhere.call(channel, value)).error, channel);
  }
});

test('the header asks for one of the views, and nothing else', () => {
  const { call, calls } = setup();
  call('header:view', 'review');
  call('header:view', 'yes');
  call('header:view', true);
  assert.deepEqual(calls, [['showView', 'review']]);
});

test('only Settings can toggle multiple accounts and receive the current list', async () => {
  const changes = [];
  const setMultipleAccounts = (enabled) => {
    changes.push(enabled);
    return enabled ? { profiles: [] } : {};
  };
  const closed = setup({ setMultipleAccounts, fromSettingsDialog: () => false });
  assert.deepEqual(await closed.call('settings:set-multiple-accounts', true), { error: 'Open Settings first.' });
  assert.deepEqual(changes, []);
  const open = setup({ setMultipleAccounts });
  assert.deepEqual(await open.call('settings:set-multiple-accounts', true), { profiles: [] });
  assert.deepEqual(await open.call('settings:set-multiple-accounts', false), {});
  assert.deepEqual(changes, [true, false]);
});

test('only the Settings dialog can change a named sign-in', async () => {
  const change = { action: 'add', agent: 'claude', name: 'Office' };
  const edits = [];
  const editAccountProfile = (sent) => { edits.push(sent); return { profiles: [] }; };
  const closed = setup({ editAccountProfile, fromSettingsDialog: () => false });
  assert.deepEqual(await closed.call('settings:edit-account', change), { error: 'Open Settings first.' });
  assert.deepEqual(edits, []);
  const open = setup({ editAccountProfile });
  assert.deepEqual(await open.call('settings:edit-account', change), { profiles: [] });
  assert.deepEqual(edits, [change]);
});
