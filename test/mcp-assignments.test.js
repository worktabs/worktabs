const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');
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
