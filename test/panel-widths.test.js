const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { createPanelWidths } = require('../src/conversations/panel-widths');

const settle = () => new Promise((resolve) => setImmediate(resolve));

// A tab's workbench: the activity bar (48), the primary side bar, the editor, the chat, and the
// sashes between them. A hidden part takes no room, and the editor takes what the others leave.
// A sash moves as in VS Code when events are dispatched at it. `building`: no parts yet.
function workbench({ width = 1600, sidebar = 300, chat = 300, building = false } = {}) {
  const size = { width, sidebar, chat };
  const open = { sidebar: true, editor: true, chat: true };
  let built = !building;
  const listeners = new Map();
  const timers = new Map();
  const observers = { resize: null, mutation: null };
  let timer = 0;
  let drag = null;

  const taken = (name) => (open[name] ? size[name] : 0);
  const editorWidth = () => (open.editor ? size.width - 48 - taken('sidebar') - taken('chat') : 0);
  const box = (left, wide) => ({ left, width: wide, right: left + wide, top: 0, bottom: 900, height: 900 });
  const element = (name, rect) => ({ checkVisibility: () => open[name] ?? true, getBoundingClientRect: rect });
  const parts = {
    sidebar: element('sidebar', () => box(48, taken('sidebar'))),
    editor: element('editor', () => box(48 + taken('sidebar'), editorWidth())),
    auxiliarybar: element('chat', () => box(48 + taken('sidebar') + editorWidth(), taken('chat'))),
  };
  const fire = (event) => { for (const listen of [...(listeners.get(event.type) ?? [])]) listen(event); };
  const sash = (name, edge) => ({
    closest: (selector) => (selector === '.monaco-sash.vertical' ? true : null),
    getBoundingClientRect: () => box(edge() - 2, 4),
    dispatchEvent(event) {
      drag = { name, from: event.clientX };
      fire(Object.assign(event, { isTrusted: false, target: this }));
    },
  });
  const sashes = {
    sidebar: sash('sidebar', () => 48 + taken('sidebar')),
    chat: sash('chat', () => 48 + taken('sidebar') + editorWidth()),
  };
  const window = {
    addEventListener(name, listen) { listeners.set(name, (listeners.get(name) ?? new Set()).add(listen)); },
    removeEventListener(name, listen) { listeners.get(name)?.delete(listen); },
    dispatchEvent(event) {
      fire(Object.assign(event, { isTrusted: false }));
      if (event.type !== 'mouseup' || !drag) return;
      const moved = event.clientX - drag.from;
      size[drag.name] += drag.name === 'sidebar' ? moved : -moved;
      drag = null;
    },
  };
  const document = {
    querySelector(selector) {
      if (selector === '.monaco-workbench') return { getBoundingClientRect: () => box(0, size.width) };
      if (!built) return null;
      return parts[selector.match(/\.part\.(\w+)/)[1]];
    },
    querySelectorAll: () => Object.values(sashes),
  };
  const context = vm.createContext({
    window, document,
    MouseEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    ResizeObserver: class { constructor(callback) { observers.resize = callback; } observe() {} },
    MutationObserver: class { constructor(callback) { observers.mutation = callback; } observe() {} disconnect() { observers.mutation = null; } },
    setTimeout: (run) => { timers.set(++timer, run); return timer; },
    clearTimeout: (id) => timers.delete(id),
  });

  const page = {
    size, open, sashes, fire,
    // As executeJavaScript does, which copies the answer out of the page.
    async run(script) {
      const answer = await vm.runInContext(script, context);
      return answer === undefined ? answer : JSON.parse(JSON.stringify(answer));
    },
    flush() {
      const due = [...timers.values()];
      timers.clear();
      for (const run of due) run();
    },
    resized() {
      observers.resize();
      page.flush();
    },
    build() {
      built = true;
      observers.mutation();
    },
    // The person's own drag: `change` is what VS Code does of it.
    drag(change, { target = sashes.sidebar, button = 0, isTrusted = true } = {}) {
      fire({ type: 'mousedown', isTrusted, button, target });
      change();
      fire({ type: 'mouseup' });
      page.flush();
    },
    widths: () => [taken('sidebar'), taken('chat')],
  };
  return page;
}

