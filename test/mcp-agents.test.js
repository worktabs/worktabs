// Settings → Local MCP → "Which agents can use Worktabs tools?": the tokens Worktabs gives the
// Claude Code and Codex processes it launches, end to end through the hook server and the
// listener.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { HookServer } = require('../src/conversations/hooks');
const { readGrants, inspectGrants, authenticate } = require('../src/mcp/grants');
const { expandGrants } = require('../src/mcp/access');
const { Assignments } = require('../src/mcp/assignments');
const { Delivery } = require('../src/mcp/delivery');
const { discovery } = require('../src/mcp/discovery');
const { LocalMcpSettings } = require('../src/mcp/settings');
const { startLocalMcp, listenerStatus } = require('../src/mcp/server');
const { AgentTokens, agentLauncher, callerOf, keyEnv, launchArgs, perTab, serverName, tokenEnv, withAgents } = require('../src/mcp/agent-tokens');

const root = path.resolve('work');
const repo = path.join(root, 'app');
const wsl = '\\\\wsl.localhost\\Ubuntu\\home\\me\\app';
const hash = (/** @type {string} */ token) => crypto.createHash('sha256').update(token).digest();

function openTabs() {
  return new Map([
    ['a', { id: 'a', folder: repo, repo, server: 'running' }],
    ['w', { id: 'w', folder: wsl, repo: wsl, server: 'running' }],
  ]);
}

async function freePort() {
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (probe.address());
  await new Promise(resolve => probe.close(resolve));
  return port;
}

/** @returns {Promise<{ status: number, body: any }>} */
function request(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: text }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

// What a wrapper does at launch: ask the hook server for its agent's token, with its key.
async function launch(hooks, agent, procId, tab = 'a', token = hooks.token, key = hooks.keys?.[agent]) {
  const reply = await request(new URL('/agent-token', hooks.url),
    { 'X-Wrapper-Token': token, 'X-Wrapper-Tab': tab, 'X-Wrapper-Proc': procId, 'X-Agent-Key': key || '' }, { agent });
  if (reply.status !== 200) return { status: reply.status };
  const [value, ...args] = reply.body.split('\n');
  return { status: reply.status, token: value, args };
}

async function release(hooks, agent, procId, tab = 'a', key = hooks.keys?.[agent]) {
  return (await request(new URL('/agent-token/release', hooks.url),
    { 'X-Wrapper-Token': hooks.token, 'X-Wrapper-Tab': tab, 'X-Wrapper-Proc': procId, 'X-Agent-Key': key || '' }, { agent })).status;
}

// What the agent then does with it: list the tools it may call.
async function call(port, token, name) {
  const reply = await request(`http://127.0.0.1:${port}/mcp`, { Authorization: 'Bearer ' + token },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name } });
  return reply.status === 200 ? JSON.parse(JSON.parse(reply.body).result.content[0].text) : reply.status;
}

