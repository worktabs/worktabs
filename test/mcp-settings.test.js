const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { readGrants, inspectGrants } = require('../src/mcp/grants');
const { expandGrants, exclusionTargets } = require('../src/mcp/access');
const { excludedFolders } = require('../src/mcp/excluded-folders');
const { Delivery } = require('../src/mcp/delivery');
const { mcpSetup } = require('../src/dialog/mcp-setup');
const { PROVIDERS } = require('../src/agents/providers');
const { discovery } = require('../src/mcp/discovery');
const { LocalMcpSettings, defaultPort } = require('../src/mcp/settings');
const { startLocalMcp, listenerStatus } = require('../src/mcp/server');

const hash = token => crypto.createHash('sha256').update(token).digest('hex');
const root = path.resolve('work');
const repo = path.join(root, 'app');
const linked = path.join(root, 'app-feature');
const notes = path.join(root, 'notes');

function openTabs() {
  return new Map([
    ['a', { id: 'a', folder: repo, repo, server: 'running' }],
    ['b', { id: 'b', folder: linked, repo, linkedWorktree: true, server: 'running' }],
    ['c', { id: 'c', folder: notes, repo: null, outsideGit: true, server: 'running' }],
  ]);
}

function setup(t, { tabs = openTabs(), listener = () => null, controlPort = null } = {}) {
  const file = path.join(tempDir(t), 'local-mcp.json');
  const sessions = new ConversationStore({ now: () => 42 });
  const settings = new LocalMcpSettings({ file, controlPort, tabs, discover: discovery(tabs, sessions), listener });
  const json = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { file, tabs, sessions, settings, json };
}

test('a file from before Settings stays on, and enabled false turns every grant off', t => {
  const { file } = setup(t);
  const client = { id: 'old', tokenHash: hash('ab'.repeat(32)), workspaces: [{ folder: repo, alias: 'app', actions: ['list_workspaces'], conversations: '*' }] };
  fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [client] }));
  assert.equal(readGrants(file).clients[0].id, 'old');
  fs.writeFileSync(file, JSON.stringify({ enabled: false, port: 4000, clients: [client] }));
  assert.equal(readGrants(file), null);
  assert.equal(inspectGrants(file).status, 'ok');
  fs.writeFileSync(file, JSON.stringify({ enabled: 'yes', port: 4000, clients: [client] }));
  assert.equal(inspectGrants(file).status, 'invalid');
  fs.rmSync(file);
  assert.equal(inspectGrants(file).status, 'missing');
});

test('access by exclusion must be complete and cannot be mixed with scopes', t => {
  const { file } = setup(t);
  const base = { id: 'c', tokenHash: hash('cd'.repeat(32)) };
  const valid = access => {
    fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [{ ...base, ...access }] }));
    return !!readGrants(file);
  };
  assert.equal(valid({ name: 'Codex', access: { preset: 'send', exclude: [notes] } }), true);
  assert.equal(valid({ access: { preset: 'delegate', exclude: [] } }), false);
  assert.equal(valid({ access: { preset: 'view' } }), false);
  assert.equal(valid({ access: { preset: 'view', exclude: ['relative'] } }), false);
  assert.equal(valid({ access: { preset: 'view', exclude: [notes, notes] } }), false);
  assert.equal(valid({ access: { preset: 'view', exclude: [] }, workspaces: [] }), false);
  assert.equal(valid({ name: 'line\nbreak', access: { preset: 'view', exclude: [] } }), false);
  fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [] }));
  assert.deepEqual(readGrants(file).clients, []);
});

