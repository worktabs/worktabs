const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { discovery } = require('../src/mcp/discovery');
const { Delivery, eligible } = require('../src/mcp/delivery');
const { createDelivery, serverOutput, connectDelivery } = require('../src/codex/codex-delivery');
const { CodexObserver } = require('../src/codex/codex-events');
const { jsonScanner } = require('../src/codex/codex-wrap');
const { HookServer } = require('../src/conversations/hooks');
const { ClaudeInboxes } = require('../src/mcp/claude-inbox');
const { PROVIDERS } = require('../src/agents/providers');
const { tempDir } = require('./support');

const folder = path.resolve('project');
const client = { id: 'reviewer', tokenHash: 'ab'.repeat(32), workspaces: [
  { alias: 'api', folder, conversations: '*', actions: ['list_conversations', 'send_message'] },
] };

// proc: the process that runs the conversation, as the app names it.
async function fixture(t, provider = 'codex', proc = '42') {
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
      sessions.handle('tab', { session_id: 'session', prompt_id: 'prior', hook_event_name, cwd: folder }, proc);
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
  assert.ok(!('destinationUnavailable' in rows.at(-1)));
  const args = { destination: rows.at(-1).destination, requestId: 'once', message: 'fixture' };
  return { delivery, sessions, tabs, tab, emit, sent, send, args, list, link, frame };
}

test('MCP sending needs a separate action, bound panel and a stable request ID', async t => {
  const { delivery, sent, send, args, link } = await fixture(t);
  const readOnly = { ...client, workspaces: [{ ...client.workspaces[0], actions: ['list_conversations'] }] };
  const tools = delivery.discover.tools(readOnly, delivery);
  assert.equal(tools.length, 1);
  const rows = await tools[0].run();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => !('destination' in row) && !('destinationUnavailable' in row)));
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

test('a destination listed before is refused once the request no longer sees its folder', async t => {
  const { delivery, sent, args } = await fixture(t);
  // The grant that delivery reads for work in progress still has the folder.
  const [, send] = delivery.discover.tools({ ...client, workspaces: [{ ...client.workspaces[0], folder: path.resolve('other') }] }, delivery);
  assert.deepEqual(await send.run(args), { status: 'unavailable' });
  assert.deepEqual(sent, []);
});

test('a message is reviewed only once the exclusions are looked up', async t => {
  const { delivery, send, args } = await fixture(t, 'claude');
  assert.equal((await send.run(args)).status, 'review_required');
  delivery.settled = async () => { delivery.read = () => ({ port: 3000, clients: [{ ...client, workspaces: [] }] }); };
  delivery.ask = async () => assert.fail('asked about an excluded folder');
  await delivery.review('tab', 'session');
  assert.deepEqual(await send.run(args), { status: 'unavailable' });
});

test('a list explains the first obstacle to delivery without exposing a destination', async t => {
  for (const [reason, change] of [
    ['tab_not_running', f => { f.tab.server = 'sleeping'; f.sessions.procEnded('42'); }],
    ['not_connected', f => f.sessions.procEnded('42')],
    ['unsupported', f => f.emit({ started: true }, 'wsl:ssh:build:42')],
    ['folder_changed', f => f.emit({ cwd: path.resolve('other') })],
    ['waiting', f => f.emit({ state: 'waiting', pending: [{ id: 'p', kind: 'approval' }] })],
    ['busy', f => f.emit({ state: 'working' })],
    ['restart_tab', f => { f.delivery.link = () => null; f.delivery.inspect = async () => null; }],
    ['not_shown', f => { f.delivery.inspect = async () => null; }],
  ]) {
    const f = await fixture(t);
    change(f);
    const row = (await f.list.run()).at(-1);
    assert.equal(row.destinationUnavailable, reason, reason);
    assert.ok(!('destination' in row));
  }
});

