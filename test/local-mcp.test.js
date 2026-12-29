const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { ClaudeObserver } = require('../src/conversations/claude-observer');
const { CodexObserver } = require('../src/codex/codex-events');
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
  server.once('listening', () => server.once('close', sessions.trackExchanges()));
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

test('overview uses saved titles and prompt times, without prompt fallbacks or waking tabs', async t => {
  const { sessions, tabs, save, list, request } = await fixture(t);
  tabs.set('tab', { id: 'tab', folder, branch: 'feat/overview', server: 'sleeping',
    get view() { throw Error('unexpected wake'); } });
  sessions.restoreHistory('tab', [
    { agent: 'claude', sessionId: 'first', aiTitle: 'Check retry', lastPromptAt: 12, cwd: folder, singleFolder: true, verifiedTitle: true },
    { agent: 'codex', threadId: 'second', prompt: 'private prompt' },
  ]);
  for (const row of await list()) {
    for (const key of ['title', 'branch', 'lastPromptAt', 'isCaller']) assert.ok(!(key in row));
  }
  // Status updates can omit cwd without replacing a known folder.
  sessions.handle('tab', { session_id: 'first', hook_event_name: 'Notification' });
  const manual = { ...client, parent: { workspace: 'api', conversation: 'claude:first' } };
  save([{ ...manual, read: 'overview' }]);
  const rows = await list();
  assert.deepEqual(rows.map(r => [r.title, r.branch, r.lastPromptAt, r.isCaller]), [
    ['Check retry', 'feat/overview', 12, null], [null, 'feat/overview', null, null],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /private prompt|first|second/);
  const params = { name: 'get_recent_exchange', arguments: { id: rows[0].id } };
  assert.equal((await request({ ...call, params })).body.error.code, -32602);
  save([{ ...manual, read: 'recent' }]);
  assert.deepEqual(JSON.parse((await request({ ...call, params })).body.result.content[0].text), { status: 'unknown' });
  save([{ ...manual, read: 'everything' }]);
  assert.equal((await request(call)).status, 401);
});

test('recent exchanges honor live grants and never pair a previous answer with a new request', async t => {
  const { sessions, tabs, save, list, request } = await fixture(t);
  const grant = { ...client, read: 'recent' };
  save([grant]);
  const { tools } = (await request({ ...call, method: 'tools/list' })).body.result;
  assert.deepEqual(tools.map(t => [t.name, t.annotations.readOnlyHint]), [
    ['list_workspaces', true], ['list_conversations', true], ['get_recent_exchange', true],
  ]);
  const ask = args => request({ ...call, params: { name: 'get_recent_exchange', arguments: args } });
  const read = async id => JSON.parse((await ask({ id })).body.result.content[0].text);
  const send = (hook_event_name, prompt_id, fields = {}) => sessions.handle('tab',
    { session_id: 'thread', hook_event_name, prompt_id, cwd: folder, ...fields }, '11');
  send('UserPromptSubmit', 'one', { prompt: 'private question' });
  send('Stop', 'one', { last_assistant_message: 'private reply' });
  const rows = await list();
  const { id } = rows[0];
  assert.doesNotMatch(JSON.stringify([rows, sessions.history('tab'), sessions.snapshot()]), /private question|private reply/);
  assert.deepEqual(await read(id), { status: 'answered', lastPromptAt: 42,
    prompt: { text: 'private question', truncated: false }, response: { text: 'private reply', truncated: false } });
  for (const args of [{ id: 'thread' }, { id, offset: 1 }, { id, history: true }, {}]) {
    assert.equal((await ask(args)).body.error.code, -32602);
  }
  send('UserPromptSubmit', 'two', { prompt: 'follow up' });
  send('Stop', 'one', { last_assistant_message: 'stale' });
  send('SubagentStop', 'two', { agent_id: 'child', last_assistant_message: 'child' });
  assert.deepEqual(await read(id), { status: 'pending', lastPromptAt: 43,
    prompt: { text: 'follow up', truncated: false }, response: null });
  send('Stop', 'two', { last_assistant_message: 'result' });
  sessions.clearTab('tab', { keepRows: true });
  tabs.get('tab').server = 'sleeping';
  assert.equal((await read(id)).response.text, 'result');
  save([{ ...grant, workspaces: [{ ...scope, conversations: ['codex:thread'] }] }]);
  assert.deepEqual(await read(id), { status: 'unavailable' });
  save([{ ...grant, workspaces: [{ ...scope, actions: ['list_workspaces'] }] }]);
  assert.equal((await ask({ id })).body.error.code, -32602);
  save([grant]);
  sessions.archive('tab', 'thread');
  assert.deepEqual(await read(id), { status: 'unavailable' });
});

test('recent Codex text comes from live messages and final replies, ignoring previews and commentary', async t => {
  const { sessions, save, list, request } = await fixture(t);
  save([{ ...client, read: 'recent' }]);
  const observer = new CodexObserver(event => sessions.handleCodex('tab', event, '12'), null, true);
  const send = (method, params) => observer.server({ method, params: { threadId: 'thread', ...params } });
  send('thread/started', { thread: { id: 'thread', cwd: folder, status: { type: 'idle' }, preview: 'private preview' } });
  const [row] = await list();
  const read = async () => JSON.parse((await request({ ...call,
    params: { name: 'get_recent_exchange', arguments: { id: row.id } } })).body.result.content[0].text);
  assert.equal(row.title, null);
  assert.deepEqual(await read(), { status: 'unknown' });
  const start = id => send('turn/started', { turn: { id } });
  const submit = (turnId, id, text) => send('item/started', { turnId, item: {
    id, type: 'userMessage', content: [{ type: 'text', text }] } });
  const answer = (turnId, text, phase) => send('item/completed', { turnId, item: { type: 'agentMessage', text, phase } });
  const end = id => send('turn/completed', { turn: { id, status: 'completed' } });
  start('one');
  submit('one', 'u1', 'P'.repeat(20000));
  answer('one', 'secret step', 'commentary');
  assert.equal((await read()).response, null);
  answer('one', 'R'.repeat(20000), 'final_answer');
  end('one');
  assert.deepEqual(await read(), { status: 'answered', lastPromptAt: 42,
    prompt: { text: 'P'.repeat(16384), truncated: true }, response: { text: 'R'.repeat(16384), truncated: true } });
  assert.doesNotMatch(JSON.stringify([await list(), sessions.history('tab')]), /private preview|secret step|PPPP|RRRR/);
  start('two');
  assert.deepEqual(await read(), { status: 'pending' });
  submit('two', 'u2', 'earlier');
  answer('two', 'old answer', 'final_answer');
  submit('two', 'u3', 'steer');
  answer('two', 'secret step', 'commentary');
  end('two');
  assert.deepEqual(await read(), { status: 'unknown', lastPromptAt: 44, prompt: { text: 'steer', truncated: false }, response: null });
});

for (const agent of ['claude', 'codex']) {
  test(agent + ' recent reads require one granted folder throughout the exchange', async t => {
    const { sessions, save, list, request } = await fixture(t);
    save([{ ...client, read: 'recent' }]);
    const other = path.join(folder, 'excluded');
    const send = (event, turn, cwd) => {
      if (agent === 'claude') {
        sessions.handle('tab', { session_id: 'thread', prompt_id: turn, cwd, prompt: 'question',
          last_assistant_message: 'answer', hook_event_name: event }, '11');
      } else {
        sessions.handleCodex('tab', { threadId: 'thread', turnId: turn, cwd, conversation: true,
          ...(event === 'UserPromptSubmit' ? { state: 'working', started: true, submitted: true, prompt: 'question' }
            : event === 'Stop' ? { state: 'idle', outcome: 'completed', response: 'answer' }
              : { state: event === 'Notification' ? 'idle' : 'working' }) }, '11');
      }
    };
    send('UserPromptSubmit', 'outside', other);
    const [{ id }] = await list();
    const read = async () => JSON.parse((await request({ ...call,
      params: { name: 'get_recent_exchange', arguments: { id } } })).body.result.content[0].text);
    assert.deepEqual(await read(), { status: 'unavailable' });
    assert.equal((await list())[0].lastPromptAt, null);
    send('Stop', 'outside', folder);
    assert.deepEqual(await read(), { status: 'unknown' });
    assert.equal((await list())[0].lastPromptAt, null);

    send('UserPromptSubmit', 'roundtrip', folder);
    assert.equal((await read()).prompt.text, 'question');
    send('PreToolUse', 'roundtrip', other);
    assert.deepEqual(await read(), { status: 'unavailable' });
    send('Stop', 'roundtrip', folder);
    assert.deepEqual(await read(), { status: 'unknown' });

    send('UserPromptSubmit', 'missing', undefined);
    send('Stop', 'missing', folder);
    assert.deepEqual(await read(), { status: 'unknown' });
    send('UserPromptSubmit', 'unlocated', folder);
    send('Stop', 'unlocated', undefined);
    assert.deepEqual(await read(), { status: 'unknown' });

    send('UserPromptSubmit', 'inside', process.platform === 'win32'
      ? folder[0].toLowerCase() + folder.slice(1) : folder);
    send('Stop', 'inside', folder);
    assert.equal((await read()).response.text, 'answer');
    send('UserPromptSubmit', 'moved', folder);
    send('Stop', 'moved', other);
    assert.deepEqual(await read(), { status: 'unavailable' });
    send('Notification', undefined, folder);
    assert.deepEqual(await read(), { status: 'unknown' });
  });
}

test('a restored title and prompt time stay private after moving back to the granted folder', async t => {
  const { sessions, save, list } = await fixture(t);
  save([{ ...client, read: 'overview' }]);
  sessions.restoreHistory('tab', [
    { agent: 'codex', threadId: 'other', title: 'secret', cwd: path.dirname(folder), lastPromptAt: 10 },
    { agent: 'claude', sessionId: 'unknown', title: 'secret', lastPromptAt: 11 },
  ]);
  const overview = async () => (await list()).map(r => [r.title, r.lastPromptAt]);
  assert.deepEqual(await overview(), [[null, null], [null, null]]);
  sessions.handleCodex('tab', { threadId: 'other', cwd: folder, state: 'idle', loaded: true }, '12');
  sessions.handle('tab', { session_id: 'unknown', cwd: folder, hook_event_name: 'SessionStart', source: 'resume' }, '11');
  assert.deepEqual(await overview(), [[null, null], [null, null]]);
  const history = sessions.history('tab');
  assert.deepEqual(history.map(s => s.title), ['secret', 'secret']);
  sessions.clearTab('tab');
  sessions.restoreHistory('tab', JSON.parse(JSON.stringify(history)));
  assert.deepEqual(await overview(), [[null, null], [null, null]]);
});

test('only conversations observed in one folder share saved titles and prompt times after upgrade', async t => {
  const { sessions, save, list, request } = await fixture(t);
  save([{ ...client, read: 'recent' }]);
  // Legacy rows kept only the final folder, even after working elsewhere.
  sessions.restoreHistory('tab', [
    { agent: 'claude', sessionId: 'old', title: 'private Claude', cwd: folder, lastPromptAt: 10 },
    { agent: 'codex', threadId: 'old', title: 'private Codex', cwd: folder, lastPromptAt: 11 },
  ]);
  const overview = async () => (await list()).map(r => [r.title, r.lastPromptAt]);
  assert.deepEqual(await overview(), [[null, null], [null, null]]);
  assert.deepEqual(sessions.displayRows('tab').map(r => [r.title, r.lastPromptAt]),
    [['private Claude', 10], ['private Codex', 11]]);

  const submit = id => {
    sessions.handle('tab', { session_id: id, prompt_id: 'turn', hook_event_name: 'UserPromptSubmit',
      cwd: folder, prompt: 'Claude prompt' }, '11');
    sessions.handleCodex('tab', { threadId: id, turnId: 'turn', cwd: folder, state: 'working',
      started: true, submitted: true, prompt: 'Codex prompt' }, '12');
  };
  sessions.handle('tab', { session_id: 'new', hook_event_name: 'SessionStart', source: 'startup', cwd: folder }, '11');
  const observer = new CodexObserver(event => sessions.handleCodex('tab', event, '12'));
  observer.client({ id: 1, method: 'thread/start' });
  observer.server({ id: 1, result: { thread: { id: 'new', cwd: folder, name: 'Codex' } } });
  submit('new');
  sessions.updateTranscript(sessions.sessions.get('new'), [{ type: 'custom-title', customTitle: 'Claude' }]);
  for (let i = 0; i < 2; i++) {
    const history = JSON.parse(JSON.stringify(sessions.history('tab')));
    sessions.clearTab('tab');
    sessions.restoreHistory('tab', history);
    assert.deepEqual(await overview(), [[null, null], [null, null], ['Claude', 42], ['Codex', 42]]);
  }

  submit('old');
  const prompts = [];
  for (const { id } of (await list()).slice(0, 2)) {
    const { body } = await request({ ...call, params: { name: 'get_recent_exchange', arguments: { id } } });
    prompts.push(JSON.parse(body.result.content[0].text).prompt.text);
  }
  assert.deepEqual(prompts, ['Claude prompt', 'Codex prompt']);
  assert.deepEqual((await overview()).slice(0, 2), [[null, null], [null, null]]);
});

test('Claude transcript titles need an observed startup or the same verified saved title', async t => {
  const { sessions, save, list } = await fixture(t);
  save([{ ...client, read: 'overview' }]);
  const send = (id, event) => sessions.handle('tab', { session_id: id, cwd: folder, ...event }, id);
  const transcript = async (id, title) => {
    const data = Buffer.from(JSON.stringify({ type: 'custom-title', customTitle: title }) + '\n');
    const reader = new ClaudeObserver(sessions, { size: () => data.length, range: () => data });
    await reader.readTranscript(sessions.sessions.get(id));
  };
  const start = (id, source) => send(id, { hook_event_name: 'SessionStart', source, transcript_path: id });
  send('resumed', { hook_event_name: 'Notification' });
  start('resumed', 'resume');
  await transcript('resumed', 'imported');
  send('partial', { hook_event_name: 'UserPromptSubmit', transcript_path: 'partial' });
  await transcript('partial', 'unknown origin');
  start('new', 'startup');
  send('new', { hook_event_name: 'UserPromptSubmit' });
  await transcript('new', 'local');
  const overview = async () => (await list()).map(r => [r.title, r.lastPromptAt]);
  assert.deepEqual(sessions.displayRows('tab').map(r => r.title), ['imported', 'unknown origin', 'local']);
  assert.deepEqual(await overview(), [[null, null], [null, 42], ['local', 43]]);
  const saved = JSON.parse(JSON.stringify(sessions.history('tab')));
  sessions.clearTab('tab');
  sessions.restoreHistory('tab', saved);
  start('new', 'resume');
  await transcript('new', 'local');
  assert.deepEqual(await overview(), [[null, null], [null, 42], ['local', 42]]);
  await transcript('new', 'changed elsewhere');
  assert.deepEqual(await overview(), [[null, null], [null, 42], [null, 42]]);
});

test('Codex snapshots and early notifications cannot import titles through a resume or fork', async t => {
  const { sessions, save, list } = await fixture(t);
  save([{ ...client, read: 'overview' }]);
  const observer = new CodexObserver(event => sessions.handleCodex('tab', event, '12'));
  const load = (id, method, name) => {
    const thread = { id, cwd: folder, name, preview: 'private' };
    observer.client({ id, method, params: { threadId: id } });
    observer.server({ method: 'thread/started', params: { thread } });
    observer.server({ id, result: { thread } });
  };
  const titles = async () => (await list()).map(r => r.title);
  observer.server({ method: 'thread/status/changed', params: { threadId: 'old', status: { type: 'idle' } } });
  load('old', 'thread/resume', 'resumed');
  load('fork', 'thread/fork', 'forked');
  observer.server({ method: 'thread/started', params: { thread: { id: 'partial', cwd: folder, name: 'unknown', preview: 'p' } } });
  load('new', 'thread/start', 'local');
  assert.deepEqual(sessions.displayRows('tab').map(r => r.title), ['resumed', 'forked', 'unknown', 'local']);
  assert.deepEqual(await titles(), [null, null, null, 'local']);
  observer.server({ method: 'thread/name/updated', params: { threadId: 'new', threadName: 'new title' } });
  assert.deepEqual(await titles(), [null, null, null, 'new title']);
  const saved = JSON.parse(JSON.stringify(sessions.history('tab')));
  sessions.clearTab('tab');
  sessions.restoreHistory('tab', saved);
  load('new', 'thread/resume', 'new title');
  assert.deepEqual(await titles(), [null, null, null, 'new title']);
  load('new', 'thread/resume', 'changed elsewhere');
  assert.deepEqual(await titles(), [null, null, null, null]);
});
