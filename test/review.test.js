// Review across the app and the helper extension: what the person finds in each tab after the
// header's presses, switching tabs and an agent finishing.
const assert = require('node:assert/strict');
const test = require('node:test');
const { allDiffsInView, setReviewLayout } = require('../helper-extension/review-layout');
const { createImmersiveChat, PAGE_STATE_SCRIPT } = require('../src/conversations/immersive-chat');
const { PANEL_WIDTHS_SCRIPT } = require('../src/conversations/panel-widths');
const { createReviewCount } = require('../src/conversations/review-count');
const { DIFFS_FOCUSED_SCRIPT, REVIEW_STATE_SCRIPT } = require('../src/conversations/review-view');
const { SECONDARY_VIEW_SCRIPT } = require('../src/conversations/secondary-sidebar');
const { fakeVsCode } = require('./support/vscode');

const changed = (count, changeAt) => ({ count, changeAt, files: Array.from({ length: count }, (_, i) => `f${i}`), deleted: [], staged: [] });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function setup({ ids = ['a', 'b'], view = 'code', agent = 'claude' } = {}) {
  const chosen = { view };
  const active = { id: ids[0] };
  const boxes = [];
  const code = Object.fromEntries(ids.map((id) => [id, fakeVsCode({ unstaged: 1 })]));
  const changes = Object.fromEntries(ids.map((id) => [id, changed(1, 1)]));
  const failing = new Set();
  let held = null;
  const tabs = new Map(ids.map((id) => [id, { id, server: 'running', view: { webContents: {
    isDestroyed: () => false, getZoomFactor: () => 1,
    async insertCSS() { return 'key'; }, async removeInsertedCSS() {},
    async executeJavaScript(js) {
      const { sidebar, panel } = code[id].workbench;
      if (js === REVIEW_STATE_SCRIPT) return { sidebar, panel };
      if (js === DIFFS_FOCUSED_SCRIPT) {
        // The diff editor takes the focus late, once its contents have loaded.
        await settle();
        code[id].workbench.focus = 'editor';
        return true;
      }
      if (js === SECONDARY_VIEW_SCRIPT) return 'workbench.view.extension.claude-sidebar-secondary';
      if (js === PAGE_STATE_SCRIPT) return { maximized: true, banner: false, insets: { left: 0, top: 0, right: 0, bottom: 0 } };
      if (js === PANEL_WIDTHS_SCRIPT) return { sidebar: 300, chat: 300 };
      return new Promise(() => {});
    },
  } } }]));
  const inFront = (tab) => tab.id === active.id;
  // A page of the app, such as Home, over the tabs.
  const cover = { open: false };
  const inView = (tab) => inFront(tab) && !cover.open;
  let chat;
  const count = createReviewCount({ tabs, changed: () => {}, read: async (tab) => ({ ...changes[tab.id] }),
    watching: (tab) => chat.watching(tab) });
  chat = createImmersiveChat({
    tabs, runCheck: () => () => true, helpers: new Map(ids.map((id) => [id, {}])), tabAgent: () => agent,
    async callHelper(id, route, body) {
      if (route === '/review-in-view' && held) await held;
      if (route === '/review-in-view') return allDiffsInView(code[id].vscode, { open: 5, status: 5, step: 1 });
      if (route === '/focus-chat') return code[id].vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar').then(() => true);
      if (route !== '/review-layout') return route === '/chat-layout' && body.leftover ? { sidebar: null } : true;
      if (held) await held;
      if (failing.has(id)) return false;
      return setReviewLayout(code[id].vscode, code[id].state, body, { open: 5, status: 5, step: 1, saved: 5 });
    },
    seedWidths: async () => {}, suggestWidths: () => {}, layout: () => {}, changed: () => {},
    messageBox: (options) => boxes.push(options.message),
    chosen: () => chosen.view, keep: (next) => { chosen.view = next; }, inFront, inView, count,
  });
  const activate = async (id) => {
    active.id = id;
    chat.activated(tabs.get(id));
    await settle();
  };
  // Holds the helper's answers until the returned function is called.
  const hold = () => {
    let release;
    held = new Promise((resolve) => { release = resolve; });
    return () => { held = null; release(); };
  };
  return { chat, chosen, code, changes, tabs, count, boxes, failing, activate, cover, hold, tab: (id) => tabs.get(id) };
}