test('access covers every open folder, including ones opened later, except exclusions', async () => {
  const tabs = openTabs();
  await excludedFolders.settle([repo, notes], tabs.values());
  const config = { port: 4000, clients: [{ id: 'c', tokenHash: hash('cd'.repeat(32)), access: { preset: 'view', exclude: [] } }] };
  const folders = () => expandGrants(config, tabs).clients[0].workspaces.map(s => s.folder);
  assert.deepEqual(folders(), [repo, linked, notes].sort());
  const later = path.join(root, 'app-later');
  tabs.set('d', { id: 'd', folder: later, repo, server: 'sleeping' });
  assert.ok(folders().includes(later));
  // Excluding a repository covers its worktrees, including later ones.
  config.clients[0].access.exclude = [repo];
  assert.deepEqual(folders(), [notes]);
  config.clients[0].access.exclude = [notes];
  assert.deepEqual(folders(), [repo, linked, later].sort());
  // Until a tab's repository is known, an exclusion could apply to it.
  tabs.set('e', { id: 'e', folder: path.join(root, 'pending'), server: 'sleeping' });
  assert.ok(!folders().includes(path.join(root, 'pending')));
  config.clients[0].access.exclude = [];
  assert.ok(folders().includes(path.join(root, 'pending')));
  // A failed lookup also leaves no repository. Only Git saying a folder is in none shows it.
  const failed = path.join(root, 'app-failed');
  tabs.set('f', { id: 'f', folder: failed, repo: null, outsideGit: false, server: 'sleeping' });
  assert.ok(folders().includes(failed));
  config.clients[0].access.exclude = [repo];
  assert.ok(!folders().includes(failed));
  assert.ok(folders().includes(notes));
  config.clients[0].access.exclude = [notes];
  assert.ok(!folders().includes(notes));
  tabs.delete('f');
  config.clients[0].access.exclude = [];
  const scope = expandGrants(config, tabs).clients[0].workspaces.find(s => s.folder === notes);
  assert.deepEqual(scope, { folder: notes, alias: 'notes', actions: ['list_workspaces', 'list_conversations'], conversations: '*' });
  config.clients[0].access.preset = 'send';
  assert.ok(expandGrants(config, tabs).clients[0].workspaces[0].actions.includes('send_message'));
  // A client that connects before any tab opens still gets its tools.
  const empty = expandGrants(config, new Map()).clients[0];
  assert.deepEqual(empty.workspaces, []);
  const sessions = new ConversationStore({ now: () => 42 });
  assert.deepEqual(discovery(new Map(), sessions).tools(empty, { tool: () => ({ name: 'send_message' }) }).map(tool => tool.name),
    ['list_workspaces', 'list_conversations', 'send_message']);
});

test('folders with the same name get distinct aliases that do not depend on order', () => {
  const one = path.join(root, 'a', 'api');
  const two = path.join(root, 'b', 'api');
  const config = { port: 4000, clients: [{ id: 'c', tokenHash: hash('cd'.repeat(32)), access: { preset: 'view', exclude: [] } }] };
  const aliases = tabs => Object.fromEntries(expandGrants(config, tabs).clients[0].workspaces.map(s => [s.folder, s.alias]));
  const first = aliases(new Map([['1', { folder: one, repo: one }], ['2', { folder: two, repo: two }]]));
  const second = aliases(new Map([['2', { folder: two, repo: two }], ['1', { folder: one, repo: one }]]));
  assert.deepEqual(first, second);
  assert.notEqual(first[one], first[two]);
  assert.match(first[one], /^api-[0-9a-f]{8}$/);
});

test('turning on creates no client: the agents have their own switches', t => {
  const { settings, json, file } = setup(t);
  const off = { enabled: false, read: 'overview', preset: 'view', exclude: [], connected: 0, earlier: 0 };
  assert.deepEqual({ ...settings.status(), clients: undefined }, {
    file: 'missing', enabled: false, port: defaultPort, defaultPort, state: 'off',
    endpoint: `http://127.0.0.1:${defaultPort}/mcp`, clients: undefined, agents: { claude: off, codex: off },
  });
  assert.deepEqual(settings.setEnabled(true), {});
  assert.deepEqual(json(), { enabled: true, port: defaultPort, clients: [] });
  assert.equal(settings.status().state, 'restart');
  // A client is added on purpose, its token shown once and stored only as a digest.
  const { issued } = settings.addClient('Script', 'view');
  assert.match(issued.token, /^[0-9a-f]{64}$/);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(issued.token));
  assert.deepEqual(json().clients, [{ id: 'script', name: 'Script', tokenHash: hash(issued.token), read: 'overview', access: { preset: 'view', exclude: [] } }]);
  // Off and on again keeps the client.
  settings.setEnabled(false);
  assert.equal(readGrants(file), null);
  settings.setEnabled(true);
  assert.equal(json().clients.length, 1);
});

