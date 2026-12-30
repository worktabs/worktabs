const assert = require('node:assert/strict');
const test = require('node:test');
const { createTabRisks } = require('../src/tabs/tab-risks');

const tabOf = (id, { unsaved = 0, server = 'running', lastUsed = 0, crashed = false, count = async () => unsaved } = {}) => ({
  id, name: id, server, lastUsed,
  view: { webContents: { isCrashed: () => crashed, executeJavaScript: count } },
});
const stuckTab = (id) => tabOf(id, { count: () => new Promise(() => {}) });
const UNKNOWN = 'Could not check for files that are not saved, because the tab did not answer. Their changes may be lost.';

// What `start()` resolves, and how long that took on the mocked clock in steps of 500 ms.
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
  const open = new Map(tabList.map((tab) => [tab.id, tab]));
  const risks = createTabRisks({
    tabs: open,
    sessions: {
      conversations: (id) => ((typeof busy === 'function' ? busy() : busy).includes(id) ? [{ id: 's', agent: 'claude', state: 'working' }] : []),
      hasUnread: (id) => unread.includes(id),
    },
    messageBox: async (options) => { asked.push(options); return { response: answer }; },
    inFront: (tab) => tab.id === (typeof active === 'function' ? active() : active),
    idleMinutes: idle, persistent, hosted,
    suspend: (tab, options) => suspended.push([tab.id, options]),
    now: () => 60 * 60 * 1000,
  });
  return { risks, asked, suspended, open };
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
  const tabs = [stuckTab('stuck'), tabOf('b')];
  const { risks, asked } = setup(tabs);
  assert.equal((await timed(t, () => risks.confirmStop(tabs[0], 'close'))).value, true);
  assert.equal(asked[0].detail, UNKNOWN);
  assert.equal(asked[0].defaultId, 1);
  const together = timed(t, () => risks.confirmCloseTogether(tabs, 'repo'));
  assert.equal((await together).value, true);
  assert.equal(asked[1].detail, `stuck: ${UNKNOWN}`);
});

test('closing a stuck tab again before it could be checked asks once and closes once (#767)', async (t) => {
  const tab = stuckTab('stuck');
  const { risks, asked } = setup([tab]);
  const both = await timed(t, () => Promise.all([risks.confirmStop(tab, 'close'), risks.confirmStop(tab, 'close')]));
  assert.deepEqual(both.value, [true, false]);
  assert.equal(asked.length, 1);
  await timed(t, () => risks.confirmStop(tab, 'close'));
  assert.equal(asked.length, 2, 'a later close asks again');
});

test('a live page that cannot say what is unsaved is not taken for one with nothing unsaved, a crashed one is (#767)', async () => {
  const fails = async () => { throw new Error('Script failed to execute'); };
  const { risks, suspended } = setup([tabOf('odd', { count: fails }), tabOf('crashed', { crashed: true, count: fails })]);
  assert.deepEqual(await risks.riskLines(['odd', 'crashed']), [`odd: ${UNKNOWN}`]);
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended.map(([id]) => id), ['crashed']);
});

test('what changes while a slow page answers counts: a turn that starts, and the user selecting the tab (#767)', async () => {
  let busy = [];
  let active = null;
  const slow = (id, meanwhile) => tabOf(id, { count: async () => { meanwhile(); return 0; } });
  const tabs = [slow('turn', () => { busy = ['turn']; }), slow('selected', () => { active = 'selected'; }), tabOf('idle')];
  const { risks, suspended } = setup(tabs, { busy: () => busy, active: () => active });
  await risks.suspendIdleTabs();
  assert.deepEqual(suspended.map(([id]) => id), ['idle']);
  busy = [];
  assert.match((await risks.riskLines(['turn']))[0], /^turn: .* is working/);
});

test('a tab whose page crashes, closes or stops while it is asked has nothing left to save (#767)', async () => {
  const ends = (id, end) => {
    const tab = tabOf(id, { count: async () => { end(tab); throw new Error('Render frame was disposed'); } });
    return tab;
  };
  const tabs = [
    ends('crashed', (tab) => { tab.view.webContents.isCrashed = () => true; }),
    // Electron ends the question before it says that the page is destroyed.
    ends('closed', (tab) => open.delete(tab.id)),
    ends('stopped', (tab) => { tab.server = 'stopped'; }),
  ];
  const { risks, open } = setup(tabs);
  assert.deepEqual(await risks.riskLines(tabs.map((tab) => tab.id)), []);
});

test('a tab reopened under the same id while the old one is asked about can be closed (#767)', async (t) => {
  const old = stuckTab('a');
  const reopened = tabOf('a', { unsaved: 1 });
  const { risks, asked, open } = setup([old]);
  const { value } = await timed(t, () => {
    const first = risks.confirmStop(old, 'close');
    open.set('a', reopened);
    return Promise.all([first, risks.confirmStop(reopened, 'close')]);
  });
  assert.deepEqual(value, [true, true]);
  assert.deepEqual(asked.map((box) => box.detail), ['1 file is not saved. Its changes may be lost.']);
});
