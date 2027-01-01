const assert = require('node:assert/strict');
const test = require('node:test');
const { createConversationOpening } = require('../src/conversations/conversation-opening');
const { runCheckOf } = require('./support');

const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

function setup(overrides = {}) {
  const tabs = new Map([['tab', { id: 'tab', server: 'running' }], ['other', { id: 'other', server: 'running' }]]);
  const runs = new Map([['tab', {}], ['other', {}]]);
  const helpers = new Map([['tab', {}]]);
  const calls = [];
  const seen = [];
  const warnings = [];
  const timers = new Map();
  let selected = 'tab';
  let timerId = 0;
  let service;
  const conversations = [
    { id: 'one', threadId: 'thread-one', agent: 'codex' },
    { id: 'two', threadId: 'thread-two', agent: 'codex' },
    { id: 'temporary', threadId: 'temporary', agent: 'codex', ephemeral: true },
    { id: 'claude', agent: 'claude' },
  ];
  service = createConversationOpening({
    tabs, helpers, sessions: { conversations: () => conversations, markSeen: (...args) => { seen.push(args); return true; } },
    activeId: () => selected, runCheck: runCheckOf(tabs, runs),
    openTab: (folder, options) => { calls.push(['open', folder, options]); return 'tab'; },
    tabAgent: (tab) => tab.provider || 'claude',
    activateTab: (id) => {
      if (selected !== id) service.cancelPending(tabs.get(selected));
      selected = id;
    },
    callHelper: async (...args) => { calls.push(['helper', ...args]); return { opened: true }; },
    readTheme: (tab) => calls.push(['theme', tab.id]),
    startFirstConversation: (tab, prompt) => calls.push(['first', tab.id, prompt]),
    showAgentChat: (tab) => calls.push(['chat', tab.id]), read: async () => ['thread-one'],
    focused: () => true, messageBox: async (options) => warnings.push(options),
    pushState: () => calls.push(['push']), refreshSeen: () => calls.push(['seen']),
    schedule: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    cancel: (id) => timers.delete(id), ...overrides,
  });
  return { service, tabs, runs, helpers, calls, seen, warnings, timers, select: (id) => { selected = id; } };
}

test('New chat activates the project and requests a fresh blank chat for its agent', async () => {
  for (const agent of ['claude', 'codex', 'antigravity']) {
    const h = setup();
    h.select('other');
    h.tabs.get('tab').provider = agent;
    assert.equal(await h.service.newChat('/folder'), true);
    assert.deepEqual(h.calls, [
      ['open', '/folder', { activate: false }],
      ['helper', 'tab', '/new-conversation', { agent, fresh: true }, { result: agent === 'codex', ...(agent === 'antigravity' ? { timeout: 60000 } : {}) }],
    ]);
    assert.deepEqual(h.seen, []);
    assert.equal(h.timers.size, 0);
  }
});

test('New chat explains when no enabled agent can run in the selected tab', async () => {
  const h = setup({ tabAgent: () => null });
  assert.equal(await h.service.newChat('/folder'), false);
  assert.equal(h.calls.some(([action]) => action === 'helper'), false);
  assert.equal(h.warnings.length, 1);
});

test('New chat and history supersede each other while the helper starts', async () => {
  for (const fresh of [true, false]) {
    const h = startup();
    h.tab.server = 'starting';
    const open = () => h.service.newChat('/repo');
    const reveal = () => h.service.revealSession('tab', 'one');
    await (fresh ? reveal() : open());
    await (fresh ? open() : reveal());
    h.tab.server = 'running';
    await h.service.helperRegistered('tab', { port: 1 });
    assert.deepEqual(h.calls.filter(([name]) => name === 'helper').map((call) => call[2]),
      [fresh ? '/new-conversation' : '/reveal']);
    assert.equal(h.tab.revealStatus, null);
  }
});

test('choosing a fresh chat during worktree startup supersedes its queued first draft', async () => {
  const h = startup();
  h.tab.newConversation = { prompt: 'Initial task' };
  await h.service.newChat('/repo');
  await h.service.helperRegistered('tab', { port: 1 });
  await h.service.helperRegistered('tab', { port: 2 });
  assert.equal(h.calls.some(([action]) => action === 'first'), false);
  assert.equal(h.calls.filter((call) => call[2] === '/new-conversation').length, 1);
});

test('a stalled new chat can retry and ignores a cancelled or replaced run', async () => {
  for (const action of ['retry', 'cancel', 'replace']) {
    const h = startup({ reload: async () => true });
    await h.service.newChat('/repo');
    h.advance(90000);
    if (action === 'replace') h.runs.set('tab', {});
    else await h.service.respond(h.tab.revealStatus.id, action);
    await h.service.helperRegistered('tab', { port: 1 });
    assert.equal(h.calls.filter((call) => call[2] === '/new-conversation').length, action === 'retry' ? 1 : 0);
    assert.equal(h.timers.size, 0);
  }
});

