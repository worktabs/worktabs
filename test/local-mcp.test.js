const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { ConversationStore } = require('../src/conversations/conversation-store');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./support');
const { readGrants } = require('../src/mcp/grants');
const { discovery } = require('../src/mcp/discovery');
const { startLocalMcp, createMcpServer } = require('../src/mcp/server');

const token = 'ab'.repeat(32);
const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
const call = { jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'list_conversations' } };
const folder = path.resolve('private', 'project');
const scope = { folder, alias: 'api', actions: ['list_workspaces', 'list_conversations'], conversations: '*' };
const client = { id: 'parent', tokenHash, workspaces: [scope] };

async function fixture(t) {
  const file = path.join(tempDir(t), 'local-mcp.json');
  const tabs = new Map([['tab', { id: 'tab', folder, repo: folder, server: 'running' }]]);
  const sessions = new ConversationStore({ now: () => 42 });
  const server = createMcpServer(() => readGrants(file), discovery(tabs, sessions).tools);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  function save(clients) { fs.writeFileSync(file, JSON.stringify({ port, clients })); }
  save([client]);
  const request = (message, headers = {}, method = 'POST', path = '/mcp') => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, method, path,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => text += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: text && JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(typeof message === 'string' ? message : JSON.stringify(message));
  });

  const list = async (name = 'list_conversations', headers = {}) => {
    const { body } = await request({ ...call, params: { name } }, headers);
    return JSON.parse(body.result.content[0].text);
  };
  return { sessions, tabs, request, file, save, list, port };
}

test('MCP stays off by default and requires a separate bearer token and local host', async t => {
  const { request } = await fixture(t);
  for (const [headers, expected] of [
    [{ Authorization: '' }, 401], [{ Authorization: 'Bearer ' + '0'.repeat(64) }, 401],
    [{ Origin: 'null' }, 403], [{ Host: 'example.org' }, 403],
    [{ 'MCP-Protocol-Version': 'unknown' }, 400], [{ 'Content-Type': 'text/plain' }, 415],
  ]) assert.equal((await request(call, headers)).status, expected);
  assert.equal((await request('', {}, 'GET')).status, 405);
  assert.equal((await request(call, {}, 'POST', '/eval')).status, 404);
  assert.equal((await request('{')).status, 400);
  assert.equal((await request('a'.repeat(20000))).status, 413);
});

test('MCP advertises only granted read-only tools and rejects other operations', async t => {
  const { request } = await fixture(t);
  const rpc = async (method, params) => (await request({ ...call, method, params })).body;
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.id, 0);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal((await request({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual((await rpc('ping')).result, {});
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(tools.map(tool => tool.name), ['list_workspaces', 'list_conversations']);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal((await rpc('eval')).error.code, -32601);
  assert.equal((await rpc('tools/call', { name: 'toString' })).error.code, -32602);
  assert.equal((await rpc('tools/call', { ...call.params, arguments: { path: '/' } })).error.code, -32602);
  for (const invalid of [[], {}, { ...call, id: null }, { ...call, params: [] }, { ...call, result: '' }]) {
    assert.equal((await request(invalid)).body.error.code, -32600);
  }
  assert.equal((await rpc('initialize')).error.code, -32602);
});

test('a port conflict keeps the listener off and references change across runs', async t => {
  const { file, tabs, sessions, port, list } = await fixture(t);
  const first = (await list('list_workspaces'))[0];
  const tool = discovery(tabs, sessions).tools(client)[0];
  assert.notEqual(tool.run()[0].id, first.id);
  const app = startLocalMcp(file, 0, tabs, sessions);
  // The fixture already holds the configured port. A failed bind must
  // leave Worktabs running without falling back to another port.
  const log = t.mock.method(console, 'error', () => {});
  const [error] = await once(app, 'error');
  assert.equal(error.code, 'EADDRINUSE');
  assert.equal(app.listening, false);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(String(log.mock.calls[0].arguments), new RegExp(token + '|' + port));
});

test('MCP requires a separate port and fails closed on bad settings, revocation and removal', async t => {
  const { file, port, request, save } = await fixture(t);
  assert.equal(startLocalMcp(file, port, [], null), undefined);
  for (const clients of [[], [null], [client, client], [{ ...client, disabled: true }], [{ ...client, tokenHash: 'bad' }],
    [{ ...client, workspaces: [scope, scope] }], [{ ...client, workspaces: [{ ...scope, actions: ['admin'] }] }],
    [{ ...client, workspaces: [{ ...scope, conversations: ['wrong'] }] }]]) {
    save(clients);
    assert.equal((await request(call)).status, 401);
  }
  fs.writeFileSync(file, '{');
  assert.equal(startLocalMcp(file, 0, [], null), undefined);
  save([client]);
  assert.equal((await request(call)).status, 200);
  fs.unlinkSync(file);
  assert.equal((await request(call)).status, 401);
  assert.equal(startLocalMcp(file, 0, [], null), undefined);
});

test('a delayed body is authorized again after the client is revoked', async t => {
  const { file, port } = await fixture(t);
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Expect: '100-continue' } });
  const reply = once(req, 'response');
  req.flushHeaders();
  await once(req, 'continue');
  fs.unlinkSync(file);
  req.end(JSON.stringify(call));
  const [res] = await reply;
  res.resume();
  assert.equal(res.statusCode, 401);
});