// Tabs by id, each with a workbench of its own, followed as their pages load.
function setup(pages = { a: workbench() }, { saved, front = 'a', sleeping = [], view } = {}) {
  const scripts = [];
  const tabs = new Map(Object.entries(pages).map(([id, page]) => [id, {
    id, server: sleeping.includes(id) ? 'sleeping' : 'running', page,
    view: { webContents: { isDestroyed: () => false, executeJavaScript: (script) => { scripts.push(id); return page.run(script); } } },
  }]));
  let saves = 0;
  const panel = createPanelWidths({ tabs, inFront: (tab) => tab.id === front, save: () => saves++, view });
  panel.load(saved && { code: saved });
  const follow = async (id) => {
    panel.follow(tabs.get(id));
    await settle();
  };
  return { panel, tabs, scripts, follow, saves: () => saves };
}

test('a tab takes the shared widths as its page loads, keeping the editor its minimum', async () => {
  const page = workbench();
  const { follow } = setup({ a: page }, { saved: { sidebar: 260, chat: 500 } });
  await follow('a');
  assert.deepEqual(page.widths(), [260, 500]);

  const narrow = workbench({ width: 900 });
  const { follow: followNarrow, saves } = setup({ a: narrow }, { saved: { sidebar: 260, chat: 500 } });
  await followNarrow('a');
  assert.deepEqual(narrow.widths(), [260, 900 - 48 - 260 - 220]);
  assert.equal(saves(), 0, 'what a narrow window leaves is not kept');
  narrow.size.width = 1600;
  narrow.resized();
  assert.deepEqual(narrow.widths(), [260, 500], 'back once there is room');
});

test('the widths are fitted once the workbench is built', async () => {
  const page = workbench({ building: true });
  const { follow } = setup({ a: page }, { saved: { sidebar: 260, chat: 500 } });
  await follow('a');
  assert.deepEqual(page.widths(), [300, 300]);
  page.build();
  assert.deepEqual(page.widths(), [260, 500]);
});

test('a drag reports only the part it changed', async () => {
  const page = workbench();
  const { panel, follow, saves } = setup({ a: page });
  await follow('a');
  page.drag(() => { page.size.chat = 420; }, { target: page.sashes.chat });
  await settle();
  assert.deepEqual(panel.toJSON().code, { chat: 420, sidebar: null });
  page.drag(() => { page.size.sidebar = 250; });
  await settle();
  assert.deepEqual(panel.toJSON().code, { chat: 420, sidebar: 250 });
  assert.equal(saves(), 2);
});

test('events of a script, other buttons and drags inside the editor report nothing', async () => {
  const page = workbench();
  const { panel, follow, saves } = setup({ a: page });
  await follow('a');
  page.drag(() => { page.size.chat = 420; }, { isTrusted: false });
  page.drag(() => { page.size.chat = 430; }, { button: 2 });
  page.drag(() => { page.size.chat = 440; }, { target: { closest: () => null } });
  // A sash between two editor groups leaves the panels as they are.
  page.drag(() => {});
  await settle();
  assert.deepEqual(panel.toJSON().code, { chat: null, sidebar: null });
  assert.equal(saves(), 0);
});

test('a closed side bar is not opened, and one dragged shut is not remembered', async () => {
  const page = workbench();
  page.open.chat = false;
  const { panel, follow } = setup({ a: page }, { saved: { sidebar: 260, chat: 500 } });
  await follow('a');
  assert.deepEqual(page.widths(), [260, 0]);
  page.drag(() => { page.open.sidebar = false; });
  await settle();
  assert.deepEqual(panel.toJSON().code, { chat: 500, sidebar: 260 });
});

