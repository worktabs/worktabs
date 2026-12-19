const assert = require('node:assert/strict');
const test = require('node:test');
const { Document } = require('./support/sidebar-dom');
const { KEY_PRESS_MS, runPending, showKeyPresses } = require('../src/button-feedback');

function button(label = 'Restart now') {
  const document = new Document();
  const element = document.createElement('button');
  element.textContent = label;
  document.body.append(element);
  return { document, element };
}

const pending = (element) => ({
  busy: element.getAttribute('aria-busy'), disabled: element.getAttribute('aria-disabled'),
  look: element.dataset.pending, text: element.textContent,
});
const idle = (text) => ({ busy: null, disabled: null, look: undefined, text });

test('a pending button says what it waits for, ignores another activation and restores itself on success', async () => {
  const { element } = button();
  let finish;
  let runs = 0;
  const action = () => { runs++; return new Promise((resolve) => { finish = resolve; }); };
  const first = runPending(element, 'Checking tabs…', action);
  assert.deepEqual(pending(element), { busy: 'true', disabled: 'true', look: 'label', text: 'Checking tabs…' });
  assert.equal(await runPending(element, 'Checking tabs…', action), undefined);
  assert.equal(runs, 1);
  finish('done');
  assert.equal(await first, 'done');
  assert.deepEqual(pending(element), idle('Restart now'));
  // An action meant to repeat runs again at once.
  runPending(element, 'Checking tabs…', action);
  assert.equal(runs, 2);
  finish();
});

test('a pending button restores itself when the action fails or is canceled', async () => {
  const { element } = button('Check for updates');
  await assert.rejects(runPending(element, 'Checking…', async () => { throw new Error('offline'); }), /offline/);
  assert.deepEqual(pending(element), idle('Check for updates'));
  // A cancel settles the action without a result.
  assert.equal(await runPending(element, 'Checking…', async () => undefined), undefined);
  assert.deepEqual(pending(element), idle('Check for updates'));
});

test('without a label a pending button keeps its text and looks pressed', async () => {
  const { element } = button('⚙');
  let finish;
  const done = runPending(element, null, () => new Promise((resolve) => { finish = resolve; }));
  assert.deepEqual(pending(element), { busy: 'true', disabled: 'true', look: 'press', text: '⚙' });
  finish();
  await done;
  assert.deepEqual(pending(element), idle('⚙'));
});

test('keyboard activation shows the pressed look briefly, and a pointer or an unavailable button does not', () => {
  const { document, element } = button();
  const timers = [];
  showKeyPresses(document, { later: (fn, ms) => timers.push([fn, ms]) });
  element.dispatchEvent({ type: 'click', detail: 1 });
  assert.equal(element.classList.contains('key-pressed'), false);
  element.dispatchEvent({ type: 'click', detail: 0 });
  assert.equal(element.classList.contains('key-pressed'), true);
  assert.equal(timers[0][1], KEY_PRESS_MS);
  timers[0][0]();
  assert.equal(element.classList.contains('key-pressed'), false);
  element.setAttribute('aria-disabled', 'true');
  element.dispatchEvent({ type: 'click', detail: 0 });
  assert.equal(element.classList.contains('key-pressed'), false);
  assert.equal(timers.length, 1);
});
