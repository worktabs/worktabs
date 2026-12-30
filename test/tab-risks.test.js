const assert = require('node:assert/strict');
const test = require('node:test');
const { createTabRisks } = require('../src/tabs/tab-risks');

const tabOf = (id, { unsaved = 0, server = 'running', lastUsed = 0, crashed = false, count = async () => unsaved } = {}) => ({
  id, name: id, server, lastUsed,
  view: { webContents: { isCrashed: () => crashed, executeJavaScript: count } },
});
// A page whose main thread is stuck, or whose load never ends.
const stuckTab = (id) => tabOf(id, { count: () => new Promise(() => {}) });
const UNKNOWN = 'Could not check for files that are not saved, because the tab did not answer. Their changes may be lost.';

// What `promise` resolves and how long that took on the mocked clock; fails when it is still
// waiting after 10 seconds.
async function timed(t, start) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let done = false;
  const promise = start().finally(() => { done = true; });
  for (let passed = 0; ; passed += 500) {
    await new Promise(setImmediate);
    if (done) {
      t.mock.timers.reset();
      return { value: await promise, passed };
    }
    assert.ok(passed < 10000, 'still waiting for the stuck tab');
    t.mock.timers.tick(500);
  }
}

function setup(tabList, { busy = [], unread = [], answer = 0, active = null, idle = () => 10, persistent, hosted } = {}) {
  const asked = [];
  const suspended = [];
  const risks = createTabRisks({
    tabs: new Map(tabList.map((tab) => [tab.id, tab])),
    sessions: {
      conversations: (id) => (busy.includes(id) ? [{ id: 's', agent: 'claude', state: 'working' }] : []),
      hasUnread: (id) => unread.includes(id),
    },
    messageBox: async (options) => { asked.push(options); return { response: answer }; },
    activeId: () => active,
    idleMinutes: idle, persistent, hosted,
    suspend: (tab, options) => suspended.push([tab.id, options]),
    now: () => 60 * 60 * 1000,
  });
  return { risks, asked, suspended };
}

test('unsaved editors count as a risk, and a stopped tab has none', async () => {
  const { risks } = setup([]);
  assert.deepEqual(await risks.stopRisks(tabOf('a')), []);
  assert.match((await risks.stopRisks(tabOf('a', { unsaved: 1 })))[0], /^1 file is not saved/);
  assert.match((await risks.stopRisks(tabOf('a', { unsaved: 3 })))[0], /^3 files are not saved/);
  assert.deepEqual(await risks.stopRisks(tabOf('a', { unsaved: 3, server: 'stopped' })), []);
});

test('stopping asks only when something would be lost, and goes ahead on the first button', async () => {
  const quiet = setup([]);
  assert.equal(await quiet.risks.confirmStop(tabOf('a'), 'close'), true);
  assert.equal(quiet.asked.length, 0);
  const keep = setup([], { answer: 1 });
  assert.equal(await keep.risks.confirmStop(tabOf('a', { unsaved: 1 }), 'suspend'), false);
  assert.deepEqual(keep.asked[0].buttons, ['Suspend', 'Cancel']);
  assert.equal(keep.asked[0].message, 'Suspending a will have these effects.');
});

test('closing tabs together asks once, with a line for each tab at risk', async () => {
  const tabs = [tabOf('a', { unsaved: 1 }), tabOf('b'), tabOf('c', { unsaved: 2 })];
  const { risks, asked } = setup(tabs);
  assert.equal(await risks.confirmCloseTogether(tabs, 'repo'), true);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].detail.split('\n').map((line) => line.split(':')[0]), ['a', 'c']);
  assert.deepEqual((await risks.riskLines(['b', 'gone', 'a'])).map((line) => line.split(':')[0]), ['a']);
});

test('only idle background tabs with nothing to lose are suspended', async () => {
  const tabs = [
    tabOf('active'), tabOf('idle'), tabOf('recent', { lastUsed: 55 * 60 * 1000 }), tabOf('unread'),
    tabOf('busy'), tabOf('unsaved', { unsaved: 1 }), tabOf('stopped', { server: 'suspended' }),
  ];
  const { risks, suspended } = setup(tabs, { active: 'active', unread: ['unread'], busy: ['busy'] });
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended, [['idle', { force: true }]]);
});

test('idle suspension follows the minutes as they are now, and 0 suspends nothing', async () => {
  let minutes = 0;
  const { risks, suspended } = setup([tabOf('idle')], { idle: () => minutes });
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended, []);
  // Changed in Settings: the next run uses it.
  minutes = 30;
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended, [['idle', { force: true }]]);
});

test('persistent SSH tabs avoid idle suspension and warn when detached jobs may still be running', async () => {
  const { risks, suspended } = setup([tabOf('ssh', { unsaved: 1 }), tabOf('ssh-idle'), tabOf('local')], { persistent: tab => tab.id.startsWith('ssh') });
  assert.deepEqual(await risks.riskLines(['ssh']), ['ssh: 1 file is not saved. Its changes may be lost.']);
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended, [['local', { force: true }]]);
  assert.match((await risks.stopRisks(tabOf('ssh', { server: 'stopped' })))[0], /still be running/);
});

