const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');
const { wslDistro } = require('../src/wsl/wsl');
const { readGrants } = require('../src/mcp/grants');
const { Assignments } = require('../src/mcp/assignments');
const { discovery } = require('../src/mcp/discovery');
const { Delivery } = require('../src/mcp/delivery');
const { ConversationStore } = require('../src/conversations/conversation-store');

function setup(t) {
  const dir = tempDir(t);
  const file = path.join(dir, 'assignments.json');
  const grants = path.join(dir, 'grants.json');
  const folders = { parent: dir, api: makeRepo(dir, 'api'), app: makeRepo(dir, 'app'),
    notes: path.join(dir, 'notes'), fresh: path.join(dir, 'api-new-task') };
  fs.mkdirSync(folders.notes);
  const client = {
    id: 'main', tokenHash: 'ab'.repeat(32), parent: { workspace: 'parent', conversation: 'codex:root' },
    workspaces: Object.entries(folders).map(([alias, folder]) => ({
      alias, folder, conversations: alias === 'parent' ? ['codex:root'] : '*',
      actions: ['list_conversations', 'list_workspaces', ...(alias === 'parent' ? [] : ['start_conversation'])],
      ...(alias === 'parent' ? {} : { providers: alias === 'notes' ? ['claude'] : ['codex', 'claude'] }),
    })),
  };
  const fresh = client.workspaces.at(-1);
  fresh.actions.push('create_worktree');
  fresh.checkout = { repository: 'api', branch: 'new/task' };
  const save = () => fs.writeFileSync(grants, JSON.stringify({ port: 4000, clients: [client] }));
  save();
  assert.ok(readGrants(grants));
  const sessions = new ConversationStore();
  const tabs = new Map([['parent', { id: 'parent', folder: dir, server: 'running' }]]);
  sessions.handleCodex('parent', { threadId: 'root', cwd: dir, state: 'working', turnId: 'first', started: true }, '40');
  const discover = discovery(tabs, sessions);
  const delivery = new Delivery({ read: () => readGrants(grants), port: 4000, discover });
  const opened = [];
  const runtime = {
    providers: () => ['codex', 'claude'],
    tabId: folder => folder,
    open(folder, provider) {
      if (!tabs.has(folder)) tabs.set(folder, { id: folder, folder, provider, server: 'running' });
      return tabs.get(folder);
    },
    async first(tab, prompt, provider, current) {
      assert.equal(current(), true);
      opened.push({ tab, prompt, provider, current });
      return true;
    },
    refresh(repo, folder) { assert.equal(repo, folders.api); assert.equal(folder, folders.fresh); },
  };
  const start = () => new Assignments({ file, delivery, tabs, sessions, runtime });
  const router = start();
  sessions.on('submitted', router.submitted.bind(router));
  const [create, send] = router.tools(client);
  const args = (workspace, provider = 'codex') => ({ workspace, provider, message: 'Private prompt', requestId: workspace });
  return { args, dir, file, folders, grants, create, send, router, start, opened, sessions, runtime, client, save, fresh, discover, tabs };
}

test('new worktree uses only the granted branch and folder and never copies ignored files', async t => {
  const { create, client, folders, start, send, args, opened } = setup(t);
  fs.writeFileSync(path.join(folders.api, '.worktreeinclude'), '.env\n');
  fs.writeFileSync(path.join(folders.api, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(folders.api, '.env'), 'fixture');
  const target = { requestId: 'create', workspace: 'fresh' };
  const first = create.run(target);
  assert.equal((await create.run(target)).status, 'creating');
  const result = await first;
  assert.equal(result.status, 'created');
  assert.equal(git(folders.fresh, 'branch', '--show-current'), 'new/task');
  assert.equal(fs.existsSync(path.join(folders.fresh, '.env')), false);
  assert.deepEqual(await start().tools(client)[0].run(target), result);
  assert.equal((await create.run({ ...target, requestId: 'again' })).status, 'inspect_target');
  assert.equal((await send.run(args('fresh'))).status, 'review_required');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].tab.folder, folders.fresh);
  assert.equal(git(folders.api, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 2);
});

test('two repositories and a plain folder correlate only fresh submissions on the selected provider', async t => {
  const { folders, file, send, args, sessions, opened, discover, client, start } = setup(t);
  for (const [workspace, provider] of [['api', 'codex'], ['app', 'claude'], ['notes', 'claude']]) {
    const call = args(workspace, provider);
    const before = await send.run(call);
    assert.equal(before.status, 'review_required');
    const { tab, prompt } = opened.at(-1);
    assert.equal(tab.folder, folders[workspace]);
    assert.ok(prompt.includes(before.assignment));
    assert.deepEqual(await send.run(call), before);
    const claude = text => sessions.handle(tab.id, { session_id: workspace, prompt_id: 'p', cwd: tab.folder,
      hook_event_name: 'UserPromptSubmit', prompt: text }, '50' + opened.length);
    const codex = threadId => sessions.handleCodex(tab.id, { state: 'working', turnId: 'c', submitted: true,
      threadId, prompt, cwd: tab.folder }, '51');
    if (provider === 'codex') claude(prompt);
    else codex('wrong');
    assert.equal((await send.run(call)).conversation, null);
    if (provider === 'codex') codex('correct');
    else claude(prompt);
    const after = await send.run(call);
    assert.equal(after.status, 'started');
    assert.equal(after.assignment, before.assignment);
    const listed = discover.tools(client)[1].run().find(row => row.alias === workspace && row.provider === provider);
    assert.equal(after.conversation, listed.id);
    assert.deepEqual(await start().tools(client)[1].run(call), after);
    assert.equal((await send.run({ ...call, message: 'changed' })).status, 'conflict');
  }
  assert.equal(opened.length, 3);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Private prompt|codex:root|tokenHash|correct/);
});

