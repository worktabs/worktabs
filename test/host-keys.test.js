const assert = require('node:assert/strict');
const test = require('node:test');
const { hostKeyAction } = require('../src/window/host-keys');

const key = (input) => ({ type: 'keyDown', control: false, alt: false, shift: false, meta: false, ...input });

test('plain Escape in a Home viewer returns to the work view', () => {
  const escape = key({ key: 'Escape' });
  assert.equal(hostKeyAction(escape, { viewerFocused: true }), 'back');
  assert.equal(hostKeyAction(escape), null);
  assert.equal(hostKeyAction(escape, { viewerFocused: true, dialogOpen: true }), null);
  for (const modifier of ['control', 'alt', 'meta', 'shift', 'isAutoRepeat']) {
    assert.equal(hostKeyAction({ ...escape, [modifier]: true }, { viewerFocused: true }), null);
  }
  assert.equal(hostKeyAction({ ...escape, type: 'keyUp' }, { viewerFocused: true }), null);
});

test('only an active startup panel can take F6 outside dialogs', () => {
  const f6 = key({ key: 'F6' });
  assert.equal(hostKeyAction(f6), null);
  assert.equal(hostKeyAction(f6, { startupVisible: true }), 'startup');
  assert.equal(hostKeyAction(f6, { startupVisible: true, dialogOpen: true }), null);
  assert.equal(hostKeyAction({ ...f6, shift: true }, { startupVisible: true }), null);
});

test('Ctrl+Alt+PageDown and PageUp switch tabs, but not while a dialog is up', () => {
  assert.equal(hostKeyAction(key({ control: true, alt: true, key: 'PageDown' })), 'next');
  assert.equal(hostKeyAction(key({ control: true, alt: true, key: 'PageUp' })), 'previous');
  assert.equal(hostKeyAction(key({ control: true, alt: true, key: 'PageUp' }), { dialogOpen: true }), null);
  assert.equal(hostKeyAction(key({ control: true, alt: true, shift: true, key: 'PageUp' })), null);
  assert.equal(hostKeyAction({ ...key({ control: true, alt: true, key: 'PageUp' }), type: 'keyUp' }), null);
});

test('Ctrl+V and Cmd+V are left to the page', () => {
  assert.equal(hostKeyAction(key({ control: true, code: 'KeyV' })), null);
  assert.equal(hostKeyAction(key({ meta: true, code: 'KeyV' })), null);
});
