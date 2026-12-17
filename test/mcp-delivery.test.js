const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { discovery } = require('../src/mcp/discovery');
const { Delivery } = require('../src/mcp/delivery');
const { createDelivery, serverOutput, connectDelivery } = require('../src/codex/codex-delivery');
const { CodexObserver } = require('../src/codex/codex-events');
const { jsonScanner } = require('../src/codex/codex-wrap');
const { HookServer } = require('../src/conversations/hooks');

const folder = path.resolve('project');
const client = { id: 'reviewer', tokenHash: 'ab'.repeat(32), workspaces: [
  { alias: 'api', folder, conversations: '*', actions: ['list_conversations', 'send_message'] },
] };

async function fixture(t, provider = 'codex') {
  const tab = { id: 'tab', server: 'running', folder };
  const sessions = new ConversationStore();
  const tabs = new Map([[tab.id, tab]]);
  const discover = discovery(tabs, sessions);
  const sent = [];
  const link = { id: 'run1', send: async command => { sent.push(command); return { status: 'delivered', turn: 'raw' }; } };
  const emit = (event, proc = '42') => sessions.handleCodex(tab.id,
    { threadId: 'thread', turnId: 'prior', conversation: true, state: 'done', title: 'same', cwd: folder, ...event }, proc);
  if (provider === 'codex') {
    emit({ threadId: 'other' });
    emit({ threadId: 'internal', ephemeral: true });
    emit({});
  } else {
    for (const hook_event_name of ['UserPromptSubmit', 'Stop']) {
      sessions.handle('tab', { session_id: 'session', prompt_id: 'prior', hook_event_name, cwd: folder }, '42');
    }
  }
  const frame = {};
  const delivery = new Delivery({ read: () => ({ port: 3000, clients: [client] }), port: 3000,
    discover, changed() {}, ask: async () => ({ response: 1 }),
    inspect: async target => target.row.threadId === 'other' ? null : frame });
  t.after(() => delivery.clear('tab'));
  delivery.link = () => provider === 'codex' ? link : null;
  const [list, send] = discover.tools(client, delivery);
  const rows = await list.run();
  assert.equal(rows.filter(r => r.destination).length, 1);
  const args = { destination: rows.at(-1).destination, requestId: 'once', message: 'fixture' };
  return { delivery, sessions, tabs, tab, emit, sent, send, args, list, link, frame };
}

test('MCP sending needs a separate action, bound panel and a stable request ID', async t => {
  const { delivery, sent, send, args, link } = await fixture(t);
  const readOnly = { ...client, workspaces: [{ ...client.workspaces[0], actions: ['list_conversations'] }] };
  const tools = delivery.discover.tools(readOnly, delivery);
  assert.equal(tools.length, 1);
  assert.ok((await tools[0].run()).every(row => !row.destination));
  assert.equal(send.valid(args), true);
  for (const data of [{ message: ' ' }, { message: 'x'.repeat(4097) }, { requestId: '' }, { destination: 'session' }, { approve: true }]) {
    assert.equal(send.valid({ ...args, ...data }), false);
  }
  const first = send.run(args);
  assert.deepEqual(await send.run(args), { status: 'checking' });
  assert.deepEqual(await first, { status: 'delivered' });
  assert.deepEqual(await send.run(args), { status: 'delivered' });
  assert.deepEqual(await send.run({ ...args, message: 'other' }), { status: 'conflict' });
  assert.deepEqual(sent, [{ threadId: 'thread', turnId: 'prior',
    content: { source: 'Worktabs agent', client: 'reviewer', message: 'fixture' } }]);
  link.send = async () => { throw Error('disconnect'); };
  const next = { ...args, requestId: 'uncertain' };
  assert.equal((await send.run(next)).status, 'uncertain');
  link.send = async () => assert.fail('retried uncertain delivery');
  assert.equal((await send.run(next)).status, 'uncertain');
});