async function tools(port, token) {
  const reply = await request(`http://127.0.0.1:${port}/mcp`, { Authorization: 'Bearer ' + token },
    { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  return reply.status === 200 ? JSON.parse(reply.body).result.tools.map(tool => tool.name).sort() : reply.status;
}

async function setup(t) {
  const tabs = openTabs();
  const sessions = new ConversationStore({ now: () => 42 });
  const file = path.join(tempDir(t), 'local-mcp.json');
  const port = await freePort();
  const tokens = new AgentTokens();
  let server;
  const listener = () => listenerStatus(server);
  const settings = new LocalMcpSettings({ file, tabs, discover: discovery(tabs, sessions), listener, tokens });
  settings.setPort(port);
  settings.setEnabled(true);
  const hooks = new HookServer();
  await hooks.listen();
  t.after(() => hooks.close());
  const localTab = tabId => tabId === 'a';
  hooks.agentTokens = agentLauncher({ tokens, read: () => readGrants(file), listener, localTab });
  // What the tab's environment gives each wrapper.
  hooks.keys = tokens.keys;
  const start = async () => {
    // A runtime, so that the listener offers send_message as the app's does.
    server = startLocalMcp(file, null, tabs, sessions, { hooks: {}, changed: () => {} }, tokens);
    t.after(() => server.close());
    await once(server, 'listening');
  };
  return { file, port, tokens, settings, hooks, start, sessions, json: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('an agent is saved with its access and no token, and the file is checked like the rest', t => {
  const file = path.join(tempDir(t), 'local-mcp.json');
  const write = agents => {
    fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [], agents }));
    return inspectGrants(file).status;
  };
  assert.equal(write({ claude: { enabled: true, access: { preset: 'send', exclude: [repo] } } }), 'ok');
  assert.equal(write({ codex: { enabled: false, access: { preset: 'view', exclude: [] } } }), 'ok');
  assert.equal(write({}), 'ok');
  assert.equal(write({ gemini: { enabled: true, access: { preset: 'view', exclude: [] } } }), 'invalid');
  assert.equal(write({ claude: { enabled: 'yes', access: { preset: 'view', exclude: [] } } }), 'invalid');
  // Only Claude Code may delegate: Worktabs knows which conversation its process runs.
  assert.equal(write({ claude: { enabled: true, access: { preset: 'delegate', exclude: [] } } }), 'ok');
  assert.equal(write({ codex: { enabled: true, access: { preset: 'delegate', exclude: [] } } }), 'invalid');
  fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [{ id: 'tool', tokenHash: 'ab'.repeat(32), access: { preset: 'delegate', exclude: [] } }] }));
  assert.equal(inspectGrants(file).status, 'invalid');
  assert.equal(write({ claude: { enabled: true, access: { preset: 'view', exclude: [] }, tokenHash: 'ab'.repeat(32) } }), 'invalid');
  assert.equal(write([]), 'invalid');
});

test('the wrappers are told to name the token by variable, never to pass it', () => {
  const url = 'http://127.0.0.1:48741/mcp';
  const [claude] = launchArgs('claude', url);
  assert.match(claude, /^--mcp-config=/);
  assert.deepEqual(JSON.parse(claude.slice('--mcp-config='.length)), { mcpServers: { [serverName]: {
    type: 'http', url, headers: { Authorization: 'Bearer ${' + tokenEnv + '}' },
  } } });
  assert.deepEqual(launchArgs('codex', url), [
    '-c', `mcp_servers.${serverName}.url="${url}"`, '-c', `mcp_servers.${serverName}.bearer_token_env_var="${tokenEnv}"`,
  ]);
  // Not the name the setup help gives an entry made by hand, which these would replace.
  assert.notEqual(serverName, 'worktabs');
  // The wrappers run on their own and keep a copy of the name.
  assert.equal(require('../src/agents/mac-claude-wrap').TOKEN_ENV, tokenEnv);
  assert.equal(require('../src/codex/codex-wrap').TOKEN_ENV, tokenEnv);
  // And of the keys, so that both are removed from either agent's environment.
  assert.deepEqual(require('../src/agents/mac-claude-wrap').KEY_ENVS, [keyEnv.claude, keyEnv.codex]);
  assert.deepEqual(require('../src/codex/codex-wrap').KEY_ENVS, [keyEnv.claude, keyEnv.codex]);
  const cs = fs.readFileSync(path.join(__dirname, '..', 'native', 'ClaudeWrap.cs'), 'utf8');
  assert.match(cs, new RegExp(`const string KeyEnv = "${keyEnv.claude}";`));
  assert.match(cs, new RegExp(`KeyEnvs = \\{ KeyEnv, "${keyEnv.codex}" \\}`));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'native', 'ClaudeWrap.cs'), 'utf8'), new RegExp(`const string TokenEnv = "${tokenEnv}";`));
});

