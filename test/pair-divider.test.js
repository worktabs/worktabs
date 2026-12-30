const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { attachDivider } = require('../src/window/divider-preload');
const { createPairDivider } = require('../src/window/pair-divider');

const settle = () => new Promise((resolve) => setImmediate(resolve));

function page(limits = { width: 400, min: 300, max: 1000 }) {
  const listeners = {};
  const classes = new Set();
  const calls = [];
  const line = { style: {} };
  const root = { setPointerCapture() {}, classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) } };
  attachDivider({
    window: { document: { documentElement: root }, addEventListener: (name, listener) => { listeners[name] = listener; } }, line,
    host: { start: async () => limits, resize: (width) => calls.push(['resize', width]), end: (width) => calls.push(['end', width]) },
  });
  const fire = (name, event = {}) => listeners[name]({ button: 0, buttons: 1, pointerId: 1, ...event });
  return { fire, calls, line, classes };
}

test('the divider follows the mouse on the screen within its limits, and a click changes nothing', async () => {
  const { fire, calls, line, classes } = page();
  fire('pointerdown', { screenX: 900 });
  await settle();
  assert.deepEqual([line.style.left, [...classes]], ['400px', ['dragging']]);
  // The page now covers both tabs, so the place in the page is another one.
  fire('pointermove', { screenX: 950, clientX: 450 });
  fire('pointermove', { screenX: 100 });
  fire('pointerup');
  fire('lostpointercapture');
  assert.deepEqual(calls, [['resize', 450], ['resize', 300], ['end', 300]]);
  assert.deepEqual([line.style.left, [...classes]], ['', []]);
  calls.length = 0;
  fire('pointerdown', { screenX: 5 });
  await settle();
  fire('pointerup');
  assert.deepEqual(calls, [['end', null]]);
});

test('a divider let go before the app answers, outside the window or with nothing to drag ends its drag', async () => {
  const { fire, calls } = page();
  fire('pointerdown', { screenX: 5 });
  fire('pointerup');
  await settle();
  fire('pointermove', { screenX: 50 });
  assert.deepEqual(calls, [['end', null]]);
  fire('pointerdown', { screenX: 5 });
  await settle();
  fire('pointermove', { screenX: 50, buttons: 0 });
  assert.deepEqual(calls.slice(1), [['end', null]]);
  const none = page(null);
  none.fire('pointerdown', { screenX: 5 });
  await settle();
  assert.deepEqual(none.calls, [['end', null]]);
});

test('the keyboard focus goes back to the tab that had it, and a lost page ends the drag', () => {
  const calls = [];
  const tab = (name, front = true) => ({ front, view: { webContents: { focus: () => calls.push(name) } } });
  const made = [];
  const divider = createPairDivider({ active: () => tab('chat'), inFront: (each) => each.front, ended: () => calls.push('ended'),
    makeView: () => {
      const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, loadFile: () => calls.push('load'), setWindowOpenHandler() {} });
      made.push({ webContents });
      return made.at(-1);
    } });
  assert.equal(divider.view(), null);
  divider.show();
  divider.show();
  assert.equal(made.length, 1);
  const { webContents } = divider.view();
  webContents.emit('focus');
  divider.focusedOn(tab('code'));
  webContents.emit('focus');
  divider.focusedOn(tab('closed', false));
  webContents.emit('focus');
  webContents.emit('render-process-gone');
  assert.deepEqual(calls, ['load', 'chat', 'code', 'chat', 'ended', 'load']);
});