test('a resumed Claude conversation in view needs its first prompt before delivery', async t => {
  const { sessions, list } = await fixture(t, 'claude');
  sessions.handle('tab', { session_id: 'session', hook_event_name: 'SessionStart', source: 'resume', cwd: folder }, '43');
  const [row] = await list.run();
  assert.equal(row.connected, true);
  assert.equal(row.destinationUnavailable, 'no_turn');
  assert.ok(!('destination' in row));
});

test('a client with send access elsewhere sees why its view-only rows have no destination', async t => {
  const { delivery } = await fixture(t);
  const mixed = { ...client, workspaces: [
    { ...client.workspaces[0], actions: ['list_conversations'] },
    { ...client.workspaces[0], alias: 'other', folder: path.resolve('other') },
  ] };
  delivery.read = () => ({ port: 3000, clients: [mixed] });
  const [list] = delivery.discover.tools(mixed, delivery);
  const rows = await list.run();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.destinationUnavailable === 'not_permitted' && !('destination' in row)));
});

test('an address listed for a peer cannot be used to send to the caller itself', async t => {
  const { delivery, args, sent } = await fixture(t);
  const grant = { ...client, agent: 'codex' };
  delivery.read = () => ({ port: 3000, clients: [grant] });
  const caller = { ...grant, parent: { workspace: 'api', conversation: 'codex:thread', folder } };
  assert.deepEqual(await delivery.send(caller, args), { status: 'unavailable' });
  assert.deepEqual(sent, []);
});