test('a part that becomes visible is fitted, and a width changed another way stays', async () => {
  const page = workbench();
  page.open.chat = false;
  const { follow } = setup({ a: page }, { saved: { sidebar: 260, chat: 500 } });
  await follow('a');
  // VS Code's Increase View Width.
  page.size.sidebar = 320;
  page.resized();
  assert.deepEqual(page.widths(), [320, 0]);
  page.open.chat = true;
  page.resized();
  assert.deepEqual(page.widths(), [260, 500]);
  // The chat alone, then the editor back with what VS Code restores.
  page.open.editor = false;
  page.open.sidebar = false;
  page.resized();
  page.open.editor = true;
  page.open.sidebar = true;
  page.size.sidebar = 170;
  page.resized();
  assert.deepEqual(page.widths(), [260, 500]);
});

test('nothing is fitted while the person drags a divider', async () => {
  const page = workbench();
  const { follow } = setup({ a: page }, { saved: { sidebar: 260, chat: 500 } });
  await follow('a');
  page.fire({ type: 'mousedown', isTrusted: true, button: 0, target: page.sashes.sidebar });
  page.size.sidebar = 400;
  page.size.width = 1500;
  page.resized();
  assert.deepEqual(page.widths(), [400, 500]);
});

test('a drag made before anyone waits for it is kept', async () => {
  const page = workbench();
  const { panel, tabs } = setup({ a: page });
  const { panelWidthsScript, NEXT_DRAG_SCRIPT } = require('../src/conversations/panel-widths');
  await page.run(panelWidthsScript(panel.toJSON()));
  page.drag(() => { page.size.chat = 420; });
  page.drag(() => { page.size.sidebar = 250; });
  panel.follow(tabs.get('a'));
  await settle();
  assert.deepEqual(panel.toJSON().code, { chat: 420, sidebar: 250 });
  // A new call takes over from the one waiting.
  const first = page.run(NEXT_DRAG_SCRIPT);
  page.run(NEXT_DRAG_SCRIPT);
  assert.equal(await first, null);
});

test('a drag in one tab reaches the other running tabs, not sleeping ones, and is saved', async () => {
  const pages = { a: workbench(), b: workbench(), c: workbench() };
  const { panel, follow, scripts, saves } = setup(pages, { sleeping: ['c'] });
  await follow('a');
  await follow('b');
  pages.a.drag(() => { pages.a.size.chat = 420; }, { target: pages.a.sashes.chat });
  await settle();
  assert.deepEqual(pages.b.widths(), [300, 420]);
  assert.deepEqual(pages.c.widths(), [300, 300]);
  assert.ok(!scripts.includes('c'));
  assert.equal(saves(), 1);
  assert.equal(panel.get('chat'), 420);
  // The other way round, the tabs still being followed.
  pages.b.drag(() => { pages.b.size.chat = 380; }, { target: pages.b.sashes.chat });
  await settle();
  assert.deepEqual(pages.a.widths(), [300, 380]);
});

test('following ends with the page or the tab, without an error', async () => {
  const { panel, tabs } = setup();
  const tab = tabs.get('a');
  tab.view.webContents.executeJavaScript = async () => { throw new Error('page gone'); };
  await panel.follow(tab);
  tabs.clear();
  await panel.follow(tab);
});

test('the first widths come from the tab in front, and only for parts not known', async () => {
  const pages = { a: workbench({ sidebar: 280, chat: 450 }), b: workbench() };
  const { panel, tabs, saves } = setup(pages, { saved: { chat: 500 } });
  await panel.seed(tabs.get('b'));
  assert.deepEqual(panel.toJSON().code, { chat: 500, sidebar: null }, 'not the tab behind');
  pages.a.open.editor = false;
  await panel.seed(tabs.get('a'));
  assert.equal(panel.get('sidebar'), null, 'not while the editor is hidden');
  pages.a.open.editor = true;
  await panel.seed(tabs.get('a'));
  await settle();
  assert.deepEqual(panel.toJSON().code, { chat: 500, sidebar: 280 });
  assert.equal(saves(), 1);
  // The seeded tab has the widths too, and returns to them.
  pages.a.size.width = 1500;
  pages.a.resized();
  assert.deepEqual(pages.a.widths(), [280, 500]);
  await panel.seed(tabs.get('a'));
  assert.equal(saves(), 1);
});