test('New chat ignores duplicate clicks and a late failure after changing tabs', async () => {
  const response = deferred();
  let calls = 0;
  const h = setup({ callHelper: () => { calls++; return response.promise; } });
  const pending = h.service.newChat('/repo');
  await h.service.newChat('/repo');
  assert.equal(calls, 1);
  h.select('other');
  response.resolve(false);
  assert.equal(await pending, false);
  assert.deepEqual(h.warnings, []);
});

test('New chat reports helper failure including an explicit Codex refusal', async () => {
  for (const agent of ['claude', 'codex']) {
    const h = setup({ tabAgent: () => agent, callHelper: async () => agent === 'codex' ? { opened: false } : false });
    assert.equal(await h.service.newChat('/repo'), false);
    assert.equal(h.warnings.length, 1);
  }
});

test('only the latest startup click is dispatched when the running helper registers', async () => {
  const read = [];
  const { service, helpers, tabs, calls, timers, seen } = setup({ read: async (_tab, threadId) => { read.push(threadId); return ['thread-two']; } });
  helpers.clear();
  await service.revealSession('tab', 'one');
  const old = [...timers.values()][0];
  await service.revealSession('tab', 'two');
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 90000);
  old.fn();
  assert.equal(tabs.get('tab').pendingReveal, 'two');
  service.helperRegistered('tab', { port: 1 });
  await turn();
  assert.equal(timers.size, 0);
  assert.deepEqual(calls.filter(([kind]) => kind === 'helper').map((entry) => entry[3].sessionId), ['thread-two']);
  assert.deepEqual(read, ['thread-two'], 'the chat waits in its page for the thread asked for');
  assert.deepEqual(seen, [['tab', 'two']]);
});

test('a subagent row still opens its own thread rather than the parent', async () => {
  const child = { id: 'child', threadId: 'child-thread', agent: 'codex', subagent: true, parentThreadId: 'parent' };
  const seen = [];
  const { service, calls } = setup({ sessions: { conversations: () => [child], markSeen: (...args) => seen.push(args) },
    read: async () => ['child-thread'] });
  await service.revealSession('tab', child.id);
  assert.equal(calls.find((entry) => entry[0] === 'helper')[3].sessionId, child.threadId);
  assert.deepEqual(seen, [['tab', child.id]]);
});

function startup(overrides = {}) {
  let now = 0;
  const records = [];
  const h = setup({ now: () => now, log: (record) => records.push(record), ...overrides });
  h.helpers.clear();
  function advance(ms) {
    const end = now + ms;
    while (h.timers.size) {
      const [id, timer] = [...h.timers][0];
      if (timer.ms > end - now) {
        timer.ms -= end - now;
        break;
      }
      now += timer.ms;
      h.timers.delete(id);
      timer.fn();
    }
    now = end;
  }
  return { ...h, records, tab: h.tabs.get('tab'), advance, reveals: () => h.calls.filter((c) => c[2] === '/reveal') };
}

test('a slow helper opens the requested thread once without including its identity in timings', async () => {
  for (const delay of [0, 29999, 30001, 40400, 92000]) {
    const h = startup();
    await h.service.revealSession('tab', 'one');
    h.advance(delay);
    assert.equal(h.tab.revealStatus.stalled, delay >= 90000);
    assert.deepEqual(h.seen, []);
    const endpoint = { port: 1, token: 'secret' };
    const opened = h.service.helperRegistered('tab', endpoint);
    h.service.helperRegistered('tab', { ...endpoint });
    await opened;
    assert.deepEqual(h.reveals().map((c) => c[3].sessionId), ['thread-one']);
    assert.equal(h.calls.some(([kind]) => kind === 'chat'), false);
    assert.deepEqual(h.seen, [['tab', 'one']]);
    assert.equal(h.timers.size, 0);
    assert.equal(h.tab.revealStatus, null);
    assert.deepEqual(h.warnings, []);
    const id = h.records[0].id;
    assert.deepEqual(h.records, ['selected', 'running', ...(delay >= 90000 ? ['stalled'] : []), 'registered', 'reveal', 'helper-response', 'opened']
      .map((event, i) => ({ event, id, elapsedMs: i < 2 ? 0 : event === 'stalled' ? 90000 : delay })));
  }
});