test('a Codex conversation whose wrapper has no delivery stream is not a destination', async t => {
  const { delivery, list } = await fixture(t);
  delivery.link = () => null;
  assert.ok((await list.run()).every(row => !row.destination));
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

// The panel resumes a thread without its turns and asks for the newest one in a list, before or
// after the resume reply.
test('a Codex thread resumed without its turns can receive a handoff once its newest turn is listed complete', () => {
  const list = { threadId: 't', cursor: null, limit: 5, itemsView: 'notLoaded', sortDirection: 'desc' };
  const run = ({ order, status = 'completed', type = 'idle', params = list, started = false }) => {
    const events = [];
    const observer = new CodexObserver(event => events.push(event));
    const written = [];
    const wrapper = createDelivery(observer, line => written.push(JSON.parse(line)), () => {});
    wrapper.client({ id: 1, method: 'thread/resume', params: { threadId: 't', excludeTurns: true } });
    wrapper.client({ id: 2, method: 'thread/turns/list', params });
    const resume = () => wrapper.server({ id: 1, result: { thread: { id: 't', status: { type }, turns: [] } } });
    const listed = () => wrapper.server({ id: 2, result: { data: [{ id: 'old', status }, { id: 'older', status: 'completed' }] } });
    for (const step of order) ({ resume, listed })[step]();
    if (started) wrapper.server({ method: 'turn/started', params: { threadId: 't', turn: { id: 'new' } } });
    wrapper.dispatch({ id: 'test', threadId: 't', turnId: 'old', until: Date.now() + 5000 });
    return { written, events };
  };
  for (const order of [['resume', 'listed'], ['listed', 'resume']]) {
    const { written, events } = run({ order });
    assert.equal(written.length, 1, order.join(' then '));
    assert.equal(written[0].params.threadId, 't');
    // The app learns the thread's turn as well.
    assert.equal(events.filter(event => event.threadId === 't').at(-1).turnId, 'old');
  }
  // Not for a running or failed newest turn, a thread that is not idle, a page from elsewhere in
  // the list, or a thread that started a turn since.
  for (const options of [{ status: 'inProgress' }, { status: 'failed' }, { type: 'active' },
    { params: { ...list, cursor: 'next' } }, { params: { ...list, sortDirection: 'asc' } }]) {
    for (const order of [['resume', 'listed'], ['listed', 'resume']]) {
      assert.equal(run({ order, ...options }).written.length, 0, JSON.stringify(options) + order);
    }
  }
  assert.equal(run({ order: ['resume', 'listed'], started: true }).written.length, 0);
});

test('a later list of a resumed Codex thread replaces one that showed its turn still running', () => {
  const list = { threadId: 't', cursor: null, limit: 5, itemsView: 'notLoaded', sortDirection: 'desc' };
  const listed = (wrapper, id, status) => {
    wrapper.client({ id, method: 'thread/turns/list', params: list });
    wrapper.server({ id, result: { data: [{ id: 'old', status }] } });
  };
  const resume = (wrapper, id, type) => {
    wrapper.client({ id, method: 'thread/resume', params: { threadId: 't', excludeTurns: true } });
    wrapper.server({ id, result: { thread: { id: 't', status: { type }, turns: [] } } });
  };
  // Listed while running, before the resume reply, then listed again once it is idle.
  for (const lifecycle of [false, true]) {
    const observer = new CodexObserver(() => {});
    const written = [];
    const wrapper = createDelivery(observer, line => written.push(JSON.parse(line)), () => {});
    if (lifecycle) {
      // Opened while busy, then the turn ends and the thread closes and opens again.
      resume(wrapper, 1, 'active');
      listed(wrapper, 2, 'inProgress');
      wrapper.server({ method: 'thread/closed', params: { threadId: 't' } });
    } else {
      listed(wrapper, 2, 'inProgress');
    }
    resume(wrapper, 3, 'idle');
    wrapper.dispatch({ id: 'early', threadId: 't', turnId: 'old', until: Date.now() + 5000 });
    assert.equal(written.length, 0);
    listed(wrapper, 4, 'completed');
    wrapper.dispatch({ id: 'test', threadId: 't', turnId: 'old', until: Date.now() + 5000 });
    assert.equal(written.length, 1);
  }
});

test('the Codex wrapper starts an assignment in a new thread with the default permissions, and says which', t => {
  const { wrapper, written, receipts } = ready();
  const start = (fields = {}) => wrapper.dispatch({ type: 'start', id: 'op', cwd: 'C:\\work', text: 'Assignment', until: Date.now() + 1000, ...fields });
  start();
  const [thread] = written;
  assert.equal(thread.method, 'thread/start');
  assert.deepEqual(thread.params, { cwd: 'C:\\work', approvalPolicy: 'on-request', permissions: ':workspace' });
  assert.equal(wrapper.server({ id: thread.id, result: { thread: { id: 'new' } } }), true);
  const [, turn] = written;
  assert.deepEqual([turn.method, turn.params], ['turn/start', { threadId: 'new', input: [{ type: 'text', text: 'Assignment' }] }]);
  assert.equal(wrapper.server({ id: turn.id, result: { turn: { id: 'first' } } }), true);
  assert.deepEqual(receipts, [['op', 'delivered', 'first', 'new']]);

  // Nothing starts from a late, partial or incomplete command, or when the thread cannot start.
  written.length = 0;
  receipts.length = 0;
  start({ until: 0 });
  start({ text: '' });
  wrapper.boundary(false);
  start();
  wrapper.boundary(true);
  start();
  wrapper.server({ id: written[0].id, error: { code: -32600 } });
  assert.equal(written.length, 1);
  assert.deepEqual(receipts.map(item => item[1]), ['unavailable', 'unavailable', 'unavailable', 'unavailable']);

  // A start that gives up waiting keeps its late replies from the extension, and is uncertain once
  // its turn was asked for.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of ['thread', 'turn']) {
    written.length = 0;
    receipts.length = 0;
    start({ until: Date.now() + 1000 });
    if (stage === 'turn') wrapper.server({ id: written[0].id, result: { thread: { id: 'slow' } } });
    t.mock.timers.tick(8000);
    assert.equal(wrapper.server({ id: written.at(-1).id, result: {} }), true);
    assert.deepEqual(receipts.map(item => item[1]), [stage === 'turn' ? 'uncertain' : 'unavailable']);
    assert.equal(written.length, stage === 'turn' ? 2 : 1);
  }
});

test('the Codex wrapper names a thread it started once its turn has started, and keeps the reply', () => {
  const { wrapper, written, receipts } = ready();
  const start = title => wrapper.dispatch({ type: 'start', id: 'op', cwd: 'C:\\work', text: 'Assignment', until: Date.now() + 1000, title });
  start('  Fix the build ');
  wrapper.server({ id: written[0].id, result: { thread: { id: 'new' } } });
  assert.equal(written.length, 2);
  wrapper.server({ id: written[1].id, result: { turn: { id: 'first' } } });
  const [, , name] = written;
  assert.deepEqual([name.method, name.params], ['thread/name/set', { threadId: 'new', name: 'Fix the build' }]);
  assert.equal(wrapper.server({ id: name.id, result: {} }), true);
  assert.deepEqual(receipts, [['op', 'delivered', 'first', 'new']]);

  // No name without a title or a started turn.
  for (const [title, answer] of [['', { result: { turn: { id: 'first' } } }], ['Title', { error: { code: -1 } }]]) {
    written.length = 0;
    start(title);
    wrapper.server({ id: written[0].id, result: { thread: { id: 'new' } } });
    wrapper.server({ id: written[1].id, ...answer });
    assert.equal(written.length, 2);
  }
});

test('the Codex wrapper names a thread only after a line the extension had begun', async () => {
  const { wrapper, written } = ready();
  wrapper.dispatch({ type: 'start', id: 'op', cwd: 'C:\\work', text: 'Assignment', until: Date.now() + 1000, title: 'Title' });
  wrapper.server({ id: written[0].id, result: { thread: { id: 'new' } } });
  wrapper.boundary(false);
  wrapper.server({ id: written[1].id, result: { turn: { id: 'first' } } });
  assert.equal(written.length, 2);
  wrapper.boundary(true);
  assert.equal(written.length, 2);
  await Promise.resolve();
  assert.equal(written[2].method, 'thread/name/set');
  assert.equal(wrapper.server({ id: written[2].id, result: {} }), true);
});

test('the Codex wrapper writes the first turn only after a line the extension had begun', async t => {
  const { wrapper, written, receipts } = ready();
  const start = () => wrapper.dispatch({ type: 'start', id: 'op', cwd: 'C:\\work', text: 'Assignment', until: Date.now() + 1000 });
  start();
  wrapper.boundary(false);
  wrapper.server({ id: written[0].id, result: { thread: { id: 'new' } } });
  assert.equal(written.length, 1);
  // The chunk that ends the line goes to stdin after the boundary is reported.
  wrapper.boundary(true);
  assert.equal(written.length, 1);
  await Promise.resolve();
  assert.equal(written[1].method, 'turn/start');
  wrapper.server({ id: written[1].id, result: { turn: { id: 'first' } } });
  assert.deepEqual(receipts, [['op', 'delivered', 'first', 'new']]);

  // A turn that waited too long is never sent.
  written.length = 0;
  receipts.length = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  start();
  wrapper.boundary(false);
  wrapper.server({ id: written[0].id, result: { thread: { id: 'slow' } } });
  t.mock.timers.tick(8000);
  wrapper.boundary(true);
  await Promise.resolve();
  assert.equal(written.length, 1);
  assert.deepEqual(receipts.map(item => item[1]), ['unavailable']);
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

// A Claude conversation whose process passed its inbox with SessionStart.
async function inboxFixture(t, { policy = 'accept', post, proc = '42' } = {}) {
  const f = await fixture(t, 'claude', proc);
  const posted = [];
  const inbox = { tabId: 'tab', proc, socket: '/inbox', token: 'tok' };
  f.delivery.inboxes.set('claude', { get: (session, tabId, owner) => session === 'session' && tabId === 'tab' && owner === proc ? inbox : null,
    post: post || (async (target, text) => { posted.push([target, text]); }), forget() {} });
  f.delivery.policy = async () => policy;
  const asked = [];
  f.delivery.ask = async options => { asked.push(options); return { response: 0 }; };
  const marker = () => /\[worktabs-delivery ([^\]]+)\]/.exec(posted.at(-1)[1])[1];
  const record = (fields = {}) => ({ sessionId: 'session', promptId: 'peer-turn', type: 'user',
    message: { role: 'user', content: `Another Claude session sent a message:\n${posted.at(-1)[1]}` }, ...fields });
  return { ...f, posted, inbox, asked, marker, record, session: () => f.sessions.sessions.get('session') };
}

test('Claude receives a message through its inbox without review, and the receipt waits for the transcript', async t => {
  const f = await inboxFixture(t);
  assert.deepEqual(await f.send.run(f.args), { status: 'pending' });
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0][0], f.inbox);
  assert.match(f.posted[0][1], /^Message from reviewer through Worktabs \(Worktabs agent\)\.\n\nfixture\n\n\[worktabs-delivery /);
  // Another session's record, or one without the marker, is no receipt.
  f.delivery.observePeer(f.session(), [f.record({ sessionId: 'other' }), f.record({ message: { content: 'fixture' } })]);
  assert.deepEqual(await f.send.run(f.args), { status: 'pending' });
  assert.equal(f.delivery.unread('tab', 'session'), false);
  f.delivery.observePeer(f.session(), [f.record()]);
  assert.deepEqual(await f.send.run(f.args), { status: 'delivered' });
  assert.equal(f.delivery.inbox.size, 0);
  // The panel hides the message, so Worktabs shows it once on request.
  assert.equal(f.delivery.unread('tab', 'session'), true);
  await f.delivery.review('tab', 'session');
  assert.equal(f.asked.length, 1);
  assert.equal(f.asked[0].type, 'info');
  assert.match(f.asked[0].detail, /From reviewer through Worktabs:\nfixture/);
  assert.equal(f.delivery.unread('tab', 'session'), false);
  f.delivery.clear('tab');
  await f.delivery.review('tab', 'session');
  assert.equal(f.asked.length, 1);
});

test('a Claude Code conversation in a WSL distribution is a destination, and one over SSH is not', async t => {
  const f = await inboxFixture(t, { proc: 'wsl:Ubuntu:42' });
  assert.deepEqual(await f.send.run(f.args), { status: 'pending' });
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0][0], f.inbox);
  // An SSH host's process (wsl:ssh:<host>:<pid>) has no inbox Worktabs can reach.
  const target = owner => ({ provider: 'claude', tab: { server: 'running', folder }, row: { cwd: folder, display: { state: 'done' } },
    live: { owner, turnId: 'prior', pendingRequests: [], currentState: 'idle' } });
  assert.equal(eligible(target('wsl:Ubuntu:42')), null);
  assert.equal(eligible(target('wsl:ssh:build:42')), 'unavailable');
  assert.equal(eligible(target('wsl:Ubuntu:')), 'unavailable');
});