test('clients can be added, changed, rotated and removed', t => {
  const { settings, json } = setup(t);
  settings.setEnabled(true);
  assert.equal(settings.addClient('Claude Code', 'view').issued.id, 'claude-code');
  const { issued } = settings.addClient('Claude Code', 'send');
  assert.equal(issued.id, 'claude-code-2');
  settings.updateClient(issued.id, { name: 'Reviewer', preset: 'view', exclude: [notes, notes] });
  assert.deepEqual(json().clients[1], { id: 'claude-code-2', name: 'Reviewer', tokenHash: hash(issued.token), read: 'overview', access: { preset: 'view', exclude: [notes] } });
  assert.throws(() => settings.updateClient(issued.id, { exclude: ['relative'] }), /invalid/);
  assert.throws(() => settings.updateClient(issued.id, { preset: 'delegate' }), /invalid/);
  assert.throws(() => settings.addClient('', 'view'), /invalid/);
  const rotated = settings.rotate(issued.id).issued.token;
  assert.notEqual(rotated, issued.token);
  assert.equal(json().clients[1].tokenHash, hash(rotated));
  settings.removeClient(issued.id);
  assert.deepEqual(json().clients.map(c => c.id), ['claude-code']);
  assert.throws(() => settings.removeClient(issued.id), /missing/);
});

test('Settings counts what each permission of a client lets it see', t => {
  const { settings, sessions, file } = setup(t);
  sessions.handleCodex('a', { threadId: 'one', state: 'waiting', pending: [{ kind: 'question' }] }, 'owner');
  sessions.handleCodex('a', { threadId: 'two', state: 'working' }, 'owner');
  sessions.handleCodex('c', { threadId: 'three', state: 'working' }, 'owner');
  const scope = (folder, alias, ...actions) => ({ folder, alias, actions, conversations: '*' });
  fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [{ id: 'manual', tokenHash: hash('ef'.repeat(32)), workspaces: [
    scope(repo, 'app', 'list_conversations', 'send_message'), scope(linked, 'linked', 'list_workspaces'),
    scope(notes, 'notes', 'list_conversations'),
  ] }] }));
  assert.deepEqual(settings.status().clients[0].visible, { repositories: 1, workspaces: 1, conversations: 3, waiting: 1, tools: 3 });
});

test('entries made by hand keep their scopes, and an unreadable file is never overwritten', t => {
  const { settings, file, json } = setup(t);
  const scopes = [{ folder: repo, alias: 'app', actions: ['list_workspaces', 'list_conversations'], conversations: ['claude:abc'] }];
  fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [{ id: 'manual', tokenHash: hash('ef'.repeat(32)), workspaces: scopes }] }));
  const [client] = settings.status().clients;
  assert.equal(client.managed, true);
  assert.equal(client.visible.workspaces, 1);
  assert.throws(() => settings.updateClient('manual', { preset: 'send' }), /managed/);
  settings.updateClient('manual', { name: 'Script' });
  assert.deepEqual(json().clients[0].workspaces, scopes);
  assert.equal(json().enabled, undefined);
  fs.writeFileSync(file, '{"port": 4000, "clients": [], "extra": 1}');
  assert.equal(settings.status().state, 'invalid');
  assert.throws(() => settings.setEnabled(true), /invalid/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"port": 4000, "clients": [], "extra": 1}');
});

test('the port must be free of the control port and in the user range', t => {
  const { settings, json } = setup(t, { controlPort: 50000 });
  assert.throws(() => settings.setPort(50000), /port/);
  assert.throws(() => settings.setPort(80), /port/);
  assert.throws(() => settings.setPort(70000), /port/);
  settings.setPort(48800);
  assert.equal(json().port, 48800);
  assert.equal(json().enabled, false);
});

test('status says when the listener needs a restart or lost its port', t => {
  let listener = null;
  const { settings } = setup(t, { listener: () => listener });
  settings.setEnabled(true);
  assert.equal(settings.status().state, 'restart');
  listener = { port: defaultPort, state: 'failed', code: 'EADDRINUSE' };
  assert.equal(settings.status().state, 'port-in-use');
  listener = { port: defaultPort, state: 'listening', code: null };
  assert.equal(settings.status().state, 'listening');
  settings.setPort(48800);
  assert.equal(settings.status().state, 'restart');
  settings.setEnabled(false);
  assert.equal(settings.status().state, 'off');
});