test('helper response and exact thread confirmation are separate milestones', async () => {
  const response = deferred(), visible = deferred();
  const h = startup({ callHelper: () => response.promise, read: () => visible.promise });
  await h.service.revealSession('tab', 'one');
  const opened = h.service.helperRegistered('tab', { port: 1 });
  h.advance(400);
  assert.equal(h.tab.pendingReveal, null);
  assert.equal(h.tab.revealStatus.opening, true);
  await h.service.respond(h.tab.revealStatus.id, 'cancel');
  response.resolve({ opened: true });
  await turn();
  assert.deepEqual(h.seen, []);
  h.advance(900);
  assert.equal(h.tab.revealStatus.opening, true);
  visible.resolve(['thread-one']);
  await opened;
  assert.equal(h.tab.revealStatus, null);
  assert.deepEqual(h.records.slice(-2).map(({ event, elapsedMs }) => [event, elapsedMs]), [['helper-response', 400], ['opened', 1300]]);
});

test('startup progress extends the quiet period and a running tab starts a fresh wait', async () => {
  const h = startup();
  h.tab.server = 'starting';
  await h.service.revealSession('tab', 'claude');
  for (let n = 0; n < 5; n++) {
    h.advance(80000);
    h.service.progress(h.tab, 'progress');
    assert.equal(h.tab.revealStatus.stalled, false);
  }
  h.tab.server = 'running';
  h.service.progress(h.tab, 'running');
  assert.equal(h.tab.revealStatus.starting, false);
  h.advance(45000);
  await h.service.helperRegistered('tab', {});
  assert.deepEqual(h.reveals().map((c) => c[3].sessionId), ['claude']);
  assert.deepEqual(h.seen, [], 'only a visible Claude session can clear unread');
  assert.ok(h.calls.some(([kind]) => kind === 'seen'));
});

test('even continuous progress stops at the deadline and a late helper waits for explicit retry', async () => {
  const h = startup();
  await h.service.revealSession('tab', 'one');
  for (let n = 0; n < 10; n++) {
    h.advance(60000);
    h.service.progress(h.tab, 'progress');
  }
  assert.equal(h.tab.revealStatus.paused, true);
  assert.equal(h.timers.size, 0);
  await h.service.helperRegistered('tab', {});
  assert.deepEqual(h.reveals(), []);
  const id = h.tab.revealStatus.id;
  await h.service.respond(id, 'retry');
  await h.service.respond(id, 'retry');
  assert.equal(h.reveals().length, 1);
});

test('repeated clicks, stale controls, cancellation and late timers never revive an old request', async () => {
  const h = startup();
  await h.service.revealSession('tab', 'one');
  const old = h.tab.revealStatus.id;
  const callback = [...h.timers.values()][0].fn;
  await h.service.revealSession('tab', 'one');
  await h.service.respond(old, 'cancel');
  callback();
  assert.equal(h.tab.revealStatus.stalled, false);
  const latest = h.tab.revealStatus.id;
  await h.service.respond(latest, 'cancel');
  await h.service.helperRegistered('tab', {});
  assert.deepEqual(h.reveals(), []);
  assert.equal(h.tab.revealStatus, null);
  assert.equal(h.timers.size, 0);
  assert.equal(h.records.at(-1).event, 'cancelled');
});

test('retry reloads a missing helper at most once and registration wins during confirmation', async () => {
  for (const race of [false, true]) {
    const gate = deferred();
    let reloads = 0;
    const h = startup({ reload: async (_tab, needed) => {
      await gate.promise;
      if (!needed()) return false;
      reloads++;
      return true;
    } });
    await h.service.revealSession('tab', 'one');
    h.advance(90000);
    const id = h.tab.revealStatus.id;
    const retry = h.service.respond(id, 'retry');
    await h.service.respond(id, 'retry');
    if (race) await h.service.helperRegistered('tab', {});
    gate.resolve();
    await retry;
    if (!race) await h.service.helperRegistered('tab', {});
    assert.equal(reloads, race ? 0 : 1);
    assert.equal(h.reveals().length, 1);
  }
});

test('a failed or replaced start cannot consume the pending click', async () => {
  for (const failed of [false, true]) {
    const h = startup();
    await h.service.revealSession('tab', 'one');
    if (failed) h.service.cancelPending(h.tab, 'startup-failed');
    else h.runs.set('tab', {});
    await h.service.helperRegistered('tab', {});
    assert.equal(h.tab.pendingReveal, null);
    assert.equal(h.timers.size, 0);
    assert.deepEqual(h.reveals(), []);
    assert.equal(h.records.at(-1).event, failed ? 'startup-failed' : 'cancelled');
  }
});

test('tab switching cancels pending startup clicks before helper registration', async () => {
  const { service, helpers, tabs, calls, warnings } = setup();
  helpers.clear();
  await service.revealSession('tab', 'one');
  await service.revealSession('other', 'claude');
  assert.equal(tabs.get('tab').pendingReveal, null);
  service.helperRegistered('tab', {});
  await turn();
  assert.equal(calls.some(([kind]) => kind === 'helper'), false);
  assert.deepEqual(warnings, []);
});