test('a busy Claude conversation with an inbox is a destination, and a message it absorbs joins the running turn', async t => {
  const f = await inboxFixture(t);
  f.sessions.handle('tab', { ...prompt, prompt_id: 'running' }, '42');
  const [list, send] = f.delivery.discover.tools(client, f.delivery);
  const row = (await list.run()).find(item => item.destination);
  assert.ok(row);
  const args = { ...f.args, requestId: 'busy', destination: row.destination };
  const target = f.delivery.find(client, row.id);
  const receipts = [];
  const entry = { hash: 'h', status: 'checking', complete: (status, turn) => receipts.push([status, turn]) };
  assert.deepEqual(await f.delivery.dispatch(entry, client, args, target, f.frame), { status: 'pending' });
  // A second message waits for the first.
  assert.deepEqual(await send.run({ ...args, requestId: 'second' }), { status: 'busy' });
  const attachment = { type: 'queued_command', prompt: f.posted.at(-1)[1], commandMode: 'prompt', origin: { kind: 'peer', from: 'unknown' } };
  f.delivery.observePeer(f.session(), [{ sessionId: 'session', type: 'attachment', attachment }]);
  assert.deepEqual(receipts, [['delivered', 'running']]);
  // Without an inbox, a busy conversation still has no destination.
  f.delivery.inboxes.get('claude').get = () => null;
  assert.ok((await list.run()).every(item => !item.destination));
});

