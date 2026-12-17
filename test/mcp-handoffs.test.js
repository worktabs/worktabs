const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { makeRepo, tempDir } = require('./support');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { Assignments } = require('../src/mcp/assignments');
const { Delivery } = require('../src/mcp/delivery');
const { discovery } = require('../src/mcp/discovery');
const { readGrants } = require('../src/mcp/grants');
const { createMcpServer } = require('../src/mcp/server');

// The HTTP client only sees tool responses. Script the provider boundary
// separately so an accidental route to a different panel is observable.
async function fixture(t) {
  const dir = tempDir(t);
  const file = path.join(dir, 'local-mcp.json');
  const folders = { parent: path.join(dir, 'parent'), api: makeRepo(dir, 'api'),
    app: makeRepo(dir, 'app'), notes: path.join(dir, 'notes') };
  fs.mkdirSync(folders.notes);
  fs.mkdirSync(folders.parent);
  const sessions = new ConversationStore();
  const tabs = new Map(Object.entries(folders).map(([id, folder]) => [id, {
    id, folder, repo: ['api', 'app'].includes(id) ? folder : null, server: 'running', frame: {},
  }]));
  const discover = discovery(tabs, sessions);
  const read = () => readGrants(file);
  const drafts = new Map();
  const runtime = {
    providers: () => ['claude', 'codex'],
    tabId: folder => [...tabs.values()].find(tab => tab.folder === folder).id,
    open: folder => tabs.get(runtime.tabId(folder)),
    first: async (tab, prompt, provider, current) => {
      assert.ok(current());
      drafts.set(tab.id, prompt);
      return true;
    },
  };
  const server = createMcpServer(read, client => [...discover.tools(client, delivery), ...router.tools(client)]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const delivery = new Delivery({ read, discover, port, changed() {}, inspect: async target => target.tab.frame,
    ask: async () => ({ response: 1 }) });
  const router = new Assignments({ delivery, tabs, sessions, runtime, file: path.join(dir, 'ledger.json') });
  sessions.on('submitted', router.submitted.bind(router));
  sessions.on('assignment-end', router.replies.capture.bind(router.replies));
  sessions.on('change', () => router.replies.schedule());
  t.after(() => {
    router.replies.closed = true;
    for (const id of tabs.keys()) delivery.clear(id);
    server.close();
  });

  const clients = [];
  const save = () => fs.writeFileSync(file, JSON.stringify({ port, clients }));
  let seq = 0;
  function connect(id, workspaces, parent = undefined) {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    clients.push({ id, tokenHash, workspaces, parent });
    save();
    assert.ok(read());
    return async (name, args = {}) => {
      const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }),
      });
      if (response.status === 401) return 'revoked';
      const { error, result } = await response.json();
      if (error) return error.code;
      assert.ok(!result.isError);
      return JSON.parse(result.content[0].text);
    };
  }
  const scope = (alias, conversations) => ({ alias, folder: folders[alias], conversations,
    actions: ['list_conversations', 'list_workspaces', 'send_message'] });
  const root = scope('parent', ['codex:root']);
  const parent = connect('coordinator', [root, ...['api', 'app', 'notes'].map(alias => {
    const grant = scope(alias, '*');
    grant.providers = ['codex', 'claude'];
    grant.actions.push('start_conversation', 'return_events');
    return grant;
  })], { workspace: 'parent', conversation: 'codex:root' });
  const sent = [];
  const codex = (alias, threadId, turnId, event) => sessions.handleCodex(alias, {
    threadId, turnId, cwd: folders[alias], ...event,
  }, '42');
  delivery.link = target => target.provider === 'codex' && {
    id: target.tab.id,
    send: async command => {
      const turn = 'wake-' + (sent.length + 1);
      const alias = target.tab.id;
      sent.push({ alias, ...command, turn });
      codex(alias, command.threadId, turn, { state: 'working', started: true });
      return { status: 'delivered', turn };
    },
  };
  const complete = (alias, threadId, turnId, report) =>
    codex(alias, threadId, turnId, { state: 'done', outcome: 'completed', report });
  const endParent = () => complete('parent', 'root', sent.findLast(s => s.alias === 'parent')?.turn || 'first');
  codex('parent', 'root', 'first', { state: 'working', started: true });

  async function assign(workspace, provider, message) {
    const args = { workspace, provider, message, requestId: 'start-' + workspace };
    const receipt = await parent('start_conversation', args);
    assert.equal(receipt.status, 'review_required');
    const prompt = drafts.get(workspace);
    assert.ok(prompt.includes(message));
    const claude = { session_id: workspace, prompt_id: 'initial', cwd: folders[workspace] };
    if (provider === 'claude') sessions.handle(workspace, { ...claude, hook_event_name: 'UserPromptSubmit', prompt }, '43');
    else codex(workspace, workspace, 'initial', { state: 'working', started: true, submitted: true, prompt });
    const { conversation } = await parent('start_conversation', args);
    assert.ok(conversation);
    return { conversation, requestId: args.requestId, finish: async text => {
      const report = 'Worktabs ' + receipt.assignment + ' ' + text;
      if (provider === 'claude') sessions.handle(workspace, { ...claude, hook_event_name: 'Stop', last_assistant_message: report }, '43');
      else complete(workspace, workspace, 'initial', report);
      await new Promise(resolve => setImmediate(resolve));
    } };
  }
  return { scope, root, parent, endParent, assign, codex, complete, sent, connect, delivery, sessions, folders,
    revoke(id) {
      const index = clients.findIndex(client => client.id === id);
      assert.ok(index >= 0);
      clients.splice(index, 1);
      save();
    } };
}