test('same-name worktrees, WSL, plain folders and conversations stay inside each client grant', async t => {
  const { sessions, tabs, save, list, request } = await fixture(t);
  const other = path.resolve('other', 'project');
  const wsl = '//wsl.localhost/Ubuntu/home/Private';
  for (const [id, dir, repo] of [['outside', other, other], ['work', path.resolve('work'), folder], ['plain', wsl, null]]) {
    tabs.set(id, { id, folder: dir, repo, linkedWorktree: id === 'work', server: 'sleeping', get view() { throw Error('woke a tab'); } });
  }
  const second = 'de'.repeat(32);
  const headers = { Authorization: 'Bearer ' + second };
  save([{ ...client, workspaces: [
    { ...scope, conversations: ['codex:private-thread'] },
    { ...scope, folder: tabs.get('work').folder, alias: 'review', actions: ['list_workspaces'] },
    { ...scope, folder: wsl, alias: 'notes' },
  ] }, { id: 'other', tokenHash: crypto.createHash('sha256').update(second).digest('hex'),
    workspaces: [{ ...scope, actions: ['list_conversations'], conversations: ['claude:private'] }] }]);
  sessions.handle('outside', { session_id: 'other', hook_event_name: 'UserPromptSubmit' }, 'proc');
  sessions.handle('tab', { session_id: 'private', hook_event_name: 'PermissionRequest', tool_name: 'Bash' }, 'other');
  sessions.restoreHistory('plain', [{ agent: 'claude', sessionId: 'history' }, { agent: 'claude', sessionId: 'archived', archived: true }]);
  const event = { threadId: 'private-thread', state: 'waiting', conversation: true, title: 'private',
    turnId: 'secret', prompt: 'private', cwd: folder, pending: [{ id: 'private-query', kind: 'question' }] };
  sessions.handleCodex('tab', event, 'proc');
  sessions.handleCodex('tab', { ...event, threadId: 'unrelated' }, 'proc');
  const rows = await list();
  const spaces = await list('list_workspaces');
  assert.deepEqual(spaces.map(item => item.kind), ['repository', 'worktree', 'folder']);
  assert.equal(spaces[0].repository, spaces[1].repository);
  assert.equal(spaces[2].repository, null);
  assert.deepEqual(rows.map(item => item.alias), ['api', 'notes']);
  assert.equal(rows[0].workspace, spaces[0].id);
  assert.equal(rows[0].state, 'waiting');
  assert.equal(rows[0].attention.questions, 1);
  assert.equal(rows[1].connected, false);
  assert.doesNotMatch(JSON.stringify([rows, spaces]), /secret|private|Ubuntu|project|proc|history|threadId|turnId|token/i);
  const restricted = await list('list_conversations', headers);
  assert.equal(restricted.length, 1);
  assert.equal(restricted[0].provider, 'claude');
  assert.equal(restricted[0].attention.approvals, 1);
  assert.notEqual(restricted[0].workspace, rows[0].workspace);
  assert.equal((await request({ ...call, params: { name: 'list_workspaces' } }, headers)).body.error.code, -32602);
  tabs.delete('plain');
  assert.equal((await list()).length, 1);
  tabs.set('plain', { id: 'plain', folder: wsl, repo: null, server: 'sleeping' });
  assert.notEqual((await list())[1].id, rows[1].id);
});

test('parent attention includes a decision without exposing temporary or child rows', async t => {
  const { list, sessions } = await fixture(t);
  const emit = data => sessions.handleCodex('tab', { state: 'working', ...data }, 'p');
  emit({ threadId: 'private', state: 'done', outcome: 'completed', conversation: true });
  emit({ threadId: 'hidden', ephemeral: true });
  emit({ threadId: 'internal', conversation: false, state: 'idle' });
  emit({ threadId: 'child', subagent: true, parentThreadId: 'private', state: 'waiting', pending: [{ kind: 'approval' }] });
  const rows = await list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'idle');
  assert.equal(rows[0].outcome, 'completed');
  assert.equal(rows[0].attention.state, 'waiting');
  assert.equal(rows[0].attention.approvals, 1);
  assert.equal(rows[0].attention.children, 1);
  assert.equal(rows[0].id, (await list())[0].id);
  assert.doesNotMatch(JSON.stringify(rows), /private|hidden|internal|parentThreadId/);
});
