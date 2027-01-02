// A third agent in local MCP. One without a part in it (no `mcp` section) gets no key, token,
// grant, card, message or started conversation. One with a part is taken up everywhere without any
// shared module naming it, so the first cannot pass merely because nothing looks for a third.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { AGENT_NAMES } = require('../src/agents/agent-names');
const { AGENTS } = require('../src/agents/agents');
const { PROVIDERS, mcpAgents } = require('../src/agents/providers');
const { inspectGrants } = require('../src/mcp/grants');
const { expandGrants } = require('../src/mcp/access');
const { discovery } = require('../src/mcp/discovery');
const { Delivery } = require('../src/mcp/delivery');
const { Assignments } = require('../src/mcp/assignments');
const { LocalMcpSettings } = require('../src/mcp/settings');
const { AgentTokens, agentLauncher, agentProcs, callerOf, withAgents } = require('../src/mcp/agent-tokens');
const { tempDir } = require('./support');
const { addSampleAgent } = require('./support/sample-agent');

const conversations = { handle: () => {} };
const chat = { extensionId: 'sample.agent' };
const add = (id, rules) => {
  AGENT_NAMES[id] = { label: 'Sample', short: 'Sample' };
  AGENTS[id] = { id, ...AGENT_NAMES[id], extension: 'sample.agent', pack: [] };
  PROVIDERS[id] = /** @type {any} */ ({ conversations, chat, ...rules });
};
addSampleAgent(test);

// A folder that exists: a parent's report needs one to reach it.
const folder = __dirname;
const access = { preset: 'delegate', exclude: [] };
const tabs = new Map([['a', { id: 'a', folder, repo: folder, server: 'running' }]]);
const enabled = (agent) => ({ port: 4000, clients: [], agents: { [agent]: { enabled: true, access } } });

// A conversation of `agent`, idle and ready for a message if anything delivered to it.
function store(agent) {
  const row = { id: 'one', agent, cwd: folder, display: { state: 'done' } };
  const live = { owner: '1', turnId: 't', currentState: 'idle', pendingRequests: [], seq: 1 };
  return { procs: new Map([['1', 'one']]), sessions: new Map([['one', { ...live, provider: agent, tabId: 'a' }]]),
    displayRows: () => [row], identity: () => live };
}

test('it cannot be granted: a file that names it is invalid, and Settings does not offer it', (t) => {
  const file = path.join(tempDir(t), 'local-mcp.json');
  const status = (config) => {
    fs.writeFileSync(file, JSON.stringify(config));
    return inspectGrants(file).status;
  };
  const scope = { folder, alias: 'app', actions: ['list_conversations', 'start_conversation'], conversations: '*', providers: ['claude'] };
  const hand = (grant) => ({ port: 4000, clients: [{ id: 'c', tokenHash: 'ab'.repeat(32),
    parent: { workspace: 'app', conversation: 'claude:one' }, workspaces: [scope], ...grant }] });
  assert.equal(status(hand({})), 'ok');
  assert.equal(status(enabled('sample')), 'invalid');
  assert.equal(status(hand({ parent: { workspace: 'app', conversation: 'sample:one' } })), 'invalid');
  assert.equal(status(hand({ workspaces: [{ ...scope, providers: ['claude', 'sample'] }] })), 'invalid');
  assert.equal(status(hand({ workspaces: [{ ...scope, conversations: ['claude:one', 'sample:one'] }] })), 'invalid');
  const [client] = expandGrants({ port: 4000, clients: [{ id: 'c', access }] }, tabs).clients;
  assert.deepEqual(client.workspaces[0].providers, ['claude', 'codex', 'antigravity']);

  status({ port: 4000, clients: [] });
  const settings = new LocalMcpSettings({ file, tabs, discover: discovery(tabs, store('claude')), listener: () => null });
  const read = settings.status();
  assert.deepEqual(Object.keys(read.agents), ['claude', 'codex']);
  assert.deepEqual(Object.keys(settings.agentWords(read)), ['claude', 'codex', 'antigravity']);
  assert.throws(() => settings.setAgent('sample', { enabled: true }), /invalid/);
});

test('Antigravity can be listed or receive a draft but cannot act as an authenticated parent', t => {
  const file = path.join(tempDir(t), 'local-mcp.json');
  const status = config => {
    fs.writeFileSync(file, JSON.stringify(config));
    return inspectGrants(file).status;
  };
  const scope = { folder, alias: 'app', actions: ['list_conversations'], conversations: ['antigravity:one'] };
  const client = { id: 'c', tokenHash: 'ab'.repeat(32), workspaces: [scope] };
  assert.equal(status({ port: 4000, clients: [client] }), 'ok');
  const parent = { workspace: 'app', conversation: 'antigravity:one' };
  assert.equal(status({ port: 4000, clients: [{ ...client, parent }] }), 'invalid');
  assert.equal(status(enabled('antigravity')), 'invalid');
  const tokens = new AgentTokens();
  const launcher = agentLauncher({ tokens, read: () => enabled('antigravity'), listener: () => ({ port: 4000, state: 'listening' }), tabKind: () => 'local' });
  assert.equal(launcher.issue('antigravity', 'a', '1', tokens.keys.codex), null);
});

