// The pull requests a conversation is linked to: from the agents' records to the row and tabs.json.
const assert = require('node:assert/strict');
const test = require('node:test');
const { CodexObserver } = require('../src/codex/codex-events');
const { ClaudeObserver, TITLE_TAIL_BYTES } = require('../src/conversations/claude-observer');
const { ConversationStore } = require('../src/conversations/conversation-store');

const pull = (number, repo = 'octo/site') => `https://github.com/${repo}/pull/${number}`;
const link = (url) => ({ type: 'pr-link', sessionId: 'chat', prNumber: 1, prUrl: url, prRepository: 'octo/site', timestamp: '2026-01-01T00:00:00Z' });
const lines = (...records) => Buffer.from(records.map((record) => `${typeof record === 'string' ? record : JSON.stringify(record)}\n`).join(''));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

function claude(transcript) {
  const store = new ConversationStore();
  const file = { bytes: transcript, reads: [], fail: false, hold: null,
    // Reading back starts with a large read from the start. The line cut by the first tail is read in small ones.
    isBack: (start, end) => start === 0 && end > 64 * 1024 };
  const observer = new ClaudeObserver(store, {
    size: () => file.bytes.length, alive: () => true, schedule: () => null, cancel: () => {},
    range: async (_path, start, end) => {
      file.reads.push([start, end]);
      if (file.isBack(start, end)) {
        if (file.fail) throw new Error('unreadable');
        await file.hold;
      }
      return file.bytes.subarray(start, end);
    },
  }).start();
  const hook = (hook_event_name) => store.handle('tab', { hook_event_name, session_id: 'chat', transcript_path: 'transcript', prompt: 'go' }, '1');
  hook('UserPromptSubmit');
  return { store, file, observer, hook, shown: () => store.displayRows('tab')[0].pullUrls };
}

test('a conversation keeps the pull requests of every repository its transcript links, each once', async () => {
  const f = claude(lines(link(pull(1)), link(pull(1, 'octo/tools')), link(pull(2)), link(pull(1).replace('octo', 'Octo'))));
  await settle();
  assert.deepEqual(f.shown(), [pull(1), pull(1, 'octo/tools'), pull(2)]);
  const changes = [];
  f.store.on('change', (tab) => changes.push(tab));
  f.file.bytes = Buffer.concat([f.file.bytes, lines(link(pull(2)))]);
  await f.observer.poll();
  assert.deepEqual(changes, []);
  f.file.bytes = Buffer.concat([f.file.bytes, lines(link(pull(3)))]);
  await f.observer.poll();
  assert.deepEqual(changes, ['tab']);
  assert.deepEqual(f.shown().at(-1), pull(3));
});

test('a record of another form links nothing', async () => {
  const wrong = [undefined, 7, '', 'octo/site#1', 'http://github.com/octo/site/pull/1', `${pull(1)}/files`, pull(0), pull('x'),
    `https://user@github.com/octo/site/pull/1`, 'https://github.com/octo/../pull/1', 'https://github.com/a b/site/pull/1',
    'https://github.com:99999/octo/site/pull/1', 'https://github.com:443/octo/site/pull/1', 'https://256.1.1.1/octo/site/pull/1',
    'https://0x7f000001/octo/site/pull/1', 'https://xn--a/octo/site/pull/1', `https://github.com/octo/${'x'.repeat(300)}/pull/1`, `${pull(1)}\n${pull(2)}`];
  const f = claude(lines(...wrong.map(link), '{"type":"pr-link","prUrl":', { type: 'user', message: `"type":"pr-link" ${pull(9)}` }, { type: 'pr-link' }));
  await settle();
  assert.equal(f.shown(), undefined);
  assert.deepEqual(f.store.pullsOf('tab', 'chat'), []);
});

test('links before the part of a long transcript read first are read back, in their order', async () => {
  const text = (bytes) => ({ type: 'user', message: 'x'.repeat(bytes) });
  // The second link crosses the end of the first chunk, and the text after it spans three.
  const early = lines(link(pull(1)), text(1024 * 1024 - 300), link(pull(2, 'octo/tools')), text(2.5 * 1024 * 1024), link(pull(3)));
  const f = claude(Buffer.concat([early, lines(text(TITLE_TAIL_BYTES - 500), link(pull(4)))]));
  await settle();
  assert.deepEqual(f.shown(), [pull(1), pull(2, 'octo/tools'), pull(3), pull(4)]);
  const reads = f.file.reads.length;
  f.file.bytes = Buffer.concat([f.file.bytes, lines(link(pull(5)))]);
  await f.observer.poll();
  await settle();
  assert.equal(f.file.reads.length, reads + 1);
  assert.equal(f.shown().length, 5);
});

test('a link is found wherever a chunk cuts its line', async () => {
  const record = lines(link(pull(1)));
  for (const before of [0, 1, record.length - 1, record.length]) {
    const start = lines({ type: 'user', message: 'x'.repeat(1024 * 1024 - 28 - before) });
    const f = claude(Buffer.concat([start, record, lines({ type: 'user', message: 'x'.repeat(TITLE_TAIL_BYTES) })]));
    await settle();
    assert.deepEqual(f.shown(), [pull(1)], `${before} bytes before the cut`);
  }
});