// The caller keeps the original reference and obtains a fresh destination
// before each hop. Never fall back to a name or the most recent conversation.
async function address(client, id) {
  const rows = await client('list_conversations');
  const destination = rows.find(row => row.id === id)?.destination;
  assert.ok(destination);
  return destination;
}

test('resume one investigation, pass the API example to the app and isolate independent notes', async t => {
  const { connect, parent, scope, codex, assign, endParent, sent, revoke } = await fixture(t);
  codex('api', 'yesterday', 'prior', { state: 'done', conversation: true });
  const investigator = connect('research', [scope('api', ['codex:yesterday'])]);
  const [previous] = await investigator('list_conversations');
  const resume = { requestId: 'continue', destination: previous.destination, message: 'Continue tracing the empty response.' };
  assert.equal((await investigator('send_message', resume)).status, 'delivered');
  assert.equal((await investigator('send_message', resume)).status, 'delivered');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].threadId, 'yesterday');

  const notes = await assign('notes', 'claude', 'Draft the meeting agenda.');
  const limited = connect('writer', [{ ...scope('notes', ['claude:notes']), actions: ['list_workspaces', 'list_conversations'] }]);
  assert.deepEqual((await limited('list_workspaces')).map(row => [row.alias, row.kind]), [['notes', 'folder']]);
  assert.deepEqual((await limited('list_conversations')).map(row => row.alias), ['notes']);
  assert.equal(await limited('send_message', resume), -32602);

  const api = await assign('api', 'codex', 'Provide a sample response.');
  endParent();
  await api.finish('result: GET /items returns []');
  assert.equal(sent[1].threadId, 'root');
  const example = sent[1].content.message.split('result: ')[1];
  assert.equal(example, 'GET /items returns []');
  const app = await assign('app', 'codex', example);
  endParent();
  await app.finish('question: Should the app show an empty state?');
  assert.equal(sent[2].threadId, 'root');
  assert.match(sent[2].content.message, /question: Should the app/);
  await notes.finish('result: agenda ready');
  assert.equal(sent.length, 3);
  endParent();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent[3].threadId, 'root');
  assert.match(sent[3].content.message, /agenda ready/);
  assert.equal((await parent('list_workspaces')).filter(row => row.kind === 'repository').length, 2);
  revoke('writer');
  assert.equal(await limited('list_conversations'), 'revoked');
});

// Example caller policy. Stop on an echo even in the opposite direction.
// The product has no fixed reviewer, number of rounds or routing graph.
function reviewPolicy(implementer, reviewer) {
  const route = [reviewer, implementer, reviewer];
  const seen = new Set();
  return (from, to, message) => {
    const key = message.trim().replace(/\s+/g, ' ').toLowerCase();
    if (seen.size >= route.length || !key || seen.has(key) || to !== route[seen.size] || from !== (to === reviewer ? implementer : reviewer)) return false;
    seen.add(key);
    return true;
  };
}

