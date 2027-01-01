const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createDialogView } = require('../src/window/dialog-view');

const settings = { kind: 'settings', buttons: ['Save', 'Cancel'], cancelId: 1 };

function contents(name, calls) {
  return { name, sent: [], send(...args) { this.sent.push(args); }, focus: () => calls.push(['focus', name]) };
}

function setup({ focusedName = 'sidebar', windowFocused = true, active = true, harness = false } = {}) {
  const calls = [];
  const sidebar = { webContents: contents('sidebar', calls) };
  const tab = { view: { webContents: contents('tab', calls) } };
  const pages = [];
  function createView() {
    const load = Promise.withResolvers();
    const page = Object.assign(new EventEmitter(), contents('dialog', calls), {
      loadFile: () => load.promise, isDestroyed: () => false,
      close: () => { calls.push(['close']); page.emit('destroyed'); },
    });
    pages.push({ page, load });
    return { webContents: page };
  }
  const win = {
    isFocused: () => windowFocused, flashFrame: (on) => calls.push(['flash', on]),
    isDestroyed: () => false,
    contentView: { addChildView: () => calls.push(['add']), removeChildView: () => calls.push(['remove']) },
  };
  const state = { win, sidebar, focused: focusedName === 'tab' ? tab.view.webContents : sidebar.webContents };
  const view = createDialogView({
    views: () => ({ win: state.win, sidebar }), createView, layout: () => calls.push(['layout']),
    focused: () => state.focused,
    activeTab: () => (active ? tab : undefined),
    theme: () => ({ scheme: 'dark' }),
    refreshSeen: () => calls.push(['seen']),
    covering: () => (harness ? state.harness : null),
  });
  state.harness = contents('harness', calls);
  if (focusedName === 'harness') state.focused = state.harness;
  return { view, calls, pages, state };
}

test('the first prompt uses the ready reply and queued prompts share the page and focus', async () => {
  const { view, calls, pages } = setup({ windowFocused: false });
  assert.equal(view.view(), null);
  const answer = view.messageBox({ message: 'Hello', buttons: ['OK', 'Cancel'] });
  const next = view.messageBox({ message: 'Next' });
  const page = view.view().webContents;
  assert.deepEqual(page.sent, []);
  assert.deepEqual(calls, [['add'], ['layout'], ['focus', 'dialog'], ['seen'], ['flash', true]]);
  const first = view.dialogs.current.id;
  assert.equal(view.dialogs.answer(first, 0, false), true);
  assert.equal(view.dialogs.answer(first, 1), false);
  assert.deepEqual(await answer, { response: 0, checkboxChecked: false });
  const [channel, dialog, theme] = page.sent[0];
  assert.equal(channel, 'dialog:show');
  assert.equal(dialog.message, 'Next');
  assert.deepEqual(theme, { scheme: 'dark' });
  assert.equal(pages.length, 1);
  view.dialogs.answer(dialog.id, 0);
  await next;
  assert.equal(view.view(), null);
  assert.deepEqual(calls.slice(-4), [['remove'], ['close'], ['focus', 'sidebar'], ['seen']]);
});

test('late events from a canceled load cannot affect a new dialog', async () => {
  const { view, pages } = setup();
  const pending = view.messageBox({ buttons: ['OK', 'Cancel'], cancelId: 1 });
  const old = view.dialogs.current.id;
  view.dialogs.cancelAll();
  const next = view.dialogs.open(settings);
  pages[0].load.reject(new Error('aborted'));
  pages[0].page.emit('render-process-gone');
  assert.equal((await pending).response, 1);
  assert.equal(view.fromSettingsDialog(pages[0].page), false);
  assert.equal(view.fromSettingsDialog(pages[1].page), true);
  assert.equal(view.dialogs.answer(old, 0), false);
  assert.equal(view.dialogs.answer(view.dialogs.current.id, 0), true);
  assert.equal((await next).response, 0);
});

test('a failed page cancels every prompt once and a later request retries', async () => {
  const { view, pages, calls } = setup();
  for (const failure of ['load', 'preload-error', 'render-process-gone', 'destroyed']) {
    const answers = [view.messageBox({ buttons: ['OK', 'Cancel'], cancelId: 1 }), view.dialogs.open(settings)];
    const { load, page } = pages.at(-1);
    if (failure === 'load') load.reject(new Error('load failed'));
    else {
      if (failure === 'destroyed') view.view().webContents = undefined;
      page.emit(failure);
    }
    assert.deepEqual((await Promise.all(answers)).map(a => a.response), [1, 1]);
    assert.equal(view.view(), null);
  }
  assert.equal(calls.filter(([op]) => op === 'remove').length, 4);
});

test('closing the window during load releases the page without returning focus', async () => {
  const { view, state, calls, pages } = setup();
  const answer = view.dialogs.open(settings);
  state.win.isDestroyed = () => true;
  view.dialogs.cancelAll();
  pages[0].load.reject(new Error('aborted'));
  assert.equal((await answer).response, 1);
  assert.deepEqual(calls.at(-1), ['close']);
  assert.equal(view.view(), null);
});