test('Antigravity leaves one attributed draft without claiming a turn or asking for a report', async t => {
  const { args, send, opened, runtime, client, save, start, file } = setup(t);
  const request = args('notes', 'antigravity');
  const notes = client.workspaces.find(scope => scope.alias === 'notes');
  assert.equal(send.valid(request), true);
  notes.providers.push('antigravity');
  notes.actions.push('return_events');
  client.workspaces[0].actions.push('send_message');
  save();
  assert.equal((await send.run(request)).status, 'unsupported_provider');
  runtime.providers = () => ['antigravity', 'codex'];
  assert.equal((await send.run(args('app', 'antigravity'))).status, 'unsupported_provider');
  const result = await send.run(request);
  assert.equal(result.status, 'draft_ready');
  assert.equal(result.conversation, null);
  assert.equal(result.reply, undefined);
  assert.equal(opened[0].provider, 'antigravity');
  assert.equal(opened[0].prompt, '[Worktabs assignment ' + result.assignment + ' from main] Private prompt');
  assert.deepEqual(await send.run(request), result);
  assert.deepEqual(await start().tools(client)[1].run(request), result);
  assert.equal(opened.length, 1);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Private prompt/);
});

test('an unconfirmed Antigravity draft requires inspection and is never retried', async t => {
  const { args, send, runtime, client, save } = setup(t);
  runtime.providers = () => ['antigravity', 'codex'];
  client.workspaces.find(scope => scope.alias === 'notes').providers.push('antigravity');
  save();
  const request = args('notes', 'antigravity');
  let calls = 0;
  runtime.first = async () => { calls++; return false; };
  assert.equal((await send.run(request)).status, 'inspect_target');
  assert.equal((await send.run(request)).status, 'inspect_target');
  assert.equal(calls, 1);
});

// Both tools put the client's text where a person reads it, so they refuse the same characters.
test('the first message refuses the control characters that send_message refuses', t => {
  const { send, args, client, discover, router } = setup(t);
  const sender = { ...client, workspaces: client.workspaces.map(scope => ({ ...scope, actions: [...scope.actions, 'send_message'] })) };
  const message = discover.tools(sender, router.delivery).find(tool => tool.name === 'send_message');
  const both = text => [send.valid({ ...args('api'), message: text }),
    message.valid({ destination: 'a'.repeat(64), requestId: 'same', message: text })];
  for (const text of ['Plain', 'Two\nlines\tand a tab', '日本語 👩‍💻 é', 'שלום']) assert.deepEqual(both(text), [true, true], JSON.stringify(text));
  const refused = [0x00, 0x07, 0x08, 0x0b, 0x0c, 0x0d, 0x1b, 0x1f, 0x7f, 0x202a, 0x202e, 0x2066, 0x2069];
  for (const code of refused) assert.deepEqual(both('a' + String.fromCharCode(code) + 'b'), [false, false], code.toString(16));
});

test('a first message with Windows line breaks reaches the draft with plain ones', async t => {
  const { send, args, opened } = setup(t);
  const call = { ...args('api', 'claude'), message: 'First\r\nSecond' };
  assert.equal(send.valid(call), true);
  assert.equal((await send.run(call)).status, 'review_required');
  assert.ok(opened[0].prompt.endsWith('First\nSecond'));
});

test('reject path overrides, other clients, unsupported providers and revoked grants', async t => {
  const { send, args, client, save, runtime, grants, opened, router } = setup(t);
  assert.equal(send.valid({ ...args('api'), folder: 'outside' }), false);
  assert.equal(send.valid(args('..')), false);
  assert.equal(send.valid(args('api', 'unknown')), false);
  assert.equal((await send.run(args('other'))).status, 'unavailable');
  assert.equal((await send.run(args('notes'))).status, 'unsupported_provider');
  runtime.providers = () => ['claude'];
  assert.equal((await send.run(args('api'))).status, 'unsupported_provider');
  assert.deepEqual(router.tools({ ...client, parent: undefined }), []);
  client.parent.conversation = 'claude:other';
  save();
  assert.equal(readGrants(grants), null);
  assert.equal((await send.run(args('app', 'claude'))).status, 'unavailable');
  assert.equal(opened.length, 0);
});

test('wrong checkout plans and existing branches leave the worktree untouched', async t => {
  const { create, fresh, save, folders } = setup(t);
  for (const branch of ['surprise', 'main', 'new/task']) {
    fresh.checkout.branch = branch;
    if (branch === 'new/task') git(folders.api, 'branch', branch);
    save();
    assert.equal((await create.run({ workspace: 'fresh', requestId: branch.split('/')[0] })).status, 'inspect_target');
    assert.equal(fs.existsSync(folders.fresh), false);
  }
  assert.equal(git(folders.api, 'branch', '--list', 'surprise'), '');
});

test('timeout and restart cannot create a second conversation or attach an old row', async t => {
  const { runtime, args, sessions, client, start, send, folders, save, file } = setup(t);
  const call = args('api');
  sessions.handleCodex(folders.api, { threadId: 'old', cwd: folders.api, turnId: 'prior', state: 'done' }, '51');
  let count = 0;
  runtime.first = async (tab, prompt, provider, current) => {
    count++;
    const retry = await send.run(call);
    assert.equal(retry.status, 'opening');
    sessions.handleCodex(tab.id, { threadId: 'old', cwd: tab.folder, turnId: 'next',
      state: 'working', submitted: true, started: true, prompt }, '51');
    assert.equal((await send.run(call)).conversation, null);
    assert.equal((await start().tools(client)[1].run(call)).status, 'interrupted');
    client.workspaces = client.workspaces.filter(s => s.alias !== 'api');
    save();
    assert.equal(current(), false);
    return false;
  };
  assert.equal((await send.run(call)).status, 'unavailable');
  assert.equal(count, 1);
  fs.writeFileSync(file, '{');
  assert.equal((await start().tools(client)[1].run(args('app', 'claude'))).status, 'storage_error');
  assert.equal(count, 1);
});

// ENOSPC, because replaceFileSync waits and tries again after EPERM, EACCES or EBUSY on Windows.
function refuseSaves(t) {
  return t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
}