test('one revision returns to the original Claude session and the same Codex reviewer', async t => {
  const { assign, endParent, parent, sent, sessions, delivery, folders, complete, root, scope, connect, codex } = await fixture(t);
  const implementation = await assign('app', 'claude', 'Implement empty results.');
  endParent();
  await implementation.finish('result: patch A');
  assert.match(sent[0].content.message, /result: patch A/);
  const allow = reviewPolicy('app', 'api');
  assert.ok(allow('app', 'api', 'patch A'));
  const reviewer = await assign('api', 'codex', 'Review patch A');
  endParent();
  await reviewer.finish('question: Add a test for []');
  assert.match(sent[1].content.message, /question: Add a test/);
  assert.equal(allow('api', 'app', ' PATCH   A '), false);
  assert.equal(allow('api', 'api', 'self'), false);
  const message = sent[1].content.message.split('question: ')[1];
  assert.ok(allow('api', 'app', message));
  const revision = { requestId: 'revise', message, destination: await address(parent, implementation.conversation) };
  assert.equal((await parent('send_message', revision)).status, 'review_required');
  const prompt = { session_id: 'app', cwd: folders.app, hook_event_name: 'UserPromptSubmit', prompt_id: 'revision' };
  assert.equal(await delivery.context('app', '43', prompt), undefined);
  await delivery.review('app', 'app');
  const context = await delivery.context('app', '43', prompt);
  const content = context.hookSpecificOutput.additionalContext;
  assert.equal(JSON.parse(content).message, 'Add a test for []');
  sessions.handle('app', prompt, '43');
  delivery.observe(sessions.sessions.get('app'), [{ sessionId: 'app',
    attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [content] } }]);
  assert.equal((await parent('send_message', revision)).status, 'delivered');
  sessions.handle('app', { ...prompt, hook_event_name: 'Stop' }, '43');
  endParent();

  // A second conversation in the same repository must never take the review.
  codex('api', 'decoy', 'previous', { conversation: true, state: 'done' });
  const revisionText = 'patch B adds an empty list test';
  assert.ok(allow('app', 'api', revisionText));
  const implementer = connect('revision', [scope('api', ['codex:api'])]);
  const targets = await implementer('list_conversations');
  assert.equal(targets.length, 1);
  assert.notEqual(targets[0].id, reviewer.conversation);
  const review = { requestId: 'review-again', destination: targets[0].destination, message: revisionText };
  assert.equal((await implementer('send_message', review)).status, 'delivered');
  assert.equal(sent[2].content.client, 'revision');
  assert.equal(sent[2].content.message, revisionText);
  assert.equal(sent[2].threadId, 'api');
  assert.equal(sent[2].turnId, 'initial');
  assert.equal(allow('api', 'app', 'another revision'), false);
  complete('api', 'api', sent[2].turn);
  const report = connect('outcome', [root]);
  const [only] = await report('list_conversations');
  const result = { requestId: 'disagreement', destination: only.destination, message: 'Still disagree on empty state. Ask the user.' };
  assert.equal((await report('send_message', result)).status, 'delivered');
  assert.equal((await report('send_message', result)).status, 'delivered');
  assert.deepEqual(sent.map(s => s.threadId), ['root', 'root', 'api', 'root']);
  assert.equal(sent[3].content.message, result.message);
});

test('one priority change sends separate instructions and pauses routing for a third task', async t => {
  const { parent, assign, endParent, sent, codex } = await fixture(t);
  const notes = await assign('notes', 'claude', 'Prepare an agenda.');
  for (const id of ['api', 'app']) codex(id, id, 'prior', { state: 'done', conversation: true });
  const change = { api: 'Prioritize pagination', app: 'Defer search', pause: notes.requestId };
  const rows = await parent('list_conversations');
  assert.equal((await parent('cancel_assignment', { requestId: change.pause })).status, 'cancelled');
  for (const alias of ['api', 'app']) {
    const targets = rows.filter(row => row.alias === alias);
    assert.equal(targets.length, 1);
    const args = { requestId: 'priority-1-' + alias, destination: targets[0].destination, message: change[alias] };
    assert.equal((await parent('send_message', args)).status, 'delivered');
  }
  endParent();
  await notes.finish('result: late agenda');
  assert.deepEqual(sent.map(s => [s.threadId, s.content.message]), [['api', change.api], ['app', change.app]]);
});