test('Claude delivery checks the target tab’s policy before posting', async t => {
  const f = await inboxFixture(t);
  f.delivery.policy = async tab => tab === f.tab ? 'hold' : 'accept';
  assert.equal((await f.send.run(f.args)).status, 'review_required');
  assert.equal(f.posted.length, 0);
});

test('Claude falls back to review when its settings hold messages or the inbox cannot take one', async t => {
  for (const policy of ['hold', 'refuse', 'unknown']) {
    const f = await inboxFixture(t, { policy });
    assert.equal((await f.send.run(f.args)).status, 'review_required');
    assert.equal(f.posted.length, 0);
  }
  const failed = await inboxFixture(t, { post: async () => { throw Error('ENOENT'); } });
  assert.equal((await failed.send.run(failed.args)).status, 'unavailable');
  assert.equal(failed.delivery.inbox.size, 0);
  // A late failure does not undo a receipt the transcript already confirmed.
  let fail;
  const late = await inboxFixture(t, { post: (target, text) => { late.posted.push([target, text]); return new Promise((_, reject) => { fail = reject; }); } });
  const sent = late.send.run(late.args);
  await new Promise(resolve => setImmediate(resolve));
  late.delivery.observePeer(late.session(), [late.record()]);
  fail(Error('reset'));
  await sent;
  assert.equal((await late.send.run(late.args)).status, 'delivered');
});