function refuseReads(t, file, name) {
  const real = fs[name];
  return t.mock.method(fs, name, (...args) => {
    if (args[0] === file) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return real(...args);
  });
}

test('a request that could not be recorded does nothing, and works once when repeated later', async t => {
  const { send, args, opened, start, client, file } = setup(t);
  const before = await send.run(args('app'));
  assert.equal(before.status, 'review_required');
  const refused = refuseSaves(t);
  for (let i = 0; i < 2; i++) assert.deepEqual(await send.run(args('api')), { status: 'storage_error' });
  assert.equal(opened.length, 1);
  refused.mock.restore();
  const later = await send.run(args('api'));
  assert.equal(later.status, 'review_required');
  assert.deepEqual(await send.run(args('api')), later);
  assert.equal((await send.run(args('app'))).status, 'review_required');
  assert.equal(opened.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2);
  assert.equal((await start().tools(client)[1].run(args('api'))).status, 'interrupted');
  assert.equal(opened.length, 2);
});

test('what changed while nothing could be saved is in the file after the next save', async t => {
  const { send, args, sessions, opened, start, client } = setup(t);
  const call = args('api');
  await send.run(call);
  const refused = refuseSaves(t);
  const { tab, prompt } = opened[0];
  sessions.handleCodex(tab.id, { state: 'working', turnId: 'c', submitted: true, threadId: 'child', prompt, cwd: tab.folder }, '51');
  // The receipt would be lost in a restart now.
  assert.equal((await send.run(call)).status, 'storage_error');
  refused.mock.restore();
  assert.equal((await send.run(args('app'))).status, 'review_required');
  assert.equal((await start().tools(client)[1].run(call)).status, 'started');
  assert.equal((await send.run(call)).status, 'started');
});

test('repeating a request writes what could not be saved before it answers', async t => {
  const { send, args, start, client, router } = setup(t);
  const call = args('api');
  const { tab } = (await send.run(call), [...router.pending.values()][0]);
  const refused = refuseSaves(t);
  router.clear(tab.id);
  assert.equal((await send.run(call)).status, 'storage_error');
  refused.mock.restore();
  assert.equal((await send.run(call)).status, 'interrupted');
  assert.equal((await start().tools(client)[1].run(call)).status, 'interrupted');
});

test('a ledger that cannot be read for a moment is not taken for a new or a damaged one', async t => {
  for (const name of ['lstatSync', 'readFileSync']) {
    const { send, args, opened, start, client, file } = setup(t);
    const call = args('api');
    const { assignment } = await send.run(call);
    const kept = fs.readFileSync(file, 'utf8');
    const refused = refuseReads(t, file, name);
    const restarted = start().tools(client)[1];
    assert.deepEqual(await restarted.run(call), { status: 'storage_error' });
    assert.deepEqual(await restarted.run(args('app')), { status: 'storage_error' });
    refused.mock.restore();
    assert.equal(fs.readFileSync(file, 'utf8'), kept);
    const receipt = await restarted.run(call);
    assert.equal(receipt.assignment, assignment);
    assert.equal(receipt.status, 'interrupted');
    assert.equal(opened.length, 1);
    assert.equal((await restarted.run(args('app'))).status, 'review_required');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2);
  }
});

test('a ledger that was there and goes missing is not taken for a new one', async t => {
  const { send, args, opened, start, client, file } = setup(t);
  const call = args('api');
  const { assignment } = await send.run(call);
  const refused = refuseReads(t, file, 'readFileSync');
  const restarted = start().tools(client)[1];
  assert.deepEqual(await restarted.run(call), { status: 'storage_error' });
  refused.mock.restore();
  // Another program replaces the file it held.
  fs.renameSync(file, file + '.old');
  for (const request of [call, args('app')]) assert.deepEqual(await restarted.run(request), { status: 'storage_error' });
  assert.equal(fs.existsSync(file), false);
  fs.renameSync(file + '.old', file);
  assert.equal((await restarted.run(call)).assignment, assignment);
  assert.equal(opened.length, 1);
});

test('a damaged ledger is never written and refuses every request', async t => {
  const { send, args, opened, start, client, file } = setup(t);
  await send.run(args('api'));
  const { entries } = JSON.parse(fs.readFileSync(file, 'utf8'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const text of ['', '{', '{"version":2,"entries":[]}', JSON.stringify({ version: 1, entries: [...entries, { key: 'x' }] })]) {
    fs.writeFileSync(file, text);
    const restarted = start().tools(client)[1];
    for (const workspace of ['api', 'app']) {
      assert.equal((await restarted.run(args(workspace))).status, 'storage_error');
      t.mock.timers.tick(60_000);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
  assert.equal(opened.length, 1);
});

function returns(t) {
  const f = setup(t);
  const { client, save, router, sessions, opened, send, args, dir } = f;
  const delivery = router.delivery;
  const frame = {};
  const sent = [];
  const link = { id: 'connection', send: async command => {
    sent.push(command);
    return { status: 'delivered', turn: 'wake-' + sent.length };
  } };
  delivery.inspect = async () => frame;
  delivery.links.get = (tab, owner) => tab === 'parent' && owner === '40' ? link : null;
  delivery.changed = () => {};
  for (const scope of client.workspaces) scope.actions.push(scope.alias === 'parent' ? 'send_message' : 'return_events');
  save();
  const cancel = router.tools(client).find(tool => tool.name === 'cancel_assignment');
  const capture = router.replies.capture.bind(router.replies);
  sessions.on('assignment-end', capture);
  const flush = async (instance = router) => {
    instance.replies.schedule();
    await new Promise(resolve => setImmediate(resolve));
  };
  const parent = (turnId = 'first', extra = {}) => sessions.handleCodex('parent', {
    threadId: 'root', cwd: dir, turnId, state: 'done', outcome: 'completed', ...extra,
  }, '40');
  const start = async (workspace, provider = 'codex') => {
    const call = args(workspace, provider);
    const { assignment, status } = await send.run(call);
    assert.equal(status, 'review_required');
    const { tab, prompt } = opened.at(-1);
    assert.ok(prompt.includes('Worktabs ' + assignment + ' result:'));
    const child = input => provider === 'codex'
      ? sessions.handleCodex(tab.id, { cwd: tab.folder, threadId: workspace, turnId: workspace, state: 'working', ...input }, '51')
      : sessions.handle(tab.id, { cwd: tab.folder, session_id: workspace, prompt_id: workspace, ...input }, '52');
    if (provider === 'codex') child({ started: true, submitted: true, prompt });
    else child({ hook_event_name: 'UserPromptSubmit', prompt });
    assert.equal((await send.run(call)).status, 'started');
    const finish = (text, extra = {}) => {
      const report = 'Worktabs ' + assignment + ' ' + text;
      child(provider === 'codex' ? { state: 'done', outcome: 'completed', report, ...extra }
        : { hook_event_name: 'Stop', last_assistant_message: report, ...extra });
    };
    return { assignment, child, finish, call };
  };
  return { ...f, delivery, frame, sent, link, parent, flush, cancel, delegate: start };
}

test('a busy parent receives simultaneous reports one by one on confirmed turns only', async t => {
  const { delegate, sent, parent, flush, send, file } = returns(t);
  const a = await delegate('api');
  const b = await delegate('notes', 'claude');
  a.finish('result: see example.json');
  b.finish('question: Which format?');
  await flush();
  assert.equal(sent.length, 0);
  parent();
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].threadId, 'root');
  assert.equal(sent[0].turnId, 'first');
  assert.equal(sent[0].content.message, 'Worktabs assignment ' + a.assignment + ' result: see example.json');
  assert.equal((await send.run(a.call)).reply, 'delivered');
  assert.equal((await send.run(b.call)).reply, 'queued');
  parent('wake-1', { started: true, state: 'working', outcome: undefined });
  await flush();
  assert.equal(sent.length, 1);
  parent('wake-1');
  await flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].turnId, 'wake-1');
  assert.match(sent[1].content.message, /question: Which format/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Which format|example.json|Private prompt/);
});