test('turning an agent on, off and on again: a token works only while it is on, and off drops it', async t => {
  const { port, settings, hooks, start, json } = await setup(t);
  // Nothing while the agent is off, nor while the listener is not there yet.
  assert.equal((await launch(hooks, 'claude', '100')).status, 204);
  settings.setAgent('claude', { enabled: true });
  assert.deepEqual(json().agents, { claude: { enabled: true, access: { preset: 'view', exclude: [] } } });
  assert.equal((await launch(hooks, 'claude', '100')).status, 204);
  await start();

  const first = await launch(hooks, 'claude', '100');
  assert.equal(first.status, 200);
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.args, launchArgs('claude', `http://127.0.0.1:${port}/mcp`));
  // Only a digest is kept, in memory: not in the file.
  assert.ok(!fs.readFileSync(settings.file, 'utf8').includes(first.token));
  assert.deepEqual(await tools(port, first.token), ['list_conversations', 'list_workspaces']);
  settings.setAgent('claude', { preset: 'send' });
  assert.deepEqual(await tools(port, first.token), ['list_conversations', 'list_workspaces', 'send_message']);
  assert.deepEqual(settings.status().agents.claude, { enabled: true, preset: 'send', exclude: [], connected: 1, earlier: 0 });

  settings.setAgent('claude', { enabled: false });
  assert.equal(await tools(port, first.token), 401);
  assert.equal(settings.status().agents.claude.connected, 0);
  // Off keeps the access for next time.
  assert.deepEqual(json().agents.claude, { enabled: false, access: { preset: 'send', exclude: [] } });

  settings.setAgent('claude', { enabled: true });
  // The dropped token stays dropped: the session has to start again.
  assert.equal(await tools(port, first.token), 401);
  const second = await launch(hooks, 'claude', '101');
  assert.deepEqual(await tools(port, second.token), ['list_conversations', 'list_workspaces', 'send_message']);
});

test('an agent with View and send lists the conversations it may send to', async t => {
  const { port, settings, hooks, start, sessions } = await setup(t);
  sessions.handleCodex('a', { threadId: 'visible', state: 'waiting', pending: [{ kind: 'question' }] }, 'other');
  settings.setAgent('codex', { enabled: true, preset: 'send' });
  await start();
  const codex = await launch(hooks, 'codex', '600');
  const rows = await call(port, codex.token, 'list_conversations');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].attention.state, 'waiting');
});

test('with both on, turning one off leaves the other working', async t => {
  const { port, settings, hooks, start } = await setup(t);
  settings.setAgent('claude', { enabled: true });
  settings.setAgent('codex', { enabled: true, preset: 'send' });
  await start();
  const claude = await launch(hooks, 'claude', '200');
  const codex = await launch(hooks, 'codex', '300');
  assert.deepEqual(codex.args, launchArgs('codex', `http://127.0.0.1:${port}/mcp`));
  assert.deepEqual(await tools(port, claude.token), ['list_conversations', 'list_workspaces']);
  assert.deepEqual(await tools(port, codex.token), ['list_conversations', 'list_workspaces', 'send_message']);

  settings.setAgent('claude', { enabled: false });
  assert.equal(await tools(port, claude.token), 401);
  assert.deepEqual(await tools(port, codex.token), ['list_conversations', 'list_workspaces', 'send_message']);
  // Turning local MCP off drops every token.
  settings.setEnabled(false);
  settings.setEnabled(true);
  assert.equal(await tools(port, codex.token), 401);
});

test('a token stops with its process or its tab, and goes only to the tabs Worktabs connects', async t => {
  const { port, settings, hooks, start, tokens } = await setup(t);
  settings.setAgent('claude', { enabled: true });
  await start();
  const one = await launch(hooks, 'claude', '400');
  const two = await launch(hooks, 'claude', '401');
  assert.equal(await release(hooks, 'claude', '400'), 204);
  assert.equal(await tools(port, one.token), 401);
  assert.deepEqual(await tools(port, two.token), ['list_conversations', 'list_workspaces']);
  // A release needs the agent's key as well.
  assert.equal(await release(hooks, 'claude', '401', 'a', tokens.keys.codex), 204);
  assert.deepEqual(await tools(port, two.token), ['list_conversations', 'list_workspaces']);
  tokens.dropTab('a');
  assert.equal(await tools(port, two.token), 401);

  // A WSL tab's agent cannot reach this listener (#415), and an unknown agent gets nothing.
  assert.equal((await launch(hooks, 'claude', '402', 'w')).status, 204);
  assert.equal((await launch(hooks, 'gemini', '403')).status, 204);
  assert.equal((await launch(hooks, 'claude', 'not-a-pid')).status, 204);
  // The hook server's own token is required, as for every route.
  assert.equal((await launch(hooks, 'claude', '404', 'a', 'wrong')).status, 404);
  // A token is not a client's: it cannot pass the connection test of one.
  const three = await launch(hooks, 'claude', '405');
  assert.equal((await settings.addClient('Script', 'view')).issued.id, 'script');
  assert.equal((await settings.test('script', three.token)).result, 'wrong-token');
});