const layoutOf = ({ workbench }) => workbench.sidebar;
const SCM = 'workbench.view.scm';
const EXPLORER = 'workbench.view.explorer';

test('typing goes to the chat, although the diffs take the focus late', async () => {
  const { chat, code } = setup();
  await chat.choose('review');
  assert.equal(code.a.workbench.focus, 'chat');
});

test('Review still opens diffs in a tab with no supported agent', async () => {
  const { chat, code, boxes } = setup({ agent: null });
  await chat.choose('review');
  assert.deepEqual(code.a.tabs(), ['changes']);
  assert.notEqual(code.a.workbench.focus, 'chat');
  assert.deepEqual(boxes, []);
});

test('changes count in Review too while its diffs are not in view', async () => {
  const { chat, code, changes, count, tab } = setup();
  await chat.choose('review');
  changes.a = changed(2, 2);
  await count.finished(tab('a'));
  assert.equal(count.unreviewed(tab('a')), 0, 'the diffs are in view');
  code.a.group.activeTab = { label: 'README.md' };
  changes.a = changed(3, 3);
  await count.finished(tab('a'));
  assert.equal(count.unreviewed(tab('a')), 3);
});

test('changes in another group than the diffs in view count', async () => {
  const { chat, code, changes, count, tab } = setup();
  Object.assign(code.a.changes, { staged: 1, unstaged: 0 });
  await chat.choose('review');
  code.a.changes.unstaged = 1;
  changes.a = changed(2, 2);
  await count.finished(tab('a'));
  assert.equal(count.unreviewed(tab('a')), 2);
});

test('changes whose diffs did not open keep their number, and the next activation tries again', async () => {
  const { chat, code, count, tab, activate } = setup();
  code.a.git.open = false;
  await chat.choose('review');
  assert.equal(count.unreviewed(tab('a')), 1);
  code.a.git.open = true;
  await activate('b');
  await activate('a');
  assert.deepEqual([count.unreviewed(tab('a')), code.a.tabs()], [0, ['changes']]);
});

test('diffs that open behind another tab do not count as reviewed', async () => {
  const { chat, count, tab, activate, hold } = setup();
  const release = hold();
  const pressed = chat.choose('review');
  await activate('b');
  release();
  await pressed;
  assert.equal(count.unreviewed(tab('a')), 1);
  await activate('a');
  assert.equal(count.unreviewed(tab('a')), 0);
});

test('diffs that open behind a page of the app do not count as reviewed', async () => {
  const { chat, count, tab, cover, hold } = setup();
  const release = hold();
  const pressed = chat.choose('review');
  cover.open = true;
  release();
  await pressed;
  assert.equal(count.unreviewed(tab('a')), 1);
  cover.open = false;
  await chat.choose('review');
  assert.equal(count.unreviewed(tab('a')), 0);
});

test('leaving a tab while its VS Code tells what is in view keeps the number', async () => {
  const leaving = {
    'another tab': ({ activate }) => activate('b'),
    'a page of the app': ({ cover }) => { cover.open = true; },
    Code: ({ chat }) => void chat.choose('code'),
  };
  for (const [where, leave] of Object.entries(leaving)) {
    const all = setup();
    const { chat, count, tab, changes, hold } = all;
    await chat.choose('review');
    changes.a = changed(1, 2);
    const release = hold();
    const finished = count.finished(tab('a'));
    await settle();
    await leave(all);
    release();
    await finished;
    assert.equal(count.unreviewed(tab('a')), 1, where);
  }
});

test('a press is over once another replaces it, so that its button takes the next one', async () => {
  const { chat, hold } = setup();
  const release = hold();
  const first = chat.choose('review');
  const second = chat.choose('code');
  await first;
  release();
  await second;
});

