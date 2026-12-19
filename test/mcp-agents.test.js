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
const { tempDir } = require('./support');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { HookServer } = require('../src/conversations/hooks');
const { readGrants, inspectGrants } = require('../src/mcp/grants');
const { discovery } = require('../src/mcp/discovery');
const { LocalMcpSettings } = require('../src/mcp/settings');
const { startLocalMcp, listenerStatus } = require('../src/mcp/server');
const { AgentTokens, agentLauncher, keyEnv, launchArgs, perTab, serverName, tokenEnv, withAgents } = require('../src/mcp/agent-tokens');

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
  assert.equal(write({ claude: { enabled: true, access: { preset: 'delegate', exclude: [] } } }), 'invalid');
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