test('reading back starts over after a failure, and after the session ended meanwhile', async () => {
  const transcript = () => lines(link(pull(1)), { type: 'user', message: 'x'.repeat(TITLE_TAIL_BYTES) });
  const failed = claude(transcript());
  failed.file.fail = true;
  await settle();
  assert.equal(failed.shown(), undefined);
  failed.file.fail = false;
  await failed.observer.poll();
  await settle();
  assert.deepEqual(failed.shown(), [pull(1)]);

  const ended = claude(transcript());
  ended.hook('SessionEnd');
  await settle();
  assert.equal(ended.shown(), undefined);
  ended.hook('UserPromptSubmit');
  await settle();
  assert.deepEqual(ended.shown(), [pull(1)]);
});

test('reading back that the end of the session cut short starts over when it is resumed', async () => {
  const f = claude(lines({ type: 'user', message: 'x'.repeat(2 * 1024 * 1024) }, link(pull(1)), { type: 'user', message: 'x'.repeat(TITLE_TAIL_BYTES) }));
  let release;
  f.file.hold = new Promise((resolve) => { release = resolve; });
  await settle();
  f.hook('SessionEnd');
  release();
  await settle();
  f.hook('UserPromptSubmit');
  await settle();
  assert.deepEqual(f.shown(), [pull(1)]);
});

test('a slow read back is not started again by the polls meanwhile', async () => {
  const f = claude(lines(link(pull(1)), { type: 'user', message: 'x'.repeat(TITLE_TAIL_BYTES) }));
  let release;
  f.file.hold = new Promise((resolve) => { release = resolve; });
  await settle();
  await f.observer.poll();
  await f.observer.poll();
  assert.equal(f.file.reads.filter((read) => f.file.isBack(...read)).length, 1);
  release();
  await settle();
  assert.deepEqual(f.shown(), [pull(1)]);
});

test('the links survive a restart, and what the saved file has besides them is left out', () => {
  const store = new ConversationStore();
  store.handle('tab', { hook_event_name: 'UserPromptSubmit', session_id: 'chat', prompt: 'go' }, '1');
  store.linked(store.sessions.get('chat'), Array.from({ length: 120 }, (_, i) => pull(i + 1)));
  const [saved] = JSON.parse(JSON.stringify(store.history('tab')));
  assert.equal(saved.pulls.length, 100);
  const restored = new ConversationStore();
  restored.restoreHistory('tab', [saved, { ...saved, sessionId: 'odd', pulls: [pull(1), 'javascript:alert(1)', null, { url: pull(2) }] },
    { ...saved, sessionId: 'none', pulls: 'nope' }]);
  const rows = restored.displayRows('tab').map((row) => row.pullUrls);
  assert.deepEqual([rows[0].length, rows[0][0], rows[0].at(-1)], [100, pull(21), pull(120)]);
  assert.deepEqual(rows.slice(1), [[pull(1)], undefined]);
  assert.equal(restored.linkedPulls('tab').length, 101);
  restored.archive('tab', 'chat');
  assert.deepEqual(restored.linkedPulls('tab'), [pull(1)]);
});

test('Codex links what gh pr create printed, on the row of the thread that a subagent works for', () => {
  const store = new ConversationStore();
  const observer = new CodexObserver((event) => store.handleCodex('tab', event, '100'));
  const send = (threadId, method, params = {}) => observer.server({ method, params: { threadId, ...params } });
  const run = (threadId, item) => send(threadId, 'item/completed', { turnId: 'turn', item: { id: `cmd-${Math.random()}`, type: 'commandExecution', status: 'completed',
    exitCode: 0, command: 'gh pr create --fill', aggregatedOutput: `Creating pull request\n${pull(1)}\n`, ...item } });
  send('parent', 'turn/started', { turn: { id: 'turn' } });
  run('parent', { command: 'cat notes.md' });
  run('parent', { exitCode: 1 });
  run('parent', { status: 'failed' });
  run('parent', { aggregatedOutput: `See ${pull(1)} for more` });
  assert.equal(store.displayRows('tab')[0].pullUrls, undefined);
  run('parent', {});
  run('parent', { command: '"C:\\Program Files\\GitHub CLI\\gh.exe" pr create -t x', aggregatedOutput: `${pull(1, 'octo/tools')}\r\n` });
  send('child', 'thread/started', { thread: { id: 'child', parentThreadId: 'parent', source: { subAgent: { thread_spawn: { parent_thread_id: 'parent' } } } } });
  send('child', 'turn/started', { turn: { id: 'turn' } });
  run('child', { aggregatedOutput: pull(7) });
  const [parent] = store.displayRows('tab');
  assert.deepEqual(parent.pullUrls, [pull(1), pull(1, 'octo/tools'), pull(7)]);
  assert.deepEqual(store.pullsOf('tab', parent.id), parent.pullUrls);
});