test('a lost acknowledgement survives a restart without waking the parent again', async t => {
  const { delegate, parent, sent, start, flush, link, client } = returns(t);
  const task = await delegate('api');
  parent();
  let release;
  link.send = command => new Promise(resolve => { sent.push(command); release = resolve; });
  task.finish('result: final');
  await flush();
  const recovered = start();
  await flush(recovered);
  assert.equal((await recovered.tools(client)[1].run(task.call)).reply, 'uncertain');
  release({ status: 'uncertain' });
  await flush();
  await flush(start());
  assert.equal(sent.length, 1);
});

test('a queued result survives a closed parent and disconnected panel until the same turn is available', async t => {
  const { delegate, tabs, parent, sent, start, delivery, flush, frame } = returns(t);
  const task = await delegate('api');
  parent();
  const tab = tabs.get('parent');
  tabs.delete('parent');
  task.finish('result: ready');
  await flush();
  const recovered = start();
  tabs.set('parent', { ...tab });
  delivery.inspect = async () => null;
  await flush(recovered);
  assert.equal(sent.length, 0);
  delivery.inspect = async () => frame;
  await flush(recovered);
  task.finish('result: duplicate');
  await flush(start());
  assert.equal(sent.length, 1);
});

test('ignore approvals, progress, plain completions, unrelated turns and cancelled assignments', async t => {
  const { delegate, sent, parent, cancel, flush } = returns(t);
  const a = await delegate('api');
  const b = await delegate('app');
  const c = await delegate('notes', 'claude');
  parent();
  a.child({ state: 'waiting', pending: [{ kind: 'approval', id: 1 }] });
  a.child({ state: 'working', report: 'Worktabs ' + a.assignment + ' result: progress' });
  b.finish('result: unrelated', { turnId: 'another' });
  c.finish('result: wrong', { agent_id: 'other' });
  await flush();
  assert.equal(sent.length, 0);
  a.child({ state: 'done', outcome: 'completed' });
  b.finish('result: do not forward\nprivate transcript');
  assert.equal(cancel.run({ requestId: 'notes' }).status, 'cancelled');
  c.finish('result: ignored');
  await flush();
  assert.equal(sent.length, 0);
});

test('recheck the parent turn and revocation after asynchronous panel inspection', async t => {
  for (const reason of ['revoked', 'turn', 'cancelled']) {
    const { delegate, parent, delivery, client, save, sent, frame, flush, cancel } = returns(t);
    const task = await delegate('api');
    parent();
    delivery.inspect = async () => {
      if (reason === 'turn') parent('other', { started: true });
      if (reason === 'revoked') { client.workspaces[1].actions.pop(); save(); }
      if (reason === 'cancelled') cancel.run({ requestId: 'api' });
      return frame;
    };
    task.finish('question: Proceed?');
    await flush();
    await flush();
    assert.equal(sent.length, 0);
  }
});

test('a subagent holds the report while an independent failure can proceed', async t => {
  const { delegate, parent, sent, flush } = returns(t);
  const a = await delegate('notes', 'claude');
  const b = await delegate('app');
  parent();
  a.child({ hook_event_name: 'SubagentStart', agent_id: 'helper' });
  a.finish('result: done');
  b.finish('result: ignored', { outcome: 'failed', state: 'error' });
  await flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0].content.message, /failure: The provider/);
  parent('wake-1', { started: true });
  a.child({ hook_event_name: 'SubagentStop', agent_id: 'helper' });
  await flush();
  assert.equal(sent.length, 2);
  assert.match(sent[1].content.message, /result: done/);
});

test('a reviewed first draft stays bound after its sibling wakes the parent', async t => {
  const { delegate, parent, flush, send, args, opened, sessions, sent } = returns(t);
  const a = await delegate('api');
  const call = args('app');
  await send.run(call);
  const { tab, prompt } = opened.at(-1);
  parent();
  a.finish('result: one');
  await flush();
  parent('wake-1', { started: true });
  sessions.handleCodex(tab.id, { cwd: tab.folder, threadId: 'app', turnId: 'app', state: 'working',
    started: true, submitted: true, prompt }, '51');
  assert.equal((await send.run(call)).status, 'started');
  assert.equal(sent.length, 1);
});