test('later clicks, tab switches, closing, and a replacement server suppress stale reveal results', async (t) => {
  for (const kind of ['click', 'switch', 'close', 'reopen', 'restart', 'new run']) await t.test(kind, async () => {
    const answer = deferred();
    let count = 0;
    const harness = setup({
      callHelper: async () => ++count === 1 ? answer.promise : { opened: true },
      read: async () => ['thread-two'],
    });
    const { service, tabs, runs, select, seen, warnings } = harness;
    const pending = service.revealSession('tab', 'one');
    if (kind === 'click') await service.revealSession('tab', 'two');
    if (kind === 'switch') select('other');
    if (kind === 'close') { service.cancelPending(tabs.get('tab')); tabs.delete('tab'); runs.delete('tab'); }
    if (kind === 'reopen') tabs.set('tab', { ...tabs.get('tab') });
    if (kind === 'restart') { service.cancelPending(tabs.get('tab')); runs.set('tab', {}); }
    if (kind === 'new run') runs.set('tab', {});
    answer.resolve({ opened: true });
    await pending;
    assert.deepEqual(seen, kind === 'click' ? [['tab', 'two']] : []);
    assert.deepEqual(warnings, []);
  });
});

test('clicking the row again during dispatch does not send a second reveal', async () => {
  const h = startup();
  await h.service.revealSession('tab', 'one');
  const opening = h.service.helperRegistered('tab', {});
  await h.service.revealSession('tab', 'one');
  await opening;
  assert.equal(h.reveals().length, 1);
  assert.deepEqual(h.seen, [['tab', 'one']]);
});

test('temporary and unavailable Codex threads use recovery without marking them seen', async () => {
  const temporary = setup();
  await temporary.service.revealSession('tab', 'temporary');
  assert.equal(temporary.calls.find(([kind]) => kind === 'helper')[2], '/show-chat');
  assert.match(temporary.warnings[0].detail, /temporary Codex thread/);
  assert.deepEqual(temporary.seen, []);
  const unavailable = setup({ callHelper: async () => ({ opened: false, reason: 'missing-extension' }) });
  await unavailable.service.revealSession('tab', 'one');
  assert.match(unavailable.warnings[0].detail, /not installed in this tab/);
  assert.deepEqual(unavailable.seen, []);
});

test('a new worktree first conversation is dispatched once and ignores premature helper registrations', () => {
  const { service, tabs, calls, helpers } = setup();
  const tab = tabs.get('tab');
  helpers.clear();
  tab.newConversation = { prompt: 'Implement this task' };
  tab.server = 'starting';
  service.helperRegistered('tab', {});
  assert.deepEqual(calls, []);
  tab.server = 'running';
  service.helperRegistered('tab', {});
  service.helperRegistered('tab', {});
  assert.deepEqual(calls.filter(([kind]) => kind === 'first'), [['first', 'tab', 'Implement this task']]);
  assert.equal(tab.newConversation, null);
});

test('a resume failure warns only for the currently selected revealed thread', async () => {
  const { service, tabs, warnings, select } = setup();
  tabs.get('tab').revealedThread = 'one';
  service.restoreFailed('tab', 'two');
  select('other');
  service.restoreFailed('tab', 'one');
  assert.equal(warnings.length, 0);
  select('tab');
  service.restoreFailed('tab', 'one');
  assert.equal(warnings.length, 1);
  assert.equal(tabs.get('tab').revealedThread, null);
});

test('running reveals delay the strip and discard its timer when a new session wins', async () => {
  const result = deferred();
  const h = setup({ callHelper: () => result.promise });
  const pending = h.service.revealSession('tab', 'one');
  const tab = h.tabs.get('tab');
  assert.ok(!tab.revealStatus);
  const delayed = [...h.timers.values()][0];
  assert.equal(delayed.ms, 400);
  delayed.fn();
  assert.equal(tab.revealStatus.opening, true);
  const next = h.service.revealSession('tab', 'two');
  delayed.fn();
  assert.equal(tab.revealStatus, null);
  result.resolve({ opened: false });
  await Promise.all([pending, next]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.seen, []);
});

test('what a registering tab shows is followed by Chat or Code, once it shows', async () => {
  const followed = [];
  const h = startup({ follow: (tab, start) => { followed.push(tab.id); return start(() => {}); } });
  await h.service.helperRegistered('tab', { port: 1 });
  assert.deepEqual(followed, ['tab']);
  assert.ok(h.calls.some(([name]) => name === 'chat'));
});
