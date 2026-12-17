const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { CodexObserver } = require('../src/codex/codex-events');
const { jsonScanner } = require('../src/codex/codex-wrap');
const { createMcpServer } = require('../src/mcp/server');
const { discovery } = require('../src/mcp/discovery');

// Exercise real extension binaries with scripted model responses and a disposable
// home. Never connect this harness to an existing tab or inherit API credentials.
async function check(provider, binary) {
  assert(['codex', 'claude'].includes(provider), 'Specify codex or claude');
  assert(binary && path.isAbsolute(binary) && fs.statSync(binary).isFile(), 'Pass the absolute path to the extension binary');
  const sessions = new ConversationStore();
  const token = require('node:crypto').randomBytes(32).toString('hex');
  const tokenHash = require('node:crypto').createHash('sha256').update(token).digest('hex');
  const folder = path.resolve('fixture');
  const tabs = new Map([['test', { id: 'test', folder, repo: folder, server: 'running' }]]);
  const scope = { alias: 'visible-api', folder, actions: ['list_conversations'], conversations: ['codex:visible'] };
  const clients = [{ id: 'probe', tokenHash, workspaces: [scope] }];
  sessions.handleCodex('test', { threadId: 'visible', state: 'waiting', pending: [{ kind: 'question' }] }, 'test');
  sessions.handle('test', { session_id: 'excluded', hook_event_name: 'UserPromptSubmit' }, 'p');
  const mcp = createMcpServer(() => ({ port: mcp.address().port, clients }), discovery(tabs, sessions).tools);
  const requests = [];
  const model = http.createServer(async (req, res) => {
    const route = provider === 'codex' ? '/v1/responses' : '/v1/messages';
    if (req.url.split('?')[0] !== route) return res.writeHead(404).end();
    let raw = '';
    try {
      for await (const chunk of req) raw += chunk;
      requests.push(JSON.parse(raw));
    } catch { return res.writeHead(400).end(); }
    if (requests.length > 4) return res.writeHead(400).end();
    if (provider === 'codex') codexResponse(res, requests.length);
    else claudeResponse(res, requests.length, requests.at(-1).model);
    res.end();
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mcp-'));
  try {
    for (const server of [mcp, model]) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const env = { HOME: home, USERPROFILE: home };
    for (const key of ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'COMSPEC']) env[key] = process.env[key];
    const run = provider === 'codex' ? checkCodex : checkClaude;
    await run({ binary, env, sessions, token, mcp, model, home });
    assert.equal(requests.length, provider === 'codex' ? 4 : 2);
    if (provider === 'codex') {
      assert.match(JSON.stringify(requests[2].input), /test-handoff/);
      assert.doesNotMatch(JSON.stringify(requests[2].input), /user-follow-up/);
      assert.match(JSON.stringify(requests[3].input), /user-follow-up/);
    }
    const output = JSON.stringify(provider === 'codex' ? requests[1].input.at(-1) : requests[1].messages.at(-1));
    assert.match(output, /visible-api/);
    assert.match(output, /waiting/);
    assert.match(output, /questions[^0-9]*1/);
    assert.doesNotMatch(output, /working|excluded|threadId/);
    // Replay one read with the same disposable credential after removal.
    clients.length = 0;
    const response = await fetch('http://127.0.0.1:' + mcp.address().port + '/mcp', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_conversations' } }),
    });
    assert.equal(response.status, 401);
    console.log('PASS', provider, 'received only the granted waiting conversation. Revoked read rejected.');
  } finally {
    for (const server of [mcp, model]) {
      server.close();
      server.closeAllConnections();
    }
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

function codexResponse(res, count) {
  const id = 'resp_' + count;
  const text = count === 1 ? null : 'listed';
  const item = !text ? {
    id: 'fc_' + id, type: 'function_call', namespace: 'mcp__worktabs',
    name: 'list_conversations',
    call_id: 'call_' + id, arguments: '{}',
  } : { id: 'msg_' + id, type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text }] };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  function emit(type, data) {
    res.write('data: ' + JSON.stringify({ type, ...data }) + '\n\n');
  }
  emit('response.created', { response: { id, status: 'in_progress' } });
  emit('response.output_item.added', { item: { ...item, content: [] } });
  if (text) emit('response.output_text.delta', { delta: text });
  emit('response.output_item.done', { item });
  emit('response.completed', { response: { id, status: 'completed', output: [item] } });
}