test('cancellation during checkout validation prevents a later draft or receipt', async t => {
  const { create, send, args, cancel, opened, start, client } = returns(t);
  assert.equal((await create.run({ workspace: 'fresh', requestId: 'new' })).status, 'created');
  const call = args('fresh');
  const opening = send.run(call);
  assert.equal(cancel.run({ requestId: call.requestId }).status, 'cancelled');
  assert.equal((await opening).status, 'cancelled');
  assert.equal(opened.length, 0);
  assert.equal((await start().tools(client)[1].run(call)).status, 'cancelled');
});

test('a report already posted to a Claude inbox can be neither cancelled nor sent again', async t => {
  const { delegate, parent, sent, link, delivery, cancel, flush } = returns(t);
  const task = await delegate('api');
  parent();
  link.send = command => new Promise(() => { sent.push(command); });
  task.finish('result: posted');
  await flush();
  // As Delivery.post leaves it once the lines are written, before the transcript confirms them.
  const posted = { assignment: task.assignment, via: 'inbox', status: 'pending', session: 'root-session', tabId: 'parent' };
  delivery.inbox.set(posted.session, posted);
  assert.equal(cancel.run({ requestId: 'api' }).status, 'sending');
  assert.equal(posted.status, 'pending');
  delivery.clear('parent');
  assert.equal(posted.status, 'uncertain');
});

// A Claude child started through the inbox of a new conversation (see Assignments.inboxStart).
// sessionsToStart: the conversations the chat starts, as IDs or [ID, SessionStart source].
function inboxSetup(t, { policy = 'accept', sessionsToStart = ['auto', 'asked'], post, base = setup, owner = index => '7' + index } = {}) {
  const f = base(t);
  const { EventEmitter } = require('node:events');
  const claude = Object.assign(new EventEmitter(), {
    sessions: new Map(),
    get(session, tabId, proc) {
      const inbox = this.sessions.get(session);
      return inbox && inbox.tabId === tabId && inbox.proc === proc ? inbox : null;
    },
    posted: [],
    post: post || (async (inbox, text) => { claude.posted.push([inbox, text]); }),
  });
  f.router.delivery.inboxes.set('claude', claude);
  f.router.delivery.policy = async () => policy;
  const fresh = [];
  f.runtime.fresh = async (tab, current) => {
    assert.equal(current(), true);
    fresh.push(tab);
    sessionsToStart.forEach((start, index) => setTimeout(() => {
      const [session, source] = Array.isArray(start) ? start : [start, 'startup'];
      const proc = owner(index);
      claude.sessions.set(session, { tabId: tab.id, proc, socket: '/s', token: 't' });
      f.sessions.handle(tab.id, { session_id: session, hook_event_name: 'SessionStart', source, cwd: tab.folder }, proc);
      claude.emit('session', tab.id, proc, session, source);
    }, 5 * index));
    return true;
  };
  const router = new Assignments({ file: f.file, delivery: f.router.delivery, tabs: f.tabs, sessions: f.sessions, runtime: f.runtime,
    timing: { quiet: 30, limit: 1000, confirm: 1000 } });
  f.sessions.on('submitted', router.submitted.bind(router));
  f.sessions.on('assignment-end', (...end) => { router.replies.capture(...end); router.ended(...end); });
  const send = router.tools(f.client)[1];
  return { ...f, router, send, claude, fresh };
}

test('a Claude child takes its assignment through the inbox of the conversation opened for it, with no draft', async t => {
  const { send, args, claude, fresh, opened, sessions, router, folders } = inboxSetup(t);
  const call = args('notes', 'claude');
  const first = await send.run(call);
  assert.equal(first.status, 'pending');
  assert.equal(opened.length, 0);
  assert.equal(fresh.length, 1);
  // The conversation asked for starts after the one the chat may start of its own.
  const [[inbox, text]] = claude.posted;
  assert.equal(inbox.proc, '71');
  assert.match(text, new RegExp(`^Message from main through Worktabs \\(Worktabs assignment\\)\\.\\n\\n\\[Worktabs assignment ${first.assignment} from main\\] Private prompt\\n\\n\\[worktabs-delivery `));
  // The turn the message starts claims it once the transcript shows the marker.
  const tab = fresh[0];
  sessions.handle(tab.id, { session_id: 'asked', prompt_id: 'peer', hook_event_name: 'UserPromptSubmit', prompt: 'wrapped', cwd: folders.notes }, '71');
  assert.equal((await send.run(call)).status, 'pending');
  router.observePeer(sessions.sessions.get('asked'), [{ sessionId: 'auto', message: { content: text } }]);
  assert.equal((await send.run(call)).status, 'pending');
  router.observePeer(sessions.sessions.get('asked'), [{ sessionId: 'asked', promptId: 'peer', message: { content: `Another Claude session sent a message:\n${text}` } }]);
  const started = await send.run(call);
  assert.equal(started.status, 'started');
  assert.ok(started.conversation);
});

