// Two tabs that share the window, across tab-pair.js, immersive-chat.js and the helper extension:
// what each tab's VS Code shows as the person clicks conversations and presses the header.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { setChatLayout } = require('../helper-extension/chat-layout');
const { createLinkedFile } = require('../helper-extension/linked-file');
const { setReviewLayout } = require('../helper-extension/review-layout');
const { setSideChat } = require('../helper-extension/side-chat');
const { EDITOR_FILE_SCRIPT } = require('../src/conversations/chat-file-links');
const { chatStaysScript, createImmersiveChat, PAGE_STATE_SCRIPT } = require('../src/conversations/immersive-chat');
const { PANEL_WIDTHS_SCRIPT } = require('../src/conversations/panel-widths');
const { DIFFS_FOCUSED_SCRIPT, REVIEW_STATE_SCRIPT } = require('../src/conversations/review-view');
const { SECONDARY_VIEW_SCRIPT } = require('../src/conversations/secondary-sidebar');
const { createTabPair } = require('../src/tabs/tab-pair');
const { WEBVIEW_FRAME } = require('../src/conversations/chat-frames');
const { fakeVsCode } = require('./support/vscode');

const REPO = 'C:\\src\\repo';
const WORKTREE = 'C:\\src\\repo-one';
const SCM = 'workbench.view.scm';
const EXPLORER = 'workbench.view.explorer';
const WAITS = { open: 5, status: 5, step: 1, saved: 5 };
// The helper drops what it kept once VS Code has saved its layout, which no test here waits for.
const { setTimeout: later } = globalThis;
globalThis.setTimeout = Object.assign((run, ms, ...args) => (ms >= 10000 ? later(run, ms, ...args).unref() : later(run, ms, ...args)), later);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const until = async (done) => { for (let i = 0; i < 100 && !done(); i++) await settle(); };
const CHAT_STAYS = chatStaysScript(0).split('Date.now()')[0];
const FILE = 'file:///c%3A/src/repo-one/a.js';

