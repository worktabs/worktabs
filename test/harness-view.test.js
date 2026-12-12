const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarnessView } = require('../src/window/harness-view');

function contents(name, log) {
  return {
    send: (...args) => log.push([`${name}:send`, ...args]),
    focus: () => log.push([`${name}:focus`]),
    isDestroyed: () => false,
  };
}

function setup({ tab = true, load = async (repo) => ({ repo, record: {} }) } = {}) {
  const log = [];
  const view = (name) => ({ webContents: contents(name, log), setVisible: (on) => log.push([`${name}:visible`, on]) });
  const views = { win: {}, sidebar: view('sidebar'), harnessView: view('harness') };
  const active = tab ? { id: 't1', view: view('tab') } : null;
  const harness = createHarnessView({
    views: () => views, activeTab: () => active,
    raise: (v) => log.push(['raise', v === views.harnessView]),
    load, theme: () => ({ scheme: 'dark' }), changed: () => log.push(['changed']),
  });
  return { harness, log, views };
}

test('opening shows the view over the tab in front, and another repository only changes what it shows', () => {
  const { harness, log } = setup();
  harness.open('C:\\repo');
  assert.deepEqual(log, [['raise', true], ['harness:visible', true], ['tab:visible', false], ['harness:send', 'harness:show', 'C:\\repo'], ['harness:focus'], ['changed']]);
  assert.equal(harness.current(), 'C:\\repo');
  assert.equal(harness.isOpen(), true);
  log.length = 0;
  harness.open('C:\\other');
  assert.deepEqual(log, [['harness:send', 'harness:show', 'C:\\other'], ['harness:focus'], ['changed']]);
  // Nothing to open.
  log.length = 0;
  harness.open('');
  harness.open(null);
  assert.deepEqual(log, []);
});

test('closing brings the tab in front back with the focus, or the side bar without one', () => {
  const { harness, log } = setup();
  harness.close();
  assert.deepEqual(log, [], 'closing a closed view does nothing');
  harness.open('C:\\repo');
  log.length = 0;
  harness.close();
  assert.deepEqual(log, [['harness:visible', false], ['tab:visible', true], ['tab:focus'], ['changed']]);
  assert.equal(harness.current(), null);

  const empty = setup({ tab: false });
  empty.harness.open('C:\\repo');
  empty.log.length = 0;
  empty.harness.close();
  assert.deepEqual(empty.log, [['harness:visible', false], ['sidebar:focus'], ['changed']]);
});

test('a tab chosen while the view is open takes its place', () => {
  const { harness, log } = setup();
  harness.tabActivated();
  assert.deepEqual(log, []);
  harness.open('C:\\repo');
  log.length = 0;
  harness.tabActivated();
  assert.deepEqual(log, [['harness:visible', false], ['changed']]);
  assert.equal(harness.isOpen(), false);
});

test('the page gets the data of the repository shown, unless it changed while that was read', async () => {
  let release;
  const { harness } = setup({ load: (repo) => new Promise((resolve) => { release = () => resolve({ repo }); }) });
  assert.equal(await harness.get(), null, 'nothing while closed');
  harness.open('C:\\repo');
  const first = harness.get();
  release();
  const data = await first;
  assert.equal(data.repo, 'C:\\repo');
  assert.deepEqual(data.theme, { scheme: 'dark' });
  assert.equal(typeof data.now, 'number');
  const stale = harness.get();
  harness.open('C:\\other');
  release();
  assert.equal(await stale, null);
});

test('the theme goes to the page', () => {
  const { harness, log } = setup();
  harness.sendTheme({ scheme: 'light' });
  assert.deepEqual(log, [['harness:send', 'harness:theme', { scheme: 'light' }]]);
});