test('a Claude child is claimed by a prompt that carries its marker, and keeps a report sent before the transcript confirms it', async t => {
  const quick = inboxSetup(t);
  const call = quick.args('notes', 'claude');
  assert.equal((await quick.send.run(call)).status, 'pending');
  const [[, text]] = quick.claude.posted;
  const handle = (f, input) => f.sessions.handle(f.fresh[0].id, { session_id: 'asked', prompt_id: 'peer', cwd: f.folders.notes, ...input }, '71');
  handle(quick, { hook_event_name: 'UserPromptSubmit', prompt: 'typed by hand' });
  assert.equal((await quick.send.run(call)).status, 'pending');
  handle(quick, { hook_event_name: 'UserPromptSubmit', prompt_id: 'inbox', prompt: text });
  assert.equal((await quick.send.run(call)).status, 'started');

  // The idle parent gets the report as soon as the transcript confirms it: nothing else changes.
  const f = inboxSetup(t, { base: returns });
  f.parent();
  await f.flush(f.router);
  const second = f.args('notes', 'claude');
  const { assignment, status } = await f.send.run(second);
  assert.equal(status, 'pending');
  handle(f, { hook_event_name: 'UserPromptSubmit', prompt: 'wrapped' });
  handle(f, { hook_event_name: 'Stop', last_assistant_message: `Worktabs ${assignment} result: done early` });
  assert.equal((await f.send.run(second)).status, 'pending');
  f.router.observePeer(f.sessions.sessions.get('asked'), [{ sessionId: 'asked', promptId: 'peer', message: { content: f.claude.posted[0][1] } }]);
  assert.equal((await f.send.run(second)).status, 'started');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].content.message, /result: done early/);

  // A turn started after the assignment's is not the assignment's, even when the transcript
  // confirms the message only then.
  const late = inboxSetup(t);
  const third = late.args('notes', 'claude');
  assert.equal((await late.send.run(third)).status, 'pending');
  handle(late, { hook_event_name: 'UserPromptSubmit', prompt: 'wrapped' });
  handle(late, { hook_event_name: 'Stop', last_assistant_message: 'done' });
  handle(late, { hook_event_name: 'UserPromptSubmit', prompt_id: 'human', prompt: 'typed by hand' });
  late.router.observePeer(late.sessions.sessions.get('asked'), [{ sessionId: 'asked', promptId: 'peer', message: { content: late.claude.posted[0][1] } }]);
  assert.equal((await late.send.run(third)).status, 'pending');
});

test('a Claude assignment checks the opened tab’s policy before posting', async t => {
  const { send, args, opened, claude, router, folders } = inboxSetup(t);
  router.delivery.policy = async tab => tab.folder === folders.notes ? 'hold' : 'accept';
  assert.equal((await send.run(args('notes', 'claude'))).status, 'review_required');
  assert.equal(opened.length, 1);
  assert.equal(claude.posted.length, 0);
});

test('a Claude child gets a draft when its settings hold messages, no new conversation starts or nothing reaches its inbox', async t => {
  for (const options of [{ policy: 'hold' }, { sessionsToStart: [] }, { post: async () => { throw Error('ENOENT'); } }]) {
    const { send, args, opened, claude } = inboxSetup(t, options);
    assert.equal((await send.run(args('notes', 'claude'))).status, 'review_required');
    assert.equal(opened.length, 1);
    assert.equal(claude.posted.length, 0);
  }
  // A conversation that already has a turn is not the new one.
  const busy = inboxSetup(t, { sessionsToStart: ['used'] });
  busy.claude.once('session', (tabId, proc, session) => busy.sessions.handle(tabId,
    { session_id: session, prompt_id: 'mine', hook_event_name: 'UserPromptSubmit', prompt: 'typed', cwd: busy.folders.notes }, proc));
  assert.equal((await busy.send.run(busy.args('notes', 'claude'))).status, 'review_required');
  assert.equal(busy.claude.posted.length, 0);
  // A resumed conversation has a history the assignment was not meant to see, so the one before it
  // gets the message, and a conversation known before the request gets none.
  const resumed = inboxSetup(t, { sessionsToStart: ['auto', ['old', 'resume']] });
  assert.equal((await resumed.send.run(resumed.args('notes', 'claude'))).status, 'pending');
  assert.equal(resumed.claude.posted[0][0].proc, '70');
  const known = inboxSetup(t, { sessionsToStart: ['seen'] });
  known.claude.sessions.set('seen', { tabId: 'elsewhere', proc: '1' });
  assert.equal((await known.send.run(known.args('notes', 'claude'))).status, 'review_required');
  assert.equal(known.claude.posted.length, 0);
  // Codex keeps its draft.
  const codex = inboxSetup(t);
  assert.equal((await codex.send.run(codex.args('app', 'codex'))).status, 'review_required');
  assert.equal(codex.fresh.length, 0);
});

test('an inbox assignment the transcript never confirms asks for inspection, and a restart marks it interrupted', async t => {
  const { send, args, start, client } = inboxSetup(t);
  const call = args('notes', 'claude');
  assert.equal((await send.run(call)).status, 'pending');
  assert.equal((await start().tools(client)[1].run(call)).status, 'interrupted');
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal((await send.run(call)).status, 'inspect_target');
});

test('a Claude child whose tab never gets ready asks for inspection without waiting again for a draft', async t => {
  const { send, args, opened, runtime } = inboxSetup(t);
  runtime.fresh = async () => null;
  assert.equal((await send.run(args('notes', 'claude'))).status, 'inspect_target');
  assert.equal(opened.length, 0);
});

// A Codex tab whose wrapper connected to Worktabs as process 51 (or several processes) and answers
// a start with `answer`.
function codexSetup(t, { answer = { status: 'delivered', thread: 'th', turn: 'first' }, procs = ['51'], shown = true, base = setup, early = null } = {}) {
  const f = base(t);
  const starts = [], revealed = [];
  f.runtime.show = async (tab, current) => {
    assert.equal(current(), true);
    const links = new Map(procs.map(proc => [proc, { send: async command => { starts.push([proc, command]); await early?.(command); return answer; } }]));
    f.router.delivery.links.runs.set(tab.id, { key: 'k', links });
    return shown;
  };
  f.runtime.reveal = (tab, thread) => revealed.push(thread);
  const router = new Assignments({ file: f.file, delivery: f.router.delivery, tabs: f.tabs, sessions: f.sessions, runtime: f.runtime,
    timing: { quiet: 30, limit: 1000, confirm: 1000 } });
  f.sessions.on('submitted', router.submitted.bind(router));
  f.sessions.on('change', router.changed.bind(router));
  f.sessions.on('assignment-end', (...end) => { router.replies.capture(...end); router.ended(...end); });
  const send = router.tools(f.client)[1];
  const thread = input => f.sessions.handleCodex(f.folders.app, { cwd: f.folders.app, threadId: 'th', turnId: 'first', ...input }, procs[0]);
  return { ...f, router, send, starts, revealed, thread };
}