// The main worktree's tab with a conversation that works in the other worktree, and one that does not.
function setup({ view = 'code', open = [REPO, WORKTREE], running = open } = {}) {
  const all = { view, active: REPO };
  const tabs = new Map();
  const helpers = new Map();
  const code = {};
  const watches = {};
  const calls = [];
  const boxes = [];
  const failing = new Set();
  const add = (folder) => {
    code[folder] = fakeVsCode({ unstaged: 1, root: `file:///${folder.replaceAll('\\', '/').replace('C:', 'c%3A')}` });
    const { workbench, vscode, group } = code[folder];
    code[folder].linked = createLinkedFile(vscode);
    tabs.set(folder, { id: folder, folder, repo: REPO, server: 'running', view: { webContents: {
      isDestroyed: () => false, getZoomFactor: () => 1, getURL: () => 'http://localhost/?folder=/c:/src/repo',
      async insertCSS() { return 'key'; }, async removeInsertedCSS() {},
      async executeJavaScript(js) {
        if (js === REVIEW_STATE_SCRIPT) return { sidebar: workbench.sidebar, panel: workbench.panel };
        if (js === DIFFS_FOCUSED_SCRIPT) return true;
        if (js === EDITOR_FILE_SCRIPT) return group.activeTab?.label ?? null;
        if (js === SECONDARY_VIEW_SCRIPT) return !workbench.chat ? 'hidden' : code[folder].ownChat ? 'workbench.panel.chat' : code[folder].view || 'workbench.view.extension.claude-sidebar-secondary';
        if (js === PAGE_STATE_SCRIPT) return { maximized: workbench.maximized, banner: false, insets: { left: 0, top: 0, right: 0, bottom: 0 } };
        if (js === 'window.worktabsStopOwnChat?.()') {
          code[folder].chatStays?.(false);
          delete code[folder].chatStays;
          return;
        }
        if (js.startsWith(CHAT_STAYS)) return new Promise((resolve) => { code[folder].chatStays = resolve; });
        if (js === PANEL_WIDTHS_SCRIPT) return { sidebar: 300, chat: 300 };
        return new Promise((resolve) => { watches[folder] = resolve; });
      },
    } } });
    if (running.includes(folder)) helpers.set(folder, {});
  };
  open.forEach(add);
  const conversations = [{ id: 'placed', agent: 'claude', workFolders: [WORKTREE] }, { id: 'own', agent: 'claude' }];
  const pair = createTabPair({
    tabs, activeId: () => all.active, view: () => all.view, idOf: (folder) => folder,
    worktrees: () => new Map([[REPO.toLowerCase(), [{ path: REPO, main: true }, { path: WORKTREE }]]]), present: () => true,
    rows: (tab) => (tab.folder === REPO ? conversations : []), shownIds: () => [], open: add, start() {}, changed: (list) => chat.paired(list),
  });
  const chat = createImmersiveChat({
    tabs, runCheck: () => () => true, helpers, tabAgent: () => 'claude',
    async callHelper(id, route, body) {
      calls.push([id, route]);
      const { vscode, state, workbench, linked } = code[id];
      if (!helpers.has(id)) return false;
      if (route === '/take-file') return failing.has(route) ? false : JSON.parse(JSON.stringify(await linked.take()));
      if (route === '/open-file') return linked.open(body).then(() => true, () => false);
      if (route === '/side-chat') return setSideChat(vscode, state, body).then(() => true);
      if (failing.has(id) && body.maximized) return false;
      if (route === '/chat-layout') return (await setChatLayout(vscode, state, body)) || true;
      if (route === '/review-layout') return setReviewLayout(vscode, state, body, WAITS);
      if (route === '/show-chat') Object.assign(workbench, { chat: true });
      if (route === '/focus-chat') workbench.focus = 'chat';
      return true;
    },
    showAgentChat: async (tab) => { code[tab.id].ownChat = false; },
    seedWidths: async () => {}, suggestWidths() {}, layout() {}, changed() {}, messageBox: (options) => boxes.push(options.message),
    chosen: () => all.view, keep: (next) => { all.view = next; pair.update(); },
    inFront: (tab) => pair.inFront(tab), inView: (tab) => pair.inFront(tab), pair,
    count: { read: () => async () => {}, async refresh() {}, unreviewed: () => 0 },
  });
  const activate = async (folder) => {
    all.active = folder;
    pair.activated(tabs.get(folder));
    chat.activated(pair.code());
    await settle();
  };
  const reveal = (id) => {
    pair.expect(REPO, id);
    return activate(REPO);
  };
  const press = async (next) => {
    pair.press();
    await chat.choose(next);
    await settle();
  };
  // A link in the conversation's chat, which its agent opens in the VS Code of the chat.
  const click = async (uri = FILE, target = uri) => {
    const base = 'http://localhost' + WEBVIEW_FRAME;
    const link = { target, at: Date.now() };
    tabs.get(REPO).view.webContents.mainFrame = { framesInSubtree: [{ url: base + 'fake.html',
      parent: { url: base + 'index.html?extensionId=anthropic.claude-code' }, executeJavaScript: async () => link }] };
    code[REPO].openFile(uri, { selection: { start: { line: 4, character: 0 }, end: { line: 6, character: 2 } } });
    watches[REPO]({ maximized: false, banner: false, insets: {} });
    await settle();
  };
  // What each VS Code shows: 'alone', or its side bar's view and whether its chat is beside the code.
  const shows = (folder) => {
    const { workbench } = code[folder];
    return workbench.maximized ? 'alone' : [workbench.sidebar, workbench.chat ? 'chat' : 'no chat'].join(', ');
  };
  return { all, chat, pair, tabs, helpers, code, calls, boxes, failing, watches, activate, reveal, press, click, shows, tab: (folder) => tabs.get(folder) };
}

test('the chat stands alone beside the worktree without its own chat, and each tab gets its layout back', async () => {
  const { reveal, shows, tab, code } = setup();
  await reveal('placed');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', `${EXPLORER}, no chat`]);
  assert.ok(tab(REPO).immersive);
  await reveal('own');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], [`${EXPLORER}, chat`, `${EXPLORER}, chat`]);
  assert.equal(code[WORKTREE].workbench.focus, 'editor');
});

test('the same conversation again touches neither tab', async () => {
  const { reveal, calls } = setup();
  await reveal('placed');
  calls.length = 0;
  await reveal('placed');
  assert.deepEqual(calls, []);
});