test('a process gets a token only for the agent whose key it holds', async t => {
  const { port, settings, hooks, start, tokens } = await setup(t);
  // Codex may send; Claude Code is off. Every process in the tab has the hook token.
  settings.setAgent('codex', { enabled: true, preset: 'send' });
  await start();
  assert.equal((await launch(hooks, 'codex', '500', 'a', hooks.token, tokens.keys.claude)).status, 204);
  assert.equal((await launch(hooks, 'codex', '500', 'a', hooks.token, '')).status, 204);
  assert.equal((await launch(hooks, 'codex', '500', 'a', hooks.token, tokens.keys.codex.slice(1))).status, 204);
  assert.equal((await launch(hooks, 'claude', '500', 'a', hooks.token, tokens.keys.codex)).status, 204);
  const codex = await launch(hooks, 'codex', '500');
  assert.deepEqual(await tools(port, codex.token), ['list_conversations', 'list_workspaces', 'send_message']);
  assert.notEqual(tokens.keys.claude, tokens.keys.codex);
});

test('a tab holds a bounded number of tokens, dropping the oldest', () => {
  const tokens = new AgentTokens();
  const issued = Array.from({ length: perTab + 2 }, (_, n) => tokens.issue('claude', 'a', String(n)));
  assert.equal(tokens.holders('claude').length, perTab);
  assert.equal(tokens.match(hash(issued[0])), null);
  assert.equal(tokens.match(hash(issued[1])), null);
  assert.deepEqual(tokens.match(hash(issued.at(-1))), { agent: 'claude', tabId: 'a', procId: String(perTab + 1) });
  // A second launch of the same process replaces its token.
  const again = tokens.issue('claude', 'a', String(perTab + 1));
  assert.equal(tokens.match(hash(issued.at(-1))), null);
  assert.ok(tokens.match(hash(again)));
  // Another tab's tokens are kept.
  const other = tokens.issue('codex', 'b', '1');
  tokens.dropTab('a');
  assert.ok(tokens.match(hash(other)));
});

test('Settings says which sessions have access and which started before', t => {
  const tabs = openTabs();
  const file = path.join(tempDir(t), 'local-mcp.json');
  const tokens = new AgentTokens();
  const procs = [{ agent: 'claude', tabId: 'a', procId: '1' }, { agent: 'claude', tabId: 'a', procId: '2' }, { agent: 'codex', tabId: 'a', procId: '3' }];
  const settings = new LocalMcpSettings({ file, tabs, discover: { conversations: () => [] }, listener: () => null, tokens, agentProcs: () => procs });
  settings.setEnabled(true);
  settings.setAgent('claude', { enabled: true });
  tokens.issue('claude', 'a', '2');
  assert.deepEqual(settings.status().agents.claude, { enabled: true, preset: 'view', exclude: [], connected: 1, earlier: 1 });
  assert.deepEqual(settings.status().agents.codex, { enabled: false, preset: 'view', exclude: [], connected: 0, earlier: 1 });
  assert.throws(() => settings.setAgent('gemini', { enabled: true }), /invalid/);
  assert.throws(() => settings.setAgent('codex', { preset: 'delegate' }), /invalid/);
  settings.setAgent('codex', { exclude: [repo, repo] });
  assert.deepEqual(readGrants(file).agents.codex, { enabled: false, access: { preset: 'view', exclude: [repo] } });
});