test('only the tab in front enters Review, and a hidden one when it comes to the front', async () => {
  const { chat, code, activate } = setup();
  await chat.choose('review');
  assert.deepEqual([layoutOf(code.a), layoutOf(code.b)], [SCM, EXPLORER]);
  await activate('b');
  assert.equal(layoutOf(code.b), SCM);
  await chat.choose('code');
  assert.deepEqual([layoutOf(code.a), layoutOf(code.b)], [EXPLORER, EXPLORER]);
});

test('quick presses Review, Chat and Code still undo the layout of Review', async () => {
  const { chat, tab, code, hold } = setup();
  const release = hold();
  const presses = [chat.choose('review')];
  await settle();
  presses.push(chat.choose('chat'), chat.choose('code'));
  release();
  await Promise.all(presses);
  assert.equal(layoutOf(code.a), EXPLORER);
  assert.deepEqual(code.a.tabs(), []);
  assert.ok(!tab('a').immersive);
});

test('Chat leaves Review before it covers the workbench', async () => {
  const { chat, tab, code } = setup();
  await chat.choose('review');
  await chat.choose('chat');
  assert.equal(layoutOf(code.a), EXPLORER);
  assert.ok(tab('a').immersive);
  await chat.choose('review');
  assert.equal(layoutOf(code.a), SCM);
  assert.ok(!tab('a').immersive);
});

test('coming back to a tab leaves it alone unless there is something new to review', async () => {
  const { chat, code, changes, count, tab, activate } = setup();
  await chat.choose('review');
  await activate('b');
  // The person opened the Explorer in this tab.
  code.a.workbench.sidebar = EXPLORER;
  await activate('a');
  assert.equal(layoutOf(code.a), EXPLORER);
  await activate('b');
  changes.a = changed(2, 2);
  await count.finished(tab('a'));
  assert.equal(count.unreviewed(tab('a')), 2);
  await activate('a');
  assert.equal(layoutOf(code.a), SCM);
  assert.equal(count.unreviewed(tab('a')), 0);
});

test('pressing Review again opens the diffs again', async () => {
  const { chat, code } = setup();
  await chat.choose('review');
  code.a.group.tabs = [];
  await chat.choose('review');
  assert.deepEqual(code.a.tabs(), ['changes']);
});

test('an agent finishing in view records the changes as reviewed, elsewhere it shows their number', async () => {
  const { chat, changes, count, tab } = setup();
  await chat.choose('review');
  changes.a = changed(3, 2);
  await count.finished(tab('a'));
  await count.finished(tab('b'));
  assert.deepEqual([count.unreviewed(tab('a')), count.unreviewed(tab('b'))], [0, 1]);
});

test('a press that fails in front says so and keeps the number; a tab entering by itself does not', async () => {
  const { chat, count, tab, boxes, failing, activate } = setup();
  await count.finished(tab('a'));
  failing.add('a').add('b');
  await chat.choose('review');
  assert.deepEqual(boxes, ['Could not show the changes. Try again once VS Code has finished loading.']);
  assert.equal(count.unreviewed(tab('a')), 1);
  await activate('b');
  assert.equal(boxes.length, 1);
});

test('a tab that registers enters Review only in front; with another view it undoes what Review left', async () => {
  const review = setup({ view: 'review' });
  await review.chat.follow(review.tab('b'), () => {});
  assert.equal(layoutOf(review.code.b), EXPLORER);
  await review.chat.follow(review.tab('a'), () => {});
  assert.equal(layoutOf(review.code.a), SCM);

  // VS Code came back with the layout Review left.
  const later = setup();
  await setReviewLayout(later.code.a.vscode, later.code.a.state, { shown: true, sidebar: EXPLORER, panel: false }, { open: 5, status: 5, step: 1, saved: 5 });
  await later.chat.follow(later.tab('a'), () => {});
  assert.equal(layoutOf(later.code.a), EXPLORER);
});