test('the connection test checks a token the way a client would, and never sends', async t => {
  const tabs = openTabs();
  const sessions = new ConversationStore({ now: () => 42 });
  const file = path.join(tempDir(t), 'local-mcp.json');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  let server;
  const settings = new LocalMcpSettings({ file, tabs, discover: discovery(tabs, sessions), listener: () => listenerStatus(server) });
  settings.setPort(port);
  settings.setEnabled(true);
  const { token } = settings.addClient('Claude Code', 'view').issued;
  assert.equal((await settings.test('claude-code')).result, 'restart');
  // With what the app gives it, so that the count without a token is the one a client gets.
  const hosts = { list: () => ({ total: 0, last: 0, items: [] }), check() {} };
  server = startLocalMcp(file, null, tabs, sessions, { hooks: {}, changed() {}, destinations: { hosts, recording: () => false } });
  t.after(() => server.close());
  await once(server, 'listening');
  assert.deepEqual(await settings.test('claude-code', token), {
    result: 'ok', authenticated: true, tools: 3, workspaces: 3, repositories: 1, conversations: 0, waiting: 0,
  });
  assert.deepEqual(await settings.test('claude-code'), {
    result: 'ok', authenticated: false, tools: 3, workspaces: 3, repositories: 1, conversations: 0, waiting: 0,
  });
  assert.equal((await settings.test('claude-code', 'Bearer ' + token)).result, 'ok');
  assert.equal((await settings.test('claude-code', 'ab'.repeat(32))).result, 'wrong-token');
  settings.updateClient('claude-code', { read: 'recent' });
  const turn = { session_id: 'review', prompt_id: 'one', cwd: repo };
  sessions.handle('a', { ...turn, hook_event_name: 'UserPromptSubmit', prompt: 'private prompt' }, '12');
  sessions.handle('a', { ...turn, hook_event_name: 'Stop', last_assistant_message: 'private reply' }, '12');
  assert.deepEqual(await settings.test('claude-code', token), {
    result: 'ok', authenticated: true, tools: 4, workspaces: 3, repositories: 1, conversations: 1, waiting: 0,
  });
  assert.equal(sessions.recentExchange('a', 'review', repo).response.text, 'private reply');
  // A revoked token fails at once, without a restart.
  settings.rotate('claude-code');
  assert.equal((await settings.test('claude-code', token)).result, 'wrong-token');
  settings.setEnabled(false);
  assert.equal((await settings.test('claude-code')).result, 'off');
  await new Promise(resolve => server.close(resolve));
  assert.deepEqual(sessions.recentExchange('a', 'review', repo), { status: 'unknown' });
});