test('an agent client exists only while the agent is on, and never matches a client in the file', () => {
  const tokens = new AgentTokens();
  const config = { port: 4000, clients: [{ id: 'claude-code', tokenHash: 'ab'.repeat(32), access: { preset: 'view', exclude: [] } }],
    agents: { claude: { enabled: true, access: { preset: 'send', exclude: [] } }, codex: { enabled: false, access: { preset: 'view', exclude: [] } } } };
  const clients = withAgents(config, tokens).clients;
  assert.deepEqual(clients.map(c => c.id), ['claude-code', 'claude-code@worktabs']);
  assert.equal(clients[1].tokenHash, tokens.hashes.claude);
  assert.equal(withAgents(config, null), config);
  assert.equal(withAgents(null, tokens), null);
});

// A Claude Code turn as its hooks report it, from the process that runs it.
function claudeTurn(sessions, tab, folder, session, turn, proc, end = false) {
  sessions.handle(tab, { session_id: session, prompt_id: turn, hook_event_name: 'UserPromptSubmit', prompt: 'Work', cwd: folder }, proc);
  if (end) sessions.handle(tab, { session_id: session, prompt_id: turn, hook_event_name: 'Stop', last_assistant_message: 'Done', cwd: folder }, proc);
}

test('Claude Code with Delegate starts conversations from the one its process runs, and only from there', async t => {
  const { port, settings, hooks, start, sessions } = await setup(t);
  const assignments = ['cancel_assignment', 'create_worktree', 'list_conversations', 'list_workspaces', 'send_message', 'start_conversation'];
  settings.setAgent('claude', { enabled: true, preset: 'delegate' });
  await start();
  const { token } = await launch(hooks, 'claude', '100');
  // No conversation reported for the process yet: nothing to report back to.
  assert.deepEqual(await tools(port, token), ['list_conversations', 'list_workspaces', 'send_message']);
  claudeTurn(sessions, 'a', repo, 'boss', 'turn-1', '100');
  assert.deepEqual(await tools(port, token), assignments);
  // A process of another tab, or a conversation in an excluded folder, names no parent.
  const other = await launch(hooks, 'claude', '200');
  claudeTurn(sessions, 'w', wsl, 'away', 'turn-1', '200');
  assert.deepEqual(await tools(port, other.token), ['list_conversations', 'list_workspaces', 'send_message']);
  settings.setAgent('claude', { exclude: [repo] });
  assert.deepEqual(await tools(port, token), ['list_conversations', 'list_workspaces', 'send_message']);
  settings.setAgent('claude', { exclude: [] });
  // /clear moves the process to a new conversation, which becomes the parent.
  claudeTurn(sessions, 'a', repo, 'fresh', 'turn-2', '100');
  assert.equal(callerOf(sessions, openTabs(), { agent: 'claude', tabId: 'a', procId: '100' })?.conversation, 'claude:fresh');
  assert.equal(callerOf(sessions, openTabs(), { agent: 'codex', tabId: 'a', procId: '100' }), null);
  assert.equal(callerOf(sessions, openTabs(), { agent: 'claude', tabId: 'w', procId: '100' }), null);
});