test('a new turn, waiting child, stale process, replaced panel or revoked permission blocks delivery', async t => {
  for (const change of [
    f => f.emit({ state: 'working' }),
    f => f.emit({ state: 'waiting', pending: [{ id: 'p', kind: 'approval' }] }),
    f => f.emit({ state: 'waiting', threadId: 'child', parentThreadId: 'thread', subagent: true }),
    f => f.emit({ turnId: 'later', started: true }),
    f => f.emit({ started: true }, '99'),
    f => { f.link.id = 'run2'; },
    f => { f.delivery.inspect = async () => ({}); },
    f => { f.tab.server = 'sleeping'; },
    f => { f.tabs.delete('tab'); },
    f => { f.delivery.inspect = async () => { f.delivery.read = () => null; return f.frame; }; },
    f => f.emit({ cwd: folder.toUpperCase() }),
    f => f.emit({ cwd: path.resolve('other') }),
  ]) {
    const f = await fixture(t);
    change(f);
    assert.ok(['busy', 'waiting', 'unavailable'].includes((await f.send.run(f.args)).status));
    assert.equal(f.sent.length, 0);
  }
});

const prompt = { session_id: 'session', hook_event_name: 'UserPromptSubmit', prompt_id: 'next', cwd: folder };

test('Claude context requires review and a real prompt on that process, then one matching attachment', async t => {
  const { delivery, sessions, send, args } = await fixture(t, 'claude');
  assert.equal((await send.run(args)).status, 'review_required');
  assert.equal(await delivery.context('tab', '42', prompt), undefined);
  await delivery.review('tab', 'session');
  assert.equal((await send.run(args)).status, 'awaiting_prompt');
  for (const input of [{ ...prompt, hook_event_name: 'PermissionRequest' }, { ...prompt, agent_id: 'child' }]) {
    assert.equal(await delivery.context('tab', '42', input), undefined);
  }
  const response = await delivery.context('tab', '42', prompt);
  assert.deepEqual(Object.keys(response), ['hookSpecificOutput']);
  const content = response.hookSpecificOutput.additionalContext;
  assert.equal(JSON.parse(content).message, 'fixture');
  assert.equal(await delivery.context('tab', '42', prompt), undefined);
  sessions.handle('tab', prompt, '42');
  const session = sessions.sessions.get('session');
  const attachment = { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [content] };
  delivery.observe(session, [{ sessionId: 'wrong', attachment }]);
  assert.equal((await send.run(args)).status, 'uncertain');
  delivery.observe(session, [{ sessionId: 'session', attachment }]);
  assert.equal((await send.run(args)).status, 'delivered');
  assert.equal(delivery.inbox.size, 0);
});

test('Claude rejects a declined, revoked or replaced handoff', async t => {
  for (const mode of ['decline', 'revoke', 'replace', 'stale', 'clear']) {
    const { delivery, send, args } = await fixture(t, 'claude');
    await send.run(args);
    if (mode === 'decline') delivery.ask = async () => ({ response: 0 });
    await delivery.review('tab', 'session');
    if (mode === 'revoke') delivery.read = () => null;
    if (mode === 'replace') delivery.inspect = async () => ({});
    if (mode === 'clear') delivery.clear('tab');
    assert.equal(await delivery.context('tab', mode === 'stale' ? '43' : '42', prompt), undefined);
    assert.equal(delivery.inbox.size, 0);
  }
});

function ready() {
  const observer = new CodexObserver(() => {});
  const written = [], receipts = [];
  const wrapper = createDelivery(observer, line => written.push(JSON.parse(line)), (...args) => receipts.push(args));
  wrapper.client({ id: 7, method: 'thread/resume', params: { threadId: 't' } });
  wrapper.server({ id: 7, result: { thread: { id: 't' } } });
  wrapper.server({ method: 'turn/started', params: { threadId: 't', turn: { id: 'prior' } } });
  wrapper.server({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'prior', status: 'completed' } } });
  return { observer, wrapper, written, receipts };
}