test('a chat the person had closed in the worktree stays closed', async () => {
  const { reveal, shows, code } = setup();
  code[WORKTREE].workbench.chat = false;
  await reveal('placed');
  await reveal('own');
  assert.equal(shows(WORKTREE), `${EXPLORER}, no chat`);
});

test('Review shows the diffs of the worktree and leaves the focus in the chat', async () => {
  const { reveal, press, shows, code, activate } = setup();
  await reveal('placed');
  await press('review');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', `${SCM}, no chat`]);
  assert.deepEqual([code[WORKTREE].tabs(), code[WORKTREE].workbench.focus], [['changes'], 'editor']);
  await press('code');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', `${EXPLORER}, no chat`]);
  await press('review');
  // Its row shows the worktree's tab whole, with its own chat.
  await activate(WORKTREE);
  assert.deepEqual([shows(REPO), shows(WORKTREE)], [`${EXPLORER}, chat`, `${SCM}, chat`]);
});

test('Chat shows only the chat, and the worktree follows as any hidden tab does', async () => {
  const { reveal, press, shows } = setup();
  await reveal('placed');
  await press('chat');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', 'alone']);
  await press('code');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', `${EXPLORER}, no chat`]);
});

test('a worktree whose tab opens for the pair hides its chat once its VS Code has started', async () => {
  const { reveal, press, shows, helpers, chat, tab, code, tabs } = setup({ view: 'chat', open: [REPO] });
  await reveal('placed');
  assert.equal(tabs.size, 1);
  await press('code');
  code[WORKTREE].ownChat = true;
  assert.equal(shows(REPO), 'alone');
  helpers.set(WORKTREE, {});
  await chat.follow(tab(WORKTREE), () => {});
  assert.equal(shows(WORKTREE), `${EXPLORER}, no chat`);
  await reveal('own');
  assert.deepEqual([shows(WORKTREE), code[WORKTREE].ownChat], [`${EXPLORER}, chat`, false], 'the agent has the place of VS Code\'s own chat');
});

test('a late Antigravity chat closes on the code side of a running pair, but other views stay', async () => {
  const { reveal, shows, code } = setup();
  await reveal('placed');
  const right = code[WORKTREE];
  right.workbench.chat = true;
  right.view = 'workbench.view.extension.antigravity-sidebar';
  right.chatStays?.(true);
  await settle();
  assert.equal(shows(WORKTREE), `${EXPLORER}, no chat`);
  right.workbench.chat = true;
  right.chatStays(true);
  right.view = SCM;
  await settle();
  assert.equal(shows(WORKTREE), `${EXPLORER}, chat`, 'keep the view selected while the close was queued');
});

test('a chat that the agent opens by itself in a new worktree closes again, each time', async () => {
  const { reveal, press, shows, helpers, chat, tab, code } = setup({ view: 'chat', open: [REPO] });
  await reveal('placed');
  await press('code');
  helpers.set(WORKTREE, {});
  await chat.follow(tab(WORKTREE), () => {});
  for (let times = 0; times < 2; times++) {
    code[WORKTREE].workbench.chat = true;
    code[WORKTREE].chatStays(true);
    await settle();
    assert.equal(shows(WORKTREE), `${EXPLORER}, no chat`);
  }
  const pending = code[WORKTREE].chatStays;
  await reveal('own');
  assert.equal(shows(WORKTREE), `${EXPLORER}, chat`);
  // Shown whole, its chat is left alone.
  pending(true);
  await settle();
  assert.equal(shows(WORKTREE), `${EXPLORER}, chat`);
});

test('the code page stops watching when unpaired or forgotten, and watches on pairing again', async () => {
  const { reveal, press, chat, tab, code } = setup();
  const right = code[WORKTREE];
  await reveal('placed');
  const first = right.chatStays;
  assert.ok(first);
  await press('review');
  assert.equal(right.chatStays, first);
  await reveal('own');
  assert.equal(right.chatStays, undefined);
  await reveal('placed');
  assert.ok(right.chatStays);
  chat.forget(tab(WORKTREE));
  assert.equal(right.chatStays, undefined);
});