// Assignments of a delegating Claude Code, whose conversation "boss" runs in process 100 of tab b.
function delegating(t) {
  const dir = tempDir(t);
  const folders = { boss: path.join(dir, 'boss'), kid: path.join(dir, 'kid') };
  for (const folder of Object.values(folders)) fs.mkdirSync(folder);
  const tabs = new Map([['b', { id: 'b', folder: folders.boss, server: 'running' }]]);
  const file = path.join(dir, 'local-mcp.json');
  fs.writeFileSync(file, JSON.stringify({ port: 4000, clients: [],
    agents: { claude: { enabled: true, access: { preset: 'delegate', exclude: [] } } } }));
  const tokens = new AgentTokens();
  const read = () => expandGrants(withAgents(readGrants(file), tokens), tabs);
  const sessions = new ConversationStore();
  const discover = discovery(tabs, sessions);
  const posted = [];
  // One panel, as Delivery binds a destination to the frame it inspected.
  const frame = {};
  const inbox = { session: 'boss' };
  const { EventEmitter } = require('node:events');
  const claude = Object.assign(new EventEmitter(), {
    get: (session, tabId, proc) => session === 'boss' && tabId === 'b' && proc === '100' ? inbox : null,
    post: async (inbox, text) => { posted.push([inbox, text]); },
    forget: () => {},
  });
  const delivery = new Delivery({ read, port: 4000, discover, changed: () => {}, claude, policy: async () => 'accept', inspect: async () => frame });
  // A posted report waits for its transcript record, which never comes here.
  t.after(() => delivery.clear('b'));
  const opened = [];
  const runtime = {
    providers: () => ['codex', 'claude'], tabId: folder => folder,
    open(folder, provider) {
      if (!tabs.has(folder)) tabs.set(folder, { id: folder, folder, provider, server: 'running' });
      return tabs.get(folder);
    },
    async first(tab, prompt) { opened.push({ tab, prompt }); return true; },
    refresh() {},
    async add(folder) { tabs.set(folder, { id: folder, folder, server: 'running' }); },
  };
  const router = new Assignments({ file: path.join(dir, 'mcp-assignments.json'), delivery, tabs, sessions, runtime });
  sessions.on('submitted', router.submitted.bind(router));
  sessions.on('assignment-end', (...end) => router.replies.capture(...end));
  const caller = holder => callerOf(sessions, tabs, holder);
  const clientOf = token => authenticate(read, 4000, 'Bearer ' + token, tokens, caller);
  const boss = tokens.issue('claude', 'b', '100');
  claudeTurn(sessions, 'b', folders.boss, 'boss', 'turn-1', '100');
  // What boss's next request authenticates as: the grant expands over the tabs open then.
  return { dir, folders, tabs, tokens, sessions, discover, router, opened, posted, clientOf, me: () => clientOf(boss) };
}

test('a Claude Code parent gets its child\'s report through its inbox, and another conversation cannot touch the assignment', async t => {
  const { dir, folders, tabs, tokens, sessions, discover, router, opened, posted, clientOf, me } = delegating(t);
  tabs.set(folders.kid, { id: folders.kid, folder: folders.kid, server: 'running' });
  const client = me();
  assert.equal(client.parent.conversation, 'claude:boss');
  const kid = [...discover.workspaces(client, 'start_conversation')].find(item => item.scope.folder === folders.kid).scope.alias;
  const call = { workspace: kid, provider: 'codex', message: 'Private prompt', requestId: 'job' };
  const begin = name => router.tools(client).find(tool => tool.name === name);
  const { assignment, status } = await begin('start_conversation').run(call);
  assert.equal(status, 'review_required');
  const { tab, prompt } = opened[0];
  sessions.handleCodex(tab.id, { cwd: tab.folder, threadId: 'kid', turnId: 'k1', state: 'working', started: true, submitted: true, prompt }, '51');
  assert.equal((await begin('start_conversation').run(call)).status, 'started');

  // Another Claude conversation shares the agent's client but owns none of this one's work.
  const stranger = clientOf(tokens.issue('claude', 'b', '300'));
  claudeTurn(sessions, 'b', folders.boss, 'stranger', 'turn-9', '300');
  const theirs = router.tools(clientOf(tokens.issue('claude', 'b', '300'))).find(tool => tool.name === 'cancel_assignment');
  assert.equal(stranger.parent, undefined);
  assert.equal(theirs.run({ requestId: 'job' }).status, 'unavailable');

  // A folder of the same name opening renames the child's workspace, not its assignment.
  tabs.set('twin', { id: 'twin', folder: path.join(dir, 'elsewhere', 'kid'), server: 'running' });
  assert.notEqual([...discover.workspaces(me(), 'list_workspaces')].find(item => item.tab.folder === folders.kid).workspace.alias, call.workspace);
  assert.equal((await router.tools(me()).find(tool => tool.name === 'start_conversation').run(call)).status, 'started');
  claudeTurn(sessions, 'b', folders.boss, 'boss', 'turn-1', '100', true);
  sessions.handleCodex(tab.id, { cwd: tab.folder, threadId: 'kid', turnId: 'k1', state: 'done', outcome: 'completed',
    report: 'Worktabs ' + assignment + ' result: all tests pass' }, '51');
  router.replies.schedule();
  for (let i = 0; i < 20 && !posted.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0][0], { session: 'boss' });
  assert.match(posted[0][1], new RegExp('Worktabs assignment ' + assignment + ' result: all tests pass'));
  // The ledger keeps digests: neither the parent's folder and conversation nor the assignment.
  const ledger = fs.readFileSync(path.join(dir, 'mcp-assignments.json'), 'utf8');
  for (const secret of ['boss', 'Private prompt']) assert.ok(!ledger.includes(secret), secret);
});