test('an unconfirmed inbox message becomes uncertain and is never resent', async t => {
  const f = await inboxFixture(t);
  f.delivery.wait = 20;
  assert.equal((await f.send.run(f.args)).status, 'pending');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal((await f.send.run(f.args)).status, 'uncertain');
  assert.equal(f.posted.length, 1);
});

test('a slow settings read neither lets a second message replace the first nor posts to a changed target', async t => {
  const deferred = f => {
    const reads = [];
    f.delivery.policy = () => new Promise(resolve => reads.push(() => resolve('accept')));
    return reads;
  };
  const f = await inboxFixture(t);
  const reads = deferred(f);
  const first = f.send.run(f.args);
  const second = f.send.run({ ...f.args, requestId: 'second' });
  await new Promise(resolve => setImmediate(resolve));
  for (const release of reads) release();
  assert.deepEqual([await first, await second], [{ status: 'pending' }, { status: 'busy' }]);
  assert.equal(f.posted.length, 1);
  f.delivery.observePeer(f.session(), [f.record()]);
  assert.deepEqual(await f.send.run(f.args), { status: 'delivered' });
  for (const change of [x => { x.tab.server = 'sleeping'; }, x => { x.tabs.delete('tab'); }, x => { x.delivery.read = () => null; },
    x => x.sessions.handle('tab', { session_id: 'session', hook_event_name: 'SessionStart', source: 'resume', cwd: folder }, '43')]) {
    const g = await inboxFixture(t);
    const held = deferred(g);
    const sent = g.send.run(g.args);
    await new Promise(resolve => setImmediate(resolve));
    change(g);
    held[0]();
    assert.ok(['unavailable', 'busy', 'waiting'].includes((await sent).status));
    assert.equal(g.posted.length, 0);
    assert.equal(g.delivery.inbox.size, 0);
  }
});

test('stopping the tab after a message reached the inbox leaves its receipt uncertain, not unavailable', async t => {
  const f = await inboxFixture(t);
  const receipts = [];
  const target = f.delivery.find(client, (await f.list.run()).find(row => row.destination).id);
  const entry = { hash: 'h', status: 'checking', complete: (status, turn) => receipts.push([status, turn]) };
  assert.equal((await f.delivery.dispatch(entry, client, f.args, target, f.frame)).status, 'pending');
  f.delivery.clear('tab');
  assert.deepEqual(receipts, [['uncertain', undefined]]);
});