test('it gets no key, token or client, and none of its processes is counted', () => {
  const tokens = new AgentTokens();
  assert.deepEqual(Object.keys(tokens.keys), ['claude', 'codex']);
  assert.deepEqual(Object.keys(tokens.env()), ['WORKTABS_CLAUDE_MCP_KEY', 'WORKTABS_CODEX_MCP_KEY']);
  const launcher = agentLauncher({ tokens, read: () => enabled('sample'), listener: () => ({ port: 4000, state: 'listening' }), tabKind: () => 'local' });
  for (const key of [tokens.keys.claude, tokens.keys.codex, undefined]) assert.equal(launcher.issue('sample', 'a', '1', key), null);
  assert.deepEqual(withAgents(enabled('sample'), tokens).clients, []);
  assert.deepEqual(agentProcs(/** @type {any} */ ({ ...store('sample'), codexProcs: new Map() }), () => true), [{ agent: 'claude', tabId: 'a', procId: '1' }]);
  assert.equal(callerOf(store('sample'), tabs, { agent: 'sample', tabId: 'a', procId: '1' }), null);
  // Nor is its conversation one a Claude Code token speaks for.
  assert.equal(callerOf(store('sample'), tabs, { agent: 'claude', tabId: 'a', procId: '1' }), null);
});

const sender = { id: 'sender', tokenHash: 'cd'.repeat(32), workspaces: [
  { alias: 'app', folder, conversations: '*', actions: ['list_conversations', 'send_message'] }] };

function delivery(agent) {
  const sessions = store(agent);
  const result = new Delivery({ read: () => ({ port: 4000, clients: [sender] }), port: 4000, discover: discovery(tabs, sessions),
    changed() {}, inspect: async () => ({}), inboxes: new Map([['claude', { get: () => ({}) }]]), policy: async () => 'accept' });
  const [list] = result.discover.tools(sender, result);
  return { delivery: result, list, sessions };
}

test('it takes no message: its conversation has no destination, and a delivery to it is refused', async () => {
  // The same conversation of Claude Code does have one.
  assert.ok((await delivery('claude').list.run())[0].destination);
  const { delivery: router, list } = delivery('sample');
  const [row] = await list.run();
  assert.equal(row.provider, 'sample');
  assert.equal(row.destination, undefined);
  assert.equal(row.destinationUnavailable, 'unsupported');
  const target = router.find(sender, row.id);
  const entry = { hash: 'h', status: 'checking' };
  assert.deepEqual(await router.dispatch(entry, sender, { destination: 'x', message: 'm' }, target, {}), { status: 'unavailable' });
  assert.equal(router.inbox.size, 0);
});

test('no conversation of it is started, even for a client that names it', async (t) => {
  const { delivery: router, sessions } = delivery('claude');
  const scope = { alias: 'app', folder, conversations: '*', actions: ['list_conversations', 'start_conversation'], providers: ['claude', 'sample'] };
  const client = { ...sender, parent: { workspace: 'app', conversation: 'claude:one' }, workspaces: [scope] };
  router.read = () => ({ port: 4000, clients: [client] });
  const assignments = new Assignments({ file: path.join(tempDir(t), 'assignments.json'), delivery: router, tabs, sessions,
    runtime: { providers: () => ['claude', 'codex', 'sample'], tabId: () => 'a' } });
  const [start] = assignments.tools(client);
  const args = { requestId: 'r', workspace: 'app', provider: 'sample', message: 'Task' };
  assert.equal(start.valid(args), false);
  assert.deepEqual(await start.run(args), { status: 'unsupported_provider' });
  assert.equal(assignments.ledger.entries.size, 0);
});

test('one with a part in local MCP is taken up without being named', (t) => {
  add('other', { mcp: {
    keyEnv: 'WORKTABS_OTHER_MCP_KEY', client: 'other', launchArgs: ({ name, url }) => ['--mcp', name, url],
    caller: (sessions) => ({ id: 'one', session: sessions.sessions.get('one') }), processes: () => [['1', 'a']],
    settings: { allow: () => 'Allow', off: () => 'Off', earlier: (count) => `${count} earlier`, none: () => 'None' },
    setup: { where: () => 'Where', text: (url, token) => `${url} ${token}` },
  } });
  t.after(() => { delete PROVIDERS.other; delete AGENTS.other; delete AGENT_NAMES.other; });
  assert.deepEqual(mcpAgents(), ['claude', 'codex', 'other']);
  const file = path.join(tempDir(t), 'local-mcp.json');
  fs.writeFileSync(file, JSON.stringify(enabled('other')));
  assert.equal(inspectGrants(file).status, 'ok');
  const settings = new LocalMcpSettings({ file, tabs, discover: discovery(tabs, store('other')), listener: () => null });
  const words = settings.agentWords(settings.status()).other;
  assert.deepEqual(words, { allow: 'Allow', off: 'Off', earlier: '0 earlier', none: 'None', where: 'Where',
    setup: 'http://127.0.0.1:4000/mcp {token}' });
  const tokens = new AgentTokens();
  assert.equal(tokens.env().WORKTABS_OTHER_MCP_KEY, tokens.keys.other);
  const launcher = agentLauncher({ tokens, read: () => enabled('other'), listener: () => ({ port: 4000, state: 'listening' }), tabKind: () => 'local' });
  assert.equal(launcher.issue('other', 'a', '1', tokens.keys.claude), null);
  assert.equal(launcher.issue('other', 'a', '1', tokens.keys.other).args[0], '--mcp');
  assert.deepEqual(withAgents(enabled('other'), tokens).clients.map((client) => client.id), ['other@worktabs']);
  assert.equal(callerOf(store('other'), tabs, { agent: 'other', tabId: 'a', procId: '1' }).conversation, 'other:one');
  // Whatever its own rules say, a call stays with the token's tab, process and agent.
  for (const holder of [{ agent: 'other', tabId: 'a', procId: '2' }, { agent: 'other', tabId: 'b', procId: '1' }]) {
    assert.equal(callerOf(store('other'), new Map([...tabs, ['b', tabs.get('a')]]), holder), null);
  }
  assert.equal(callerOf(store('claude'), tabs, { agent: 'other', tabId: 'a', procId: '1' }), null);
});