test('a request with a wrong token looks up no excluded folder', async t => {
  const token = 'ab'.repeat(32);
  const dir = tempDir(t);
  const file = path.join(dir, 'local-mcp.json');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const save = exclude => fs.writeFileSync(file, JSON.stringify({ port, clients: [{ id: 'c', tokenHash: hash(token), access: { preset: 'view', exclude } }] }));
  save([]);
  const server = startLocalMcp(file, null, openTabs(), new ConversationStore());
  await once(server, 'listening');
  t.after(() => server.close());
  const excluded = path.join(dir, 'excluded');
  save([excluded]);
  const realpath = t.mock.method(fs.promises, 'realpath');
  const ask = async bearer => (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status;
  const lookups = () => realpath.mock.calls.filter(call => call.arguments[0] === excluded).length;
  assert.deepEqual([await ask('0'.repeat(64)), lookups()], [401, 0]);
  assert.deepEqual([await ask(token), lookups()], [200, 1]);
});

test('the first request after an edit by hand sees no excluded tab, however the path is spelled', async t => {
  const token = 'ab'.repeat(32);
  const dir = fs.realpathSync.native(tempDir(t));
  const [secret, api, alias, other, stuck] = ['secret', 'api', 'alias', 'other', 'stuck'].map(name => path.join(dir, name));
  for (const folder of [secret, api]) fs.mkdirSync(folder);
  for (const link of [alias, other]) fs.symlinkSync(secret, link, 'junction');
  const tabs = new Map([secret, api].map(folder => [folder, { id: folder, folder, repo: folder, root: folder, server: 'running' }]));
  const file = path.join(dir, 'local-mcp.json');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const save = exclude => fs.writeFileSync(file, JSON.stringify({ port, clients: [{ id: 'c', tokenHash: hash(token), access: { preset: 'view', exclude } }] }));
  save([]);
  const hooks = {};
  const server = startLocalMcp(file, null, tabs, new ConversationStore(), { hooks, changed() {} });
  await once(server, 'listening');
  t.after(() => server.close());
  const list = async () => {
    const reply = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_workspaces' } }) });
    return JSON.parse((await reply.json()).result.content[0].text).map(item => item.alias);
  };
  assert.deepEqual(await list(), ['api', 'secret']);
  save([alias]);
  assert.deepEqual(await list(), ['api']);
  // Delivery waits for the lookup as well before it sends.
  save([]);
  assert.deepEqual(await list(), ['api', 'secret']);
  save([other]);
  await hooks.delivery.settled();
  assert.deepEqual(hooks.delivery.read().clients[0].workspaces.map(scope => scope.alias), ['api']);
  // With no answer for the path, a request sees nothing, while a report on its way is not withdrawn.
  const { realpath } = fs.promises;
  t.mock.method(fs.promises, 'realpath', folder => folder === stuck ? new Promise(() => {}) : realpath(folder));
  save([alias, stuck]);
  assert.deepEqual(await list(), []);
  assert.deepEqual(hooks.delivery.read().clients[0].workspaces.map(scope => scope.alias), ['api']);
});

test('a second listener on a taken port reports the port in use', async t => {
  const tabs = openTabs();
  const sessions = new ConversationStore({ now: () => 42 });
  const taken = http.createServer().listen(0, '127.0.0.1');
  await once(taken, 'listening');
  t.after(() => taken.close());
  const file = path.join(tempDir(t), 'local-mcp.json');
  fs.writeFileSync(file, JSON.stringify({ enabled: true, port: taken.address().port, clients: [] }));
  const logged = t.mock.method(console, 'error', () => {});
  const server = startLocalMcp(file, null, tabs, sessions);
  await once(server, 'error');
  assert.deepEqual(listenerStatus(server), { port: taken.address().port, state: 'failed', code: 'EADDRINUSE' });
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(startLocalMcp(file.replace('local-mcp', 'none'), null, tabs, sessions), undefined);
});

test('every tab gets a delivery key while the listener runs, even while local MCP is off', () => {
  const delivery = new Delivery({ read: () => null, port: 4000, discover: null });
  assert.match(delivery.prepare({ id: 'a', folder: notes }), /^[0-9a-f]{64}$/);
});

test('a folder is outside Git only when Git says so, not when Git fails', async () => {
  const { repositoryOf } = require('../src/repos/worktrees');
  const fail = stderr => async () => { throw Object.assign(new Error('failed'), { stderr }); };
  assert.deepEqual(await repositoryOf(notes, { git: fail('fatal: not a git repository (or any of the parent directories): .git\n') }), { repo: null, outside: true });
  assert.deepEqual(await repositoryOf(notes, { git: fail('') }), { repo: null, outside: false });
  assert.deepEqual(await repositoryOf(linked, { git: async () => path.join(repo, '.git') + '\n' }), { repo, outside: false });
});

test('Settings offers known repositories, open folders and past exclusions to exclude', async () => {
  const gone = path.join(root, 'gone');
  const targets = await exclusionTargets([{ path: repo, git: true }, { path: path.join(root, 'plain') }], openTabs(), [gone]);
  assert.deepEqual(targets.map(({ name, kind, open }) => [name, kind, open]), [
    ['app', 'repository', 2], ['gone', 'other', 0], ['notes', 'folder', 1],
  ]);
});

test('client setup puts the endpoint and token where each client reads them', () => {
  const url = 'http://127.0.0.1:48741/mcp';
  // As the page gets it: each agent's own form, with a place for the token.
  const setup = agent => mcpSetup(PROVIDERS[agent].mcp.setup.text(url, '{token}'), url, 'TOKEN');
  assert.deepEqual(JSON.parse(setup('claude')), { worktabs: { type: 'http', url, headers: { Authorization: 'Bearer TOKEN' } } });
  assert.equal(setup('codex'), `[mcp_servers.worktabs]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer TOKEN" }`);
  assert.equal(mcpSetup(undefined, url, 'TOKEN'), `URL: ${url}\nAuthorization: Bearer TOKEN`);
});

test('settings preserve old read levels and change them independently of actions', t => {
  const { file, settings, json } = setup(t);
  const access = { preset: 'send', exclude: [repo] };
  fs.writeFileSync(file, JSON.stringify({ port: 4000, agents: { codex: { enabled: false, access } },
    clients: [{ id: 'old', access, tokenHash: hash('ab'.repeat(32)) }] }));
  settings.setAgent('codex', { enabled: true });
  settings.updateClient('old', { preset: 'view' });
  assert.equal(settings.status().agents.codex.read, 'status');
  assert.equal(settings.status().clients[0].read, 'status');
  settings.updateClient('old', { read: 'recent' });
  assert.deepEqual(json().clients[0].access, { ...access, preset: 'view' });
  assert.equal(settings.status().clients[0].visible.tools, 4);
  settings.setAgent('codex', { read: 'overview' });
  assert.deepEqual(json().agents.codex.access, access);
  assert.throws(() => settings.setAgent('codex', { read: 'all' }), /invalid/);
  assert.throws(() => settings.updateClient('old', { read: 'history' }), /invalid/);
  assert.equal(settings.status().clients[0].read, 'recent');
});