test('a closing bar is ignored and only agent chat is watched after startup', async () => {
  let now = 0, visible = true, id = SCM, check, timer;
  const bar = { checkVisibility: () => visible, querySelectorAll: () => [{ id, checkVisibility: () => true }] };
  const watching = new Set();
  class Observer {
    constructor(callback) { check = callback; }
    observe(element) { assert.equal(element, bar); watching.add(this); }
    disconnect() { watching.delete(this); }
  }
  const page = {
    document: { querySelector: () => bar }, window: {}, Date: { now: () => now },
    ResizeObserver: Observer, MutationObserver: Observer,
    setTimeout(run, ms) { assert.equal(ms, 300); timer = run; return 1; },
    clearTimeout() { timer = null; },
  };
  const seen = vm.runInNewContext(chatStaysScript(15000), page);
  assert.ok(timer, 'a bar opening during startup gets a grace period');
  now = 200;
  visible = false;
  check();
  assert.equal(timer, null);
  now = 20000;
  visible = true;
  check();
  assert.equal(timer, null, 'the source control view can stay open');
  id = 'workbench.view.extension.antigravity-sidebar';
  check();
  timer();
  assert.equal(await seen, true);
  assert.equal(watching.size, 0);

  const stopped = vm.runInNewContext(chatStaysScript(0), page);
  page.window.worktabsStopOwnChat();
  assert.equal(await stopped, false);
  assert.equal(watching.size, 0);
  assert.equal(timer, null);
});

test('a VS Code that stopped beside a chat has its own chat back when it starts alone, and not while it is still beside one', async () => {
  const { reveal, shows, chat, tab, activate } = setup();
  await reveal('placed');
  chat.forget(tab(WORKTREE));
  await chat.follow(tab(WORKTREE), () => {});
  assert.equal(shows(WORKTREE), `${EXPLORER}, no chat`);
  chat.forget(tab(WORKTREE));
  await activate(REPO);
  await chat.follow(tab(WORKTREE), () => {});
  assert.equal(shows(WORKTREE), `${EXPLORER}, chat`);
});

test('a chat that cannot stand alone takes the whole place, until the next click', async () => {
  const { reveal, shows, watches, code, pair, tab } = setup({ view: 'review' });
  await reveal('placed');
  // Claude Code opens a diff to approve in its own VS Code.
  code[REPO].workbench.maximized = false;
  watches[REPO]({ maximized: false, banner: false, insets: {} });
  await settle();
  assert.equal(pair.shown(), null);
  assert.equal(tab(REPO).immersive, null);
  assert.deepEqual([shows(REPO), shows(WORKTREE)], [`${EXPLORER}, chat`, `${SCM}, chat`], 'the diff stays in front');
  await reveal('placed');
  assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', `${SCM}, no chat`]);
});

test('a press that cannot show the chat alone says so and shows the tab whole', async () => {
  const { reveal, press, pair, failing, boxes, shows } = setup({ view: 'chat', open: [REPO] });
  await reveal('placed');
  failing.add(REPO);
  await press('code');
  assert.deepEqual([pair.shown(), shows(REPO)], [null, `${EXPLORER}, chat`]);
  assert.deepEqual(boxes, ['Could not show the chat on its own. The full workbench is shown.']);
});

test('a file linked in the chat opens in the worktree beside it, at the same place, and the chat is alone again', async () => {
  for (const view of ['code', 'review', 'chat']) {
    const { all, reveal, press, click, shows, code } = setup({ view });
    code[REPO].openFile('mine', { pinned: true });
    await reveal('placed');
    await press(view);
    await click();
    assert.equal(all.view, view === 'chat' ? 'code' : view);
    assert.deepEqual([shows(REPO), shows(WORKTREE)], ['alone', `${view === 'review' ? SCM : EXPLORER}, no chat`], view);
    assert.deepEqual([code[REPO].tabs(), code[WORKTREE].group.activeTab.label], [['mine'], FILE], view);
    const { start, end } = code[WORKTREE].group.activeTab.editor.selection;
    assert.deepEqual([start, end], [{ line: 4, character: 0 }, { line: 6, character: 2 }]);
  }
});