test('closing live persistent terminals needs explicit confirmation, while quitting detaches', async () => {
  const tab = tabOf('ssh');
  const { risks, asked } = setup([tab], { answer: 1, persistent: () => true });
  assert.equal(await risks.confirmStop(tab, 'close'), false);
  assert.match(asked[0].detail, /SSH terminals/);
  assert.deepEqual(await risks.riskLines(['ssh']), []);
  assert.equal(await risks.confirmCloseTogether([tab], 'group'), false);
  assert.equal(await risks.confirmStop(tab, 'restart'), true);
});

test('stopping a hosted SSH editor warns without querying the viewer for unsaved edits', async () => {
  const tab = tabOf('hosted');
  tab.view.webContents.executeJavaScript = assert.fail;
  const { risks, asked } = setup([tab], { answer: 1, persistent: () => true, hosted: () => true });
  assert.match((await risks.stopRisks(tab))[0], /Unsaved changes/);
  for (const action of ['suspend', 'restart', 'close']) {
    assert.equal(await risks.confirmStop(tab, action), false);
    assert.match(asked.at(-1).detail, /Unsaved changes/);
  }
  assert.equal(await risks.confirmCloseTogether([tab], 'group'), false);
  assert.match(asked.at(-1).detail, /Unsaved changes/);
  assert.match(asked.at(-1).detail, /SSH terminals/);
  assert.deepEqual(await risks.riskLines([tab.id]), []);
  assert.equal(await risks.confirmStop(tab, 'reload'), true);
  tab.server = 'stopped';
  assert.equal(await risks.confirmStop(tab, 'restart'), true);
  assert.equal(asked.length, 4);
  assert.equal(await risks.confirmStop(tab, 'close'), false);
  assert.match(asked.at(-1).detail, /Unsaved changes/);
});

for (const [place, at] of [['first', 0], ['in the middle', 1], ['last', 2]]) {
  const row = () => {
    const tabs = [tabOf('a', { unsaved: 1 }), tabOf('b', { unsaved: 2 })];
    tabs.splice(at, 0, stuckTab('stuck'));
    return tabs;
  };

  test(`a stuck tab ${place} does not hold up quitting, which says that it could not be checked (#767)`, async (t) => {
    const { risks } = setup(row());
    const { value, passed } = await timed(t, () => risks.riskLines(row().map((tab) => tab.id)));
    const lines = ['a: 1 file is not saved. Its changes may be lost.', 'b: 2 files are not saved. Their changes may be lost.'];
    lines.splice(at, 0, `stuck: ${UNKNOWN}`);
    assert.deepEqual(value, lines);
    assert.ok(passed <= 5000, `${passed} ms`);
  });

  test(`a stuck tab ${place} is not suspended and does not keep the other idle tabs running (#767)`, async (t) => {
    const tabs = [tabOf('a'), tabOf('b')];
    tabs.splice(at, 0, stuckTab('stuck'));
    const { risks, suspended } = setup(tabs);
    await timed(t, () => risks.suspendIdleTabs());
    assert.deepEqual(suspended.map(([id]) => id), ['a', 'b']);
  });
}

test('closing a stuck tab, alone or with others, asks and goes ahead (#767)', async (t) => {
  const { risks, asked } = setup([]);
  assert.equal((await timed(t, () => risks.confirmStop(stuckTab('stuck'), 'close'))).value, true);
  assert.equal(asked[0].detail, UNKNOWN);
  assert.equal(asked[0].defaultId, 1);
  const together = timed(t, () => risks.confirmCloseTogether([stuckTab('stuck'), tabOf('b')], 'repo'));
  assert.equal((await together).value, true);
  assert.equal(asked[1].detail, `stuck: ${UNKNOWN}`);
});

test('closing a stuck tab again before it could be checked asks once (#767)', async (t) => {
  const tab = stuckTab('stuck');
  const { risks, asked } = setup([tab]);
  const both = await timed(t, () => Promise.all([risks.confirmStop(tab, 'close'), risks.confirmStop(tab, 'close')]));
  assert.deepEqual(both.value, [true, true]);
  assert.equal(asked.length, 1);
  // The answer holds for that question only.
  await timed(t, () => risks.confirmStop(tab, 'close'));
  assert.equal(asked.length, 2);
});

test('a live page that cannot say what is unsaved is not taken for one with nothing unsaved, a crashed one is (#767)', async () => {
  const fails = async () => { throw new Error('Script failed to execute'); };
  const { risks, suspended } = setup([tabOf('odd', { count: fails }), tabOf('crashed', { crashed: true, count: fails })]);
  assert.deepEqual(await risks.riskLines(['odd', 'crashed']), [`odd: ${UNKNOWN}`]);
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended.map(([id]) => id), ['crashed']);
});
