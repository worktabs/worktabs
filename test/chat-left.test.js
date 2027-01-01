const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { CHAT_LEFT_SCRIPT } = require('../src/conversations/chat-left');

function workbench() {
  const listeners = new Map();
  const window = {
    addEventListener(name, listen) { listeners.set(name, listen); },
    removeEventListener(name) { listeners.delete(name); },
    dispatchEvent(event) { listeners.get(event.type)?.(event); if (!event.stopped) moves.push(event.clientX); },
  };
  const moves = [];
  let update;
  class Observer {
    constructor(callback) { update = callback; }
    observe() {}
  }
  const cell = () => ({ style: {}, checkVisibility: () => true });
  const activity = cell(), explorer = cell(), code = cell(), chat = cell();
  const views = [activity, explorer, code, chat];
  const dividers = [cell(), cell(), cell()];
  const last = dividers[2];
  last.contains = (target) => last === target;
  const split = { matches: () => true, querySelector: () => ({ children: dividers }) };
  const row = { children: views, parentElement: { parentElement: split }, lastElementChild: chat };
  Object.assign(chat, { parentElement: row, offsetLeft: 800, offsetWidth: 300 });
  const view = { ...cell(), id: 'workbench.view.extension.codexSecondaryViewContainer' };
  const bar = { ...cell(), parentElement: chat, querySelectorAll: () => [view] };
  chat.getBoundingClientRect = () => ({ left: chat.offsetLeft });
  bar.getBoundingClientRect = () => ({ right: chat.offsetLeft + chat.offsetWidth - 4 });
  const editor = cell();
  row.contains = (item) => item === editor;
  const document = { querySelector: (selector) => selector.includes('auxiliarybar') ? bar : selector.includes('editor') ? editor : {} };
  const context = vm.createContext({ window, document, ResizeObserver: Observer, MutationObserver: Observer,
    MouseEvent: class { constructor(type, options) { Object.assign(this, options, { type }); } } });
  vm.runInContext(CHAT_LEFT_SCRIPT, context);
  const fire = (type, x, target = last) => window.dispatchEvent({ type, target, clientX: x, button: 0, buttons: 1,
    stopImmediatePropagation() { this.stopped = true; } });
  return { views, dividers, row, chat, view, editor, refresh: () => update(), fire, moves, context };
}

test('Code puts the agent before the activity bar, sidebar and editor, keeping both dividers', () => {
  const { views, dividers, chat, refresh, context } = workbench();
  const positions = (cells) => cells.map((cell) => cell.style.translate);
  assert.deepEqual(positions(views), ['300px', '300px', '300px', '-800px']);
  assert.deepEqual(positions(dividers), ['300px', '300px', '-504px']);
  vm.runInContext(CHAT_LEFT_SCRIPT, context);
  chat.offsetWidth = 350;
  chat.offsetLeft = 750;
  refresh();
  assert.deepEqual(positions(views), ['350px', '350px', '350px', '-750px']);
  assert.equal(dividers[2].style.translate, '-404px');
});

test('only the chat divider reverses the native drag direction', () => {
  const { fire, moves, dividers } = workbench();
  fire('mousedown', 300);
  fire('mousemove', 360);
  fire('mouseup', 360);
  fire('mousedown', 600, dividers[1]);
  fire('mousemove', 655);
  assert.deepEqual(moves, [300, 240, 360, 600, 655]);
});

test('returning to Chat during a drag stops the direction change', () => {
  const { fire, moves, editor, refresh } = workbench();
  fire('mousedown', 300);
  editor.checkVisibility = () => false;
  refresh();
  fire('mousemove', 320);
  assert.deepEqual(moves, [300, 320]);
});

test('Chat, another view, and an unsupported grid clear the translations', () => {
  const { views, dividers, view, editor, row, chat, refresh } = workbench();
  const standard = () => assert.ok([...views, ...dividers].every((item) => !item.style.translate));
  editor.checkVisibility = () => false;
  refresh();
  standard();
  editor.checkVisibility = () => true;
  view.id = 'other';
  refresh();
  standard();
  view.id = 'workbench.view.extension.claude-sidebar-secondary';
  refresh();
  assert.equal(chat.style.translate, '-800px');
  view.id = 'workbench.view.extension.antigravity-sidebar';
  refresh();
  assert.equal(chat.style.translate, '-800px');
  row.lastElementChild = views[0];
  refresh();
  standard();
});