test('a delivery with no policy of its own asks Claude Code\'s, which reads the tab\'s settings', async t => {
  const dir = tempDir(t);
  const settings = value => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ crossSessionInbound: value }));
  const { delivery } = await fixture(t, 'claude');
  const fresh = new Delivery({ read: delivery.read, port: 3000, discover: delivery.discover });
  const tab = { folder: dir, claudeDir: dir };
  for (const value of ['hold', 'refuse', 'accept']) {
    settings(value);
    assert.equal(await fresh.policy(tab, 'claude'), value);
  }
  // A WSL tab's settings folder is asked of its server. Without an answer, nothing is let in.
  let asked = 0;
  const server = () => ({ claudeConfigDir: async () => { asked++; return null; } });
  const wsl = { folder: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app' };
  assert.equal(await PROVIDERS.claude.mcp.delivery.policy(wsl, { server }), 'unknown');
  assert.equal(asked, 1);
});

// Claude conversations of one tab, none in view, each titled and with an inbox of its own.
function hiddenFixture(t, titles, { read = 'overview', policy = 'accept' } = {}) {
  const tab = { id: 'tab', server: 'running', folder };
  const tabs = new Map([[tab.id, tab]]);
  const sessions = new ConversationStore();
  const discover = discovery(tabs, sessions);
  const config = { port: 3000, clients: [{ ...client, read }] };
  const inboxes = new ClaudeInboxes();
  const posted = [];
  inboxes.post = async (inbox, text) => { posted.push([inbox.socket, text]); };
  const f = { tab, tabs, sessions, config, inboxes, posted, policy, frames: new Map(), procs: {} };
  const hook = f.hook = (id, name, extra = {}) => sessions.handle(tab.id,
    { session_id: id, hook_event_name: name, cwd: folder, prompt_id: 'turn-' + id, ...extra }, f.procs[id]);
  f.start = (id, title, proc) => {
    f.procs[id] = proc;
    hook(id, 'SessionStart', { source: 'startup' });
    inboxes.remember(tab.id, proc, id, { socket: '/' + id, token: 'tok' }, 'startup');
    hook(id, 'UserPromptSubmit');
    hook(id, 'Stop');
    if (title) sessions.updateTranscript(sessions.sessions.get(id), [{ type: 'ai-title', aiTitle: title }]);
  };
  Object.entries(titles).forEach(([id, title], index) => f.start(id, title, String(100 + index)));
  f.delivery = new Delivery({ read: () => config, port: 3000, discover, changed() {}, ask: async () => ({ response: 0 }),
    inspect: async target => f.frames.get(target.row.id) || null, inboxes: new Map([['claude', inboxes]]), policy: async () => f.policy });
  t.after(() => f.delivery.clear(tab.id));
  const tools = () => discover.tools(config.clients[0], f.delivery);
  f.list = async () => new Map((await tools()[0].run()).map((row, index) => [Object.keys(titles)[index] ?? 'new', row]));
  let count = 0;
  f.send = destination => tools()[1].run({ destination, requestId: 'r' + ++count, message: 'fixture' });
  return f;
}

test('a titled Claude conversation out of view is a destination, and only the chosen one gets the message', async t => {
  const f = hiddenFixture(t, { a: 'Fix the notice', b: 'Sort the list', c: null });
  const rows = await f.list();
  assert.deepEqual([...rows.values()].map(row => [row.title, row.shownInTab, row.destinationUnavailable]),
    [['Fix the notice', false, undefined], ['Sort the list', false, undefined], [null, undefined, 'not_shown']]);
  assert.deepEqual(await f.send(rows.get('b').destination), { status: 'pending' });
  assert.deepEqual(f.posted.map(([socket]) => socket), ['/b']);
  // The panel tells which conversation is meant when there is no title.
  f.frames.set('c', {});
  assert.equal((await f.list()).get('c').shownInTab, true);
});