test('a Codex child starts in a thread its wrapper opens, with no draft, and is the turn the wrapper reports', async t => {
  const { send, args, starts, revealed, opened, thread, folders } = codexSetup(t);
  const call = args('app', 'codex');
  const first = await send.run(call);
  assert.equal(first.status, 'pending');
  assert.equal(opened.length, 0);
  const [[proc, command]] = starts;
  assert.equal(proc, '51');
  assert.equal(command.type, 'start');
  assert.equal(command.cwd, folders.app);
  assert.match(command.text, new RegExp(`^\\[Worktabs assignment ${first.assignment} from main\\] Private prompt$`));
  assert.equal(command.title, 'Private prompt');
  assert.deepEqual(revealed, ['th']);
  // Another turn of that thread is not the assignment's.
  thread({ turnId: 'other', state: 'working', started: true });
  assert.equal((await send.run(call)).status, 'pending');
  thread({ state: 'working', started: true });
  const started = await send.run(call);
  assert.equal(started.status, 'started');
  assert.ok(started.conversation);
});

test('a Codex child is titled with the first line of its message, shortened', async t => {
  for (const [message, title] of [
    ['\n  Fix   the build\nthen report', 'Fix the build'],
    ['x'.repeat(100), 'x'.repeat(79) + '…'],
  ]) {
    const { send, args, starts } = codexSetup(t);
    await send.run({ ...args('app', 'codex'), message });
    assert.equal(starts[0][1].title, title);
  }
});

test('a Codex child takes a first message with line breaks as JSON text', async t => {
  const { send, args, starts } = codexSetup(t);
  const { assignment } = await send.run({ ...args('app', 'codex'), message: 'one\ntwo' });
  assert.equal(starts[0][1].text, `[Worktabs assignment ${assignment} from main] ${JSON.stringify('one\ntwo')}`);
});

test('a Codex child gets a draft when its wrapper cannot start it, and asks for inspection when it may have started', async t => {
  for (const options of [{ answer: { status: 'unavailable' } }, { answer: { status: 'busy' } }, { procs: [] }, { procs: ['51', '52'] }, { shown: false }]) {
    const { send, args, opened } = codexSetup(t, options);
    assert.equal((await send.run(args('app', 'codex'))).status, 'review_required');
    assert.equal(opened.length, 1);
  }
  for (const options of [{ answer: { status: 'uncertain' } }, { shown: null }]) {
    const { send, args, opened } = codexSetup(t, options);
    assert.equal((await send.run(args('app', 'codex'))).status, 'inspect_target');
    assert.equal(opened.length, 0);
  }
});

test('a Codex child is shown even when its prompt turns up before the receipt', async t => {
  // The thread's events and the receipt come over separate requests.
  const f = codexSetup(t, { early: command => f.thread({ state: 'working', started: true, submitted: true, prompt: command.text }) });
  assert.equal((await f.send.run(f.args('app', 'codex'))).status, 'started');
  assert.deepEqual(f.revealed, ['th']);
});

test('a Codex child that reports before its thread turns up keeps the report', async t => {
  const f = codexSetup(t, { base: returns });
  f.parent();
  await f.flush(f.router);
  const call = f.args('app', 'codex');
  const { assignment, status } = await f.send.run(call);
  assert.equal(status, 'pending');
  f.thread({ started: true, state: 'done', outcome: 'completed', report: `Worktabs ${assignment} result: done early` });
  assert.equal((await f.send.run(call)).status, 'started');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].content.message, /result: done early/);
});

const distro = 'Ubuntu-24.04';
const wslFolder = '\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\My App';
const linuxFolder = '/home/me/My App';
const owner = index => 'wsl:' + distro + ':7' + index;

// Use the same expanded grant on every test host. A Windows UNC path is not absolute on POSIX.
function grantWsl(t, f) {
  f.folders.app = wslFolder;
  const grant = f.client.workspaces.find(scope => scope.alias === 'app');
  grant.folder = wslFolder;
  f.delivery.read = () => ({ port: 4000, clients: [f.client] });
  const target = wslDistro(distro);
  t.mock.method(target, 'exec', async () => linuxFolder + '\n');
  return grant;
}

test('a Codex child runs once in its granted WSL folder and reports to its parent', async t => {
  const f = codexSetup(t, { base: returns, procs: [owner(1)] });
  grantWsl(t, f);
  const call = f.args('app');
  const { assignment, status } = await f.send.run(call);
  assert.equal(status, 'pending');
  assert.equal(f.starts[0][1].cwd, linuxFolder);
  f.thread({ started: true, state: 'working' });
  f.parent();
  f.thread({ state: 'done', outcome: 'completed', report: 'Worktabs ' + assignment + ' result: done in WSL' });
  await f.flush(f.router);
  assert.equal((await f.send.run(call)).reply, 'delivered');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].content.message, /result: done in WSL$/);
  assert.equal(f.starts.length, 1);
  assert.equal(f.opened.length, 0);
});

test('a Claude child takes the WSL inbox message once and reports to its parent', async t => {
  const f = inboxSetup(t, { base: returns, owner });
  grantWsl(t, f);
  const call = f.args('app', 'claude');
  const { assignment, status } = await f.send.run(call);
  assert.equal(status, 'pending');
  const [[inbox, prompt]] = f.claude.posted;
  assert.equal(inbox.proc, owner(1));
  const hook = input => f.sessions.handle(f.fresh[0].id, {
    session_id: 'asked', prompt_id: 'peer', cwd: wslFolder, ...input,
  }, inbox.proc);
  hook({ hook_event_name: 'UserPromptSubmit', prompt });
  f.parent();
  hook({ hook_event_name: 'Stop', last_assistant_message: 'Worktabs ' + assignment + ' result: done in WSL' });
  await f.flush(f.router);
  assert.equal((await f.send.run(call)).reply, 'delivered');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].content.message, /result: done in WSL$/);
  assert.equal(f.claude.posted.length, 1);
  assert.equal(f.opened.length, 0);
});