async function checkCodex({ binary, env, sessions, token, mcp, model, home }) {
  const messages = new EventEmitter();
  const observer = new CodexObserver(event => sessions.handleCodex('test', event, 'app'));
  const results = new Map();
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model = "gpt-5.4"',
    'model_provider = "fixture"',
    '[model_providers.fixture]',
    'name = "fixture"',
    'wire_api = "responses"',
    'base_url = "http://127.0.0.1:' + model.address().port + '/v1"',
    '[mcp_servers.worktabs]',
    'url = "http://127.0.0.1:' + mcp.address().port + '/mcp"',
    'http_headers = { Authorization = "Bearer ' + token + '" }',
    'default_tools_approval_mode = "approve"',
  ].join('\n'), { mode: 0o600 });
  env.CODEX_HOME = home;
  const child = spawn(binary, ['app-server'], { cwd: home, windowsHide: true, env });
  const { createDelivery } = require('../src/codex/codex-delivery');
  const delivery = createDelivery(observer, line => child.stdin.write(line),
    (id, status, turn) => messages.emit('receipt', { id, status, turn }));
  const exited = new Promise(resolve => child.once('close', resolve));
  child.on('error', error => console.error(error.message));
  const timeout = setTimeout(() => child.kill(), 25000);
  child.stdin.on('error', () => child.kill());
  child.stdout.on('data', jsonScanner(message => {
    const { item, threadId } = message.params || {};
    if (message.method === 'item/completed' && item?.type === 'agentMessage') results.set(threadId, item.text);
    if (delivery.server(message)) return;
    if (!message.method) messages.emit(String(message.id), message);
  }));
  let seq = 0;
  async function call(method, params) {
    const id = ++seq;
    const reply = once(messages, String(id));
    const message = { id, method, params };
    delivery.client(message);
    child.stdin.write(JSON.stringify(message) + '\n');
    const [response] = await reply;
    if (response.error) throw Error(response.error.message);
    return response.result;
  }
  child.on('close', () => {
    for (const event of messages.eventNames()) messages.emit(event, { error: { message: 'exited' } });
  });
  try {
    await call('initialize', { clientInfo: { name: 'worktabs_probe', version: '1' }, capabilities: {} });
    child.stdin.write('{"method":"initialized"}\n');
    async function thread() {
      return (await call('thread/start', { cwd: home, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false })).thread.id;
    }
    const parent = await thread();
    const start = (threadId, text) => call('turn/start', { threadId, input: [{ type: 'text', text }] });
    const done = (threadId) => new Promise((resolve, reject) => {
      function state(tab, id, value) {
        if (id !== 'codex:test:' + threadId || !['done', 'error'].includes(value)) return;
        sessions.off('state', state);
        if (value === 'error') reject(Error('Turn failed'));
        else resolve();
      }
      sessions.on('state', state);
      child.once('close', () => reject(Error('App server exited')));
    });
    await Promise.all([done(parent), start(parent, 'Which conversations need my input?')]);
    assert.equal(results.get(parent), 'listed');
    const receipt = once(messages, 'receipt');
    const observed = done(parent);
    delivery.dispatch({ id: 'one-probe', threadId: parent, turnId: observer.threads.get(parent).turnId,
      until: Date.now() + 3000, content: { text: 'test-handoff' } });
    const [ack] = await receipt;
    assert.equal(ack.status, 'delivered');
    await observed;
    assert.equal(ack.turn, observer.threads.get(parent).turnId);
    await Promise.all([done(parent), start(parent, 'user-follow-up')]);
  } finally {
    clearTimeout(timeout);
    child.kill();
    await exited;
  }
}

const listTool = 'mcp__worktabs__list_conversations';

function claudeResponse(res, count, model) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  function emit(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  }
  emit('message_start', { message: {
    id: 'msg_' + count, type: 'message', role: 'assistant', model, usage: { input_tokens: 20, output_tokens: 0 },
    stop_reason: null, content: [],
  } });
  const tool = count === 1;
  const text = 'listed';
  emit('content_block_start', { index: 0, content_block: tool
    ? { type: 'tool_use', id: 'toolu_1', name: listTool, input: {} } : { type: 'text', text: '' } });
  emit('content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } });
  emit('message_stop', {});
}

async function checkClaude({ binary, env, token, mcp, model, home }) {
  const config = JSON.stringify({ mcpServers: { worktabs: {
    type: 'http', url: 'http://127.0.0.1:' + mcp.address().port + '/mcp', headers: { Authorization: 'Bearer ' + token },
  } } });
  const file = path.join(home, 'fixture.json');
  fs.writeFileSync(file, config, { mode: 0o600 });
  const child = spawn(binary, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
    '--strict-mcp-config', '--mcp-config', file, '--allowedTools', listTool,
    '--disable-slash-commands', '--tools', '', '--model', 'claude-sonnet-4-6',
  ], { cwd: home, windowsHide: true, env: {
    ...env, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + model.address().port,
    ANTHROPIC_API_KEY: 'fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  } });
  const timeout = setTimeout(() => child.kill(), 25000);
  const send = text => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  const results = [];
  child.stdin.on('error', () => child.kill());
  child.stdout.on('data', jsonScanner(message => {
    if (message.type !== 'result') return;
    results.push(message);
    child.stdin.end();
  }));
  try {
    send('Which conversations need my input?');
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.deepEqual(results.map(item => item.result), ['listed']);
  } finally {
    clearTimeout(timeout);
    child.kill();
  }
}

check(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