test('a destination chosen by title works whether or not the panel comes into view', async t => {
  const f = hiddenFixture(t, { a: 'Fix the notice' });
  const hidden = (await f.list()).get('a');
  f.frames.set('a', {});
  const shown = (await f.list()).get('a');
  assert.deepEqual([hidden.shownInTab, shown.shownInTab], [false, true]);
  assert.equal(shown.destination, hidden.destination);
  f.frames.clear();
  assert.equal((await f.send(shown.destination)).status, 'pending');
});

test('a conversation out of view has no destination without a title of its own, the overview or settings that accept messages', async t => {
  const reasons = async (titles, options) => [...(await hiddenFixture(t, titles, options).list()).values()].map(row => row.destinationUnavailable);
  assert.deepEqual(await reasons({ a: 'Same', b: 'Same', c: 'Other' }), ['not_shown', 'not_shown', undefined]);
  assert.deepEqual(await reasons({ a: 'Fix the notice' }, { read: 'recent' }), [undefined]);
  assert.deepEqual(await reasons({ a: 'Fix the notice' }, { read: 'status' }), ['not_shown']);
  for (const policy of ['hold', 'refuse', 'unknown']) {
    assert.deepEqual(await reasons({ a: 'Fix the notice' }, { policy }), ['not_shown'], policy);
  }
});

test('a fork that shows the same title in Projects leaves neither conversation to be chosen by title', async t => {
  const f = hiddenFixture(t, { a: 'Fix the notice', fork: 'Fix the notice' });
  delete f.sessions.sessions.get('fork').verifiedTitle;
  const rows = [...(await f.list()).values()];
  assert.deepEqual(rows.map(row => [row.title, row.destinationUnavailable]), [['Fix the notice', 'not_shown'], [null, 'not_shown']]);
});

test('a destination out of view stops working when its conversation, title, grant or settings change', async t => {
  /** @type {Record<string, (f: ReturnType<typeof hiddenFixture>) => void>} */
  const changes = {
    clear: f => { f.hook('a', 'SessionEnd', { reason: 'clear' }); f.procs.n = f.procs.a; f.hook('n', 'SessionStart', { source: 'clear' });
      f.inboxes.remember('tab', f.procs.a, 'n', { socket: '/n', token: 'tok' }, 'clear'); },
    'restarted process': f => f.start('a', null, '999'),
    'closed tab': f => { f.tabs.delete('tab'); },
    'suspended tab': f => { f.tab.server = 'suspended'; },
    'revoked grant': f => { f.config.clients = []; },
    'send no longer allowed': f => { f.config.clients = [{ ...f.config.clients[0], workspaces: [{ ...client.workspaces[0], actions: ['list_conversations'] }] }]; },
    'read access narrowed': f => { f.config.clients = [{ ...f.config.clients[0], read: 'status' }]; },
    'another conversation with the title': f => f.start('b', 'Fix the notice', '101'),
    'messages held': f => { f.policy = 'hold'; },
    'a new turn': f => { f.hook('a', 'UserPromptSubmit', { prompt_id: 'later' }); f.hook('a', 'Stop', { prompt_id: 'later' }); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = hiddenFixture(t, { a: 'Fix the notice' });
    const { destination } = (await f.list()).get('a');
    const [, send] = f.delivery.discover.tools(f.config.clients[0], f.delivery);
    change(f);
    assert.deepEqual(await send.run({ destination, requestId: 'once', message: 'fixture' }), { status: 'unavailable' }, name);
    assert.deepEqual(f.posted, [], name);
  }
});

test('access lost while the settings are read stops a message to a conversation out of view', async t => {
  const f = hiddenFixture(t, { a: 'Fix the notice' });
  const { destination } = (await f.list()).get('a');
  f.delivery.policy = async () => { f.config.clients = [{ ...f.config.clients[0], read: 'status' }]; return 'accept'; };
  assert.deepEqual(await f.send(destination), { status: 'unavailable' });
  assert.deepEqual(f.posted, []);
});