test('the focus goes to the tab in front unless the side bar had it', async () => {
  const { view, calls } = setup({ focusedName: 'tab' });
  view.messageBox({ message: 'One' });
  view.dialogs.answer(view.dialogs.current.id, 0);
  assert.deepEqual(calls.at(-2), ['focus', 'tab']);

  const opened = setup({ focusedName: 'sidebar' });
  opened.view.messageBox({ message: 'Two' });
  // A dialog that opened a tab hands the focus to it.
  opened.view.forgetFocus();
  opened.view.dialogs.answer(opened.view.dialogs.current.id, 0);
  assert.deepEqual(opened.calls.at(-2), ['focus', 'tab']);

  const empty = setup({ focusedName: 'tab', active: false });
  empty.view.messageBox({ message: 'Three' });
  empty.view.dialogs.answer(empty.view.dialogs.current.id, 0);
  assert.deepEqual(empty.calls.at(-2), ['focus', 'sidebar']);
});

test('the Harness view over the tab takes the focus back in its place', () => {
  const { view, calls } = setup({ focusedName: 'harness', harness: true });
  view.messageBox({ message: 'Quit?' });
  view.dialogs.answer(view.dialogs.current.id, 1);
  assert.deepEqual(calls.at(-2), ['focus', 'harness']);
  // With no tab under it too.
  const alone = setup({ focusedName: 'harness', harness: true, active: false });
  alone.view.messageBox({ message: 'Quit?' });
  alone.view.dialogs.answer(alone.view.dialogs.current.id, 1);
  assert.deepEqual(alone.calls.at(-2), ['focus', 'harness']);
  // The side bar keeps the focus it had.
  const side = setup({ focusedName: 'sidebar', harness: true });
  side.view.messageBox({ message: 'Quit?' });
  side.view.dialogs.answer(side.view.dialogs.current.id, 1);
  assert.deepEqual(side.calls.at(-2), ['focus', 'sidebar']);
});

test('without a window a dialog is canceled at once', async () => {
  const { view, state, pages } = setup();
  state.win = null;
  assert.deepEqual(await view.messageBox({ buttons: ['Yes', 'No'], cancelId: 1 }), { response: 1, checkboxChecked: false });
  assert.equal(pages.length, 0);
});

test('the text of the dialog in front, and whether a sender is the settings dialog', () => {
  const { view } = setup();
  assert.equal(view.currentText(), null);
  view.messageBox({ message: 'Message', detail: 'Detail' });
  assert.equal(view.currentText(), 'Message\n\nDetail');
  assert.equal(view.fromSettingsDialog(view.view().webContents), false);
  view.dialogs.cancelAll();
  view.dialogs.open(settings);
  assert.equal(view.fromSettingsDialog(view.view().webContents), true);
  assert.equal(view.fromSettingsDialog({}), false);
});

test('without a window every dialog is canceled at once and none waits for a later window', async () => {
  const { view, state, pages } = setup();
  state.win = null;
  await view.openOnce(settings);
  assert.equal((await view.dialogs.open(settings)).response, 1);
  assert.equal((await view.messageBox({ buttons: ['OK', 'Cancel'] })).response, 1);
  assert.equal(view.dialogs.current, null);
  assert.equal(pages.length, 0);
});

test('Settings opens once however often it is asked, and the ask settles once the page shows it', async () => {
  const { view, pages } = setup();
  let shown = false;
  const first = view.openOnce(settings).then(() => { shown = true; });
  const second = view.openOnce(settings);
  assert.equal(view.dialogs.has((dialog) => dialog.kind === 'settings'), true);
  assert.equal(pages.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shown, false, 'the page has not asked for its dialog yet');
  const { dialog } = view.ready();
  assert.equal(dialog.kind, 'settings');
  await Promise.all([first, second]);
  assert.equal(shown, true);
  // Once it shows, another ask settles at once and still queues nothing.
  await view.openOnce(settings);
  assert.equal(view.dialogs.answer(dialog.id, 1), true);
  assert.equal(view.dialogs.current, null);

  // After it closes, Settings opens again.
  const reopened = view.openOnce(settings);
  assert.equal(view.dialogs.current.kind, 'settings');
  assert.equal(pages.length, 2);
  view.dialogs.cancelAll();
  await reopened;
});

test('a Settings ask behind another dialog settles once that one shows, and queues one Settings', async () => {
  const { view } = setup();
  const prompt = view.messageBox({ message: 'Remove?', buttons: ['OK', 'Cancel'] });
  const ask = view.openOnce(settings);
  view.openOnce(settings);
  view.ready();
  await ask;
  view.dialogs.answer(view.dialogs.current.id, 1);
  await prompt;
  assert.equal(view.dialogs.current.kind, 'settings');
  view.dialogs.answer(view.dialogs.current.id, 1);
  assert.equal(view.dialogs.current, null);
});