test('a delegating Claude Code creates the branch it names next to a granted repository, opens its tab and starts a child there', async t => {
  const { dir, tabs, discover, router, opened, me } = delegating(t);
  const repo = makeRepo(dir, 'api');
  // With an exclusion, a tab counts once its repository is known, which takes a moment for a new one.
  const file = path.join(dir, 'local-mcp.json');
  const grants = JSON.parse(fs.readFileSync(file, 'utf8'));
  grants.agents.claude.access.exclude = [path.join(dir, 'unrelated')];
  fs.writeFileSync(file, JSON.stringify(grants));
  tabs.get('b').outsideGit = true;
  tabs.set('r', { id: 'r', folder: repo, repo, server: 'running' });
  router.runtime.add = async folder => {
    const tab = { id: folder, folder, server: 'running' };
    tabs.set(folder, tab);
    await new Promise(resolve => setTimeout(resolve, 20));
    tab.repo = repo;
  };
  const tool = name => router.tools(me()).find(item => item.name === name);
  const alias = [...discover.workspaces(me(), 'create_worktree')].find(item => item.scope.folder === repo).scope.alias;
  // The arguments never take a path, and a branch name never an option.
  assert.equal(tool('create_worktree').valid({ requestId: 'x', repository: alias, branch: '-b' }), false);
  assert.equal(tool('create_worktree').valid({ requestId: 'x', repository: alias, branch: 'a', folder: dir }), false);
  const call = { requestId: 'job', repository: alias, branch: 'feat/export' };
  const created = await tool('create_worktree').run(call);
  const folder = path.join(dir, 'api-feat-export');
  assert.equal(created.status, 'created');
  assert.equal(created.alias, 'api-feat-export');
  assert.ok(created.workspace);
  assert.equal(git(folder, 'branch', '--show-current'), 'feat/export');
  assert.equal(tabs.get(folder).folder, folder);
  assert.deepEqual(await tool('create_worktree').run(call), created);
  assert.equal((await tool('create_worktree').run({ ...call, branch: 'feat/other' })).status, 'conflict');
  // A branch or folder that exists, or a name Git refuses, changes nothing.
  for (const branch of ['feat/export', 'main', 'bad..name']) {
    assert.equal((await tool('create_worktree').run({ requestId: branch.replace(/\W/g, ''), repository: alias, branch })).status, 'branch_unavailable', branch);
  }
  // Only from a repository's own folder, not from one of its worktrees.
  assert.equal((await tool('create_worktree').run({ requestId: 'nested', repository: created.alias, branch: 'nested' })).status, 'unavailable');
  const started = await tool('start_conversation').run({ requestId: 'child', workspace: created.alias, provider: 'codex', message: 'Export it.' });
  assert.equal(started.status, 'review_required');
  assert.equal(opened[0].tab.folder, folder);
  // A bounded number per turn of the parent.
  for (const n of [1, 2, 3, 4]) assert.equal((await tool('create_worktree').run({ requestId: 'n' + n, repository: alias, branch: 'n' + n })).status, 'created');
  assert.equal((await tool('create_worktree').run({ requestId: 'n5', repository: alias, branch: 'n5' })).status, 'limit');
  assert.equal(fs.existsSync(path.join(dir, 'api-n5')), false);
  const ledger = fs.readFileSync(path.join(dir, 'mcp-assignments.json'), 'utf8');
  // Aliases are kept as for any grant; the branch, folder and message are not.
  for (const secret of ['feat/export', folder.replace(/\\/g, '\\\\'), 'Export it']) assert.ok(!ledger.includes(secret), secret);
});