test('a local or another distribution’s process cannot take a WSL assignment', async t => {
  const codex = codexSetup(t, { base: returns, procs: ['wsl:Other:50'] });
  grantWsl(t, codex);
  assert.equal((await codex.send.run(codex.args('app'))).status, 'unavailable');
  assert.equal(codex.starts.length, 0);
  assert.equal(codex.opened.length, 0);
  const claude = inboxSetup(t, { base: returns });
  grantWsl(t, claude);
  assert.equal((await claude.send.run(claude.args('app', 'claude'))).status, 'unavailable');
  assert.equal(claude.claude.posted.length, 0);
  assert.equal(claude.opened.length, 0);
});

test('WSL starts refuse other shares, aliases and missing folders', async t => {
  const f = codexSetup(t, { base: returns, procs: [owner(1)] });
  const grant = grantWsl(t, f);
  const folders = ['\\\\fileserver\\share\\app', '\\\\wsl.localhost\\Ubuntu-24.04\\mnt\\c\\app',
    wslFolder + '\\..\\My App', wslFolder + '\\link'];
  for (const [i, folder] of folders.entries()) {
    grant.folder = folder;
    assert.equal((await f.send.run({ ...f.args('app'), requestId: String(i) })).status, 'unavailable');
  }
  grant.folder = wslFolder;
  wslDistro(distro).exec.mock.mockImplementation(async () => { throw Error('missing'); });
  assert.equal((await f.send.run(f.args('app'))).status, 'unavailable');
  assert.equal(f.tabs.size, 1);
  assert.equal(f.starts.length, 0);
});

test('WSL delivery rechecks the grant and folder after waiting for the wrapper', async t => {
  for (const change of ['provider', 'link', 'cancelled', 'interrupted']) {
    const f = codexSetup(t, { base: returns, procs: [owner(1)] });
    const grant = grantWsl(t, f);
    const show = f.runtime.show;
    f.runtime.show = async (...args) => {
      const shown = await show(...args);
      wslDistro(distro).exec.mock.mockImplementation(async () => {
        if (change === 'provider') grant.providers = ['claude'];
        if (change === 'cancelled') f.router.cancel(f.client, 'app');
        if (change === 'interrupted') f.router.clear(wslFolder);
        return change === 'link' ? '/other\n' : linuxFolder + '\n';
      });
      return shown;
    };
    const expected = ['provider', 'link'].includes(change) ? 'unavailable' : change;
    assert.equal((await f.send.run(f.args('app'))).status, expected);
    assert.equal(f.starts.length, 0);
    assert.equal(f.opened.length, 0);
  }
});

test('a WSL child checks the fresh Claude session folder and respects a project hold', async t => {
  const f = inboxSetup(t, { base: returns, owner });
  grantWsl(t, f);
  f.claude.on('session', (_tab, _proc, id) => { f.sessions.sessions.get(id).cwd = wslFolder + '\\other'; });
  assert.equal((await f.send.run(f.args('app', 'claude'))).status, 'unavailable');
  assert.equal(f.claude.posted.length, 0);
  assert.equal(f.opened.length, 0);
  f.delivery.policy = async () => 'hold';
  const held = await f.send.run({ ...f.args('app', 'claude'), requestId: 'held' });
  assert.equal(held.status, 'review_required');
  assert.equal(f.claude.posted.length, 0);
  assert.equal(f.opened.length, 1);
});

test('a report waits while its delivery cannot be recorded, and is sent once afterwards', async t => {
  const { delegate, parent, sent, flush, send } = returns(t);
  const task = await delegate('api');
  parent();
  const refused = refuseSaves(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  task.finish('result: done');
  for (let i = 0; i < 3; i++) await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(sent.length, 0);
  refused.mock.restore();
  // Not flush(), which schedules: the ledger's own retry must send the report.
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.match(sent[0].content.message, /result: done/);
  assert.equal((await send.run(task.call)).reply, 'delivered');
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(sent.length, 1);
});

test('a report is not sent when the disk refuses just before it would be', async t => {
  const { delegate, parent, sent, flush, delivery, frame, file } = returns(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await delegate('api').then(task => { parent(); task.finish('result: done'); });
  let refused;
  delivery.inspect = async () => {
    refused ||= refuseSaves(t);
    return frame;
  };
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(sent.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries[0].reply.state, 'queued');
  refused.mock.restore();
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(sent.length, 1);
});

test('a report or a cancellation finds its assignment in a ledger that could not be read at first', async t => {
  for (const action of ['report', 'cancel']) {
    const { delegate, parent, sent, flush, start, client, file, sessions, router } = returns(t);
    const task = await delegate('api');
    router.replies.closed = true;
    sessions.removeAllListeners('assignment-end');
    const refused = refuseReads(t, file, 'readFileSync');
    const restarted = start();
    const cancel = restarted.tools(client).find(tool => tool.name === 'cancel_assignment');
    assert.equal(cancel.run({ requestId: 'api' }).status, 'storage_error');
    sessions.on('assignment-end', (...end) => restarted.replies.capture(...end));
    refused.mock.restore();
    parent();
    if (action === 'cancel') assert.equal(cancel.run({ requestId: 'api' }).status, 'cancelled');
    task.finish('result: done');
    for (let i = 0; i < 3; i++) await flush(restarted);
    assert.equal(sent.length, action === 'report' ? 1 : 0);
  }
});

test('a sent report whose receipt could not be recorded is not sent again after a restart', async t => {
  const { delegate, parent, sent, flush, start, client, link } = returns(t);
  const task = await delegate('api');
  parent();
  let refused;
  link.send = async command => {
    sent.push(command);
    refused = refuseSaves(t);
    return { status: 'delivered', turn: 'wake' };
  };
  task.finish('result: done');
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(sent.length, 1);
  refused.mock.restore();
  const restarted = start();
  await flush(restarted);
  assert.equal((await restarted.tools(client)[1].run(task.call)).reply, 'uncertain');
  assert.equal(sent.length, 1);
});