test('the Codex wrapper waits for matching tool output and a matching RPC turn', () => {
  const { wrapper, written, receipts } = ready();
  const command = { threadId: 't', turnId: 'prior', id: 'operation', content: { message: 'from agent' }, until: Date.now() + 5000 };
  wrapper.dispatch(command);
  const [rpc] = written;
  assert.equal(rpc.method, 'turn/start');
  assert.deepEqual(rpc.params.input, []);
  assert.equal(rpc.params.threadId, 't');
  assert.equal(wrapper.server({ id: rpc.id, result: { turn: { id: 'next' } } }), true);
  const item = { type: 'functionCallOutput', ...rpc.params.toolOutput };
  const complete = (threadId, value) => wrapper.server({ method: 'item/completed', params: { threadId, item: value, turnId: 'next' } });
  complete('other', item);
  complete('t', { ...item, output: 'unrelated' });
  assert.equal(receipts.length, 0);
  complete('t', item);
  complete('t', item);
  assert.deepEqual(receipts, [['operation', 'delivered', 'next']]);
});

test('no tool output goes to unobserved, stale, starting or partial user input', () => {
  const { wrapper, written, receipts } = ready();
  const args = { id: 'operation', threadId: 't', turnId: 'prior', until: Date.now() + 1000 };
  wrapper.dispatch({ ...args, threadId: 'internal' });
  wrapper.dispatch({ ...args, turnId: 'wrong' });
  wrapper.dispatch({ ...args, until: 0 });
  wrapper.boundary(false);
  wrapper.dispatch(args);
  wrapper.boundary(true);
  wrapper.client({ id: 1, method: 'turn/start', params: { threadId: 't' } });
  wrapper.dispatch(args);
  assert.deepEqual(written, []);
  assert.deepEqual(receipts.map(item => item[1]), ['unavailable', 'unavailable', 'unavailable', 'busy', 'busy']);
});

test('only a completed prior turn on an explicitly idle Codex resume can receive a handoff', () => {
  for (const [type, status, expected] of [
    ['idle', 'completed', true], ['active', 'completed', false], ['idle', 'inProgress', false],
    ['systemError', 'completed', false], [undefined, 'completed', false],
  ]) {
    const observer = new CodexObserver(() => {});
    const written = [];
    const wrapper = createDelivery(observer, line => written.push(JSON.parse(line)), () => {});
    wrapper.client({ id: 1, method: 'thread/resume', params: { threadId: 't' } });
    wrapper.server({ id: 1, result: { thread: { id: 't', status: { type }, turns: [{ id: 'old', status }] } } });
    wrapper.dispatch({ id: 'test', threadId: 't', turnId: 'old', until: Date.now() + 5000 });
    assert.equal(written.length, Number(expected));
    if (expected) wrapper.server({ id: written[0].id, error: { code: -1 } });
  }
});

test('the wrapper preserves bytes and suppresses only its own response', async () => {
  const stream = serverOutput(value => value.id === 'ours');
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const input = Buffer.from('{"id":"user","text":"例"}\n{"id":"ours"}\nraw\n');
  for (const byte of input) stream.write(Buffer.from([byte]));
  const long = 'a'.repeat(4 * 1024 * 1024 + 2);
  stream.end(long + '\npartial');
  await once(stream, 'end');
  assert.equal(Buffer.concat(chunks).toString(), '{"id":"user","text":"例"}\nraw\n' + long + '\npartial');
});

test('only an opted-in local launch receives delivery commands and can acknowledge them', async t => {
  const { delivery, tab } = await fixture(t);
  const hooks = new HookServer();
  hooks.delivery = delivery;
  await hooks.listen();
  t.after(() => hooks.close());
  const env = { WORKTABS_HOOK_URL: hooks.url, WORKTABS_HOOK_TOKEN: hooks.token, WORKTABS_TAB_ID: tab.id };
  const key = delivery.prepare(tab);
  const channel = connectDelivery(key, '42', new CodexObserver(() => {}), () => assert.fail(), jsonScanner, env);
  t.after(() => channel.close());
  for (let count = 0; count < 100 && !delivery.links.get(tab.id, '42'); count++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const link = delivery.links.get(tab.id, '42');
  assert.ok(link);
  assert.equal((await link.send({ threadId: 'missing' })).status, 'unavailable');
  const second = link.send({ threadId: 'missing' });
  delivery.clear(tab.id);
  assert.equal((await second).status, 'uncertain');
  assert.equal(delivery.links.get(tab.id, '42'), undefined);
});