test('a file that was open beside the chat before the click stays open there', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { reveal, click, code } = setup();
  code[REPO].openFile(FILE, { pinned: true });
  now += 60000;
  await reveal('placed');
  await click();
  assert.deepEqual([code[REPO].tabs(), code[WORKTREE].tabs()], [[FILE], [FILE]]);
});

test('a relative link opens the file of the worktree, or the chat\'s own if the worktree has none', async () => {
  const [main, own] = ['file:///c%3A/src/repo/a.js', FILE];
  const upper = main.replace('c%3A', 'C%3A');
  for (const [target, missing, expected, opened = main] of [['a.js', [], own], ['./a.js', [], own], ['a.js', [], own, upper], ['a.js', [own], main], [main, [], main]]) {
    const { reveal, click, shows, code } = setup();
    await reveal('placed');
    for (const uri of missing) code[WORKTREE].missing.add(uri);
    await click(opened, target);
    await until(() => code[WORKTREE].tabs().length);
    assert.deepEqual([shows(REPO), code[WORKTREE].tabs()], ['alone', [expected]], `${target}, ${missing.length} missing`);
  }
});

test('a linked file waits for the worktree whose VS Code has yet to start', async () => {
  const { reveal, press, click, shows, helpers, chat, tab, code } = setup({ view: 'chat', open: [REPO] });
  await reveal('placed');
  await press('chat');
  await click();
  assert.deepEqual([shows(REPO), code[WORKTREE].tabs()], ['alone', []]);
  helpers.set(WORKTREE, {});
  await chat.follow(tab(WORKTREE), () => {});
  await settle();
  assert.deepEqual(code[WORKTREE].tabs(), [FILE]);
  assert.equal(shows(WORKTREE), `${EXPLORER}, no chat`);
});

test('a linked file still opens in a worktree whose row is clicked before its VS Code has started', async () => {
  const { reveal, press, click, activate, shows, helpers, chat, tab, code } = setup({ view: 'chat', open: [REPO] });
  await reveal('placed');
  await press('chat');
  await click();
  await activate(WORKTREE);
  helpers.set(WORKTREE, {});
  await chat.follow(tab(WORKTREE), () => {});
  await until(() => code[WORKTREE].tabs().length);
  assert.deepEqual([code[WORKTREE].tabs(), shows(WORKTREE)], [[FILE], `${EXPLORER}, chat`]);
});

test('a linked file that cannot open in the worktree shows in the chat\'s own tab, whole', async () => {
  for (const [view, broken] of [['code', 'take'], ['chat', 'take'], ['code', 'error'], ['chat', 'error'], ['code', 'open']]) {
    const { all, reveal, press, click, shows, failing, tab, code, pair, watches } = setup({ view });
    await reveal('placed');
    await press(view);
    if (broken === 'take') failing.add('/take-file');
    if (broken === 'error') tab(WORKTREE).server = 'error';
    if (broken === 'open') code[WORKTREE].missing.add(FILE);
    await click();
    await until(() => {
      // The page notices an editor that shows, whenever the app starts to watch it.
      if (shows(REPO) !== 'alone') watches[REPO]({ maximized: false, banner: false, insets: {} });
      return !pair.shown() && shows(REPO) !== 'alone';
    });
    assert.deepEqual([all.view, pair.shown(), shows(REPO)], ['code', null, `${EXPLORER}, chat`], `${view}, ${broken}`);
    assert.deepEqual([code[REPO].tabs(), code[WORKTREE].tabs()], [[FILE], []], `${view}, ${broken}`);
  }
});

test('the helper forgets that it hid the chat once the layout with it is saved, or the person closed it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { vscode, state, workbench } = fakeVsCode();
  const set = (body) => setSideChat(vscode, state, body);
  await set({ hidden: true, open: true });
  await set({ hidden: false });
  assert.equal(workbench.chat, true);
  // Closed by the person while the next pair shows.
  workbench.chat = false;
  await set({ hidden: true, open: false });
  t.mock.timers.tick(0);
  await set({ hidden: false });
  assert.equal(workbench.chat, false);
  workbench.chat = true;
  await set({ hidden: true, open: true });
  await set({ hidden: false });
  t.mock.timers.tick(10000);
  workbench.chat = false;
  await set({ hidden: false });
  assert.equal(workbench.chat, false);
});