test('load takes only positive whole pixels, and a restart keeps the widths', () => {
  const { panel } = setup();
  for (const saved of [undefined, null, 'wide', { chat: -1, sidebar: 0 }, { chat: 300.5, sidebar: '300' }]) {
    panel.load(saved);
    assert.deepEqual(panel.toJSON().code, { chat: null, sidebar: null }, JSON.stringify(saved));
  }
  panel.remember({ chat: 420, sidebar: Number.NaN });
  const next = setup().panel;
  next.load(JSON.parse(JSON.stringify(panel.toJSON())));
  assert.deepEqual(next.toJSON().code, { chat: 420, sidebar: null });
});

test('the first widths after an update are not those a narrow window squeezed', async () => {
  // The editor is at its minimum.
  const { panel, tabs } = setup({ a: workbench({ width: 600, sidebar: 190, chat: 190 }) });
  await panel.seed(tabs.get('a'));
  assert.deepEqual(panel.toJSON().code, { chat: null, sidebar: null });

  // The width kept per repository, the one read last, and what the side bar had before Chat.
  panel.load(undefined, { '/src/app': 420, '/src/web': 380 });
  panel.suggest({ chat: 200, sidebar: 270 });
  assert.deepEqual(panel.toJSON().code, { chat: 380, sidebar: 270 });

  panel.load({ code: { chat: 350, sidebar: null } }, { '/src/app': 420 });
  assert.deepEqual(panel.toJSON().code, { chat: 350, sidebar: null });
});

test('a part that widens gets the room the other one leaves, whichever it is', async () => {
  const pages = { a: workbench({ sidebar: 200, chat: 1000 }), b: workbench({ sidebar: 1000, chat: 300 }) };
  const { panel, tabs } = setup(pages, { saved: { sidebar: 500, chat: 300 } });
  panel.follow(tabs.get('a'));
  await settle();
  assert.deepEqual(pages.a.widths(), [500, 300]);

  panel.load({ code: { sidebar: 300, chat: 700 } });
  panel.follow(tabs.get('b'));
  await settle();
  assert.deepEqual(pages.b.widths(), [300, 700]);
});

test('Review takes the widths of Code until the person drags there, and keeps its own', async () => {
  let view = 'code';
  const pages = { a: workbench(), b: workbench() };
  const { panel, follow } = setup(pages, { saved: { sidebar: 260, chat: 500 }, view: () => view });
  await follow('a');
  await follow('b');
  view = 'review';
  panel.apply();
  await settle();
  assert.deepEqual(pages.b.widths(), [260, 500]);
  pages.a.drag(() => { pages.a.size.chat = 420; }, { target: pages.a.sashes.chat });
  await settle();
  assert.deepEqual(panel.toJSON(), { code: { chat: 500, sidebar: 260 }, review: { chat: 420, sidebar: null } });
  assert.deepEqual(pages.b.widths(), [260, 420]);
  view = 'chat';
  panel.apply();
  await settle();
  assert.deepEqual([pages.a.widths(), pages.b.widths()], [[260, 500], [260, 500]]);
  // First widths are Code's, whatever is chosen.
  view = 'review';
  panel.load(undefined);
  panel.suggest({ chat: 330, sidebar: 270 });
  assert.deepEqual(panel.toJSON(), { code: { chat: 330, sidebar: 270 }, review: { chat: null, sidebar: null } });
  const restarted = setup().panel;
  restarted.load(JSON.parse(JSON.stringify({ code: { chat: 500, sidebar: 260 }, review: { chat: 420 } })));
  assert.deepEqual(restarted.toJSON(), { code: { chat: 500, sidebar: 260 }, review: { chat: 420, sidebar: null } });
});
