const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Document } = require('./support/sidebar-dom');

test('dialogs follow the system until ready and use the themes sent with each prompt and update', async () => {
  const directory = path.join(__dirname, '..', 'src', 'dialog');
  const html = fs.readFileSync(path.join(directory, 'index.html'), 'utf8');
  const document = new Document();
  for (const [, tag, id] of html.matchAll(/<(\w+)[^>]* id="([^"]+)"/g)) {
    document.createElement(tag).setAttribute('id', id);
  }
  const ready = Promise.withResolvers();
  let show, updateTheme, change;
  const media = {
    matches: false,
    addEventListener(type, listener) {
      assert.equal(type, 'change');
      assert.equal(change, undefined);
      change = listener;
    },
  };
  const window = {
    addEventListener() {},
    getSelection: () => ({ removeAllRanges() {} }),
    matchMedia: () => media,
    host: {
      ready: () => ready.promise,
      onShow: (fn) => { show = fn; },
      onTheme: (fn) => { updateTheme = fn; },
      settings: { onUpdates() {} },
    },
  };
  const context = vm.createContext({ document, window });
  for (const [, file] of html.matchAll(/<script src="([^"]+)"/g)) {
    const filename = path.resolve(directory, file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }

  const root = document.documentElement;
  const message = document.getElementById('message');
  assert.equal(root.dataset.scheme, 'light');
  media.matches = true;
  change();
  assert.equal(root.dataset.scheme, 'dark');

  const first = { id: 1, message: 'First', buttons: ['OK'], defaultId: 0 };
  const light = { scheme: 'light', vars: { '--bg': '#fff' }, contrast: true };
  ready.resolve({ dialog: first, theme: light });
  await ready.promise;
  assert.equal(message.textContent, 'First');
  assert.equal(root.dataset.scheme, 'light');
  assert.deepEqual(root.style.values, { '--bg': '#fff' });
  assert.equal(root.getAttribute('data-contrast'), '');

  root.style.setProperty('--local', 'keep');
  updateTheme(structuredClone(light));
  assert.equal(root.style.values['--local'], 'keep');

  updateTheme({ ...light, contrast: false });
  assert.equal(root.getAttribute('data-contrast'), null);
  assert.deepEqual(root.style.values, { '--bg': '#fff' });

  show({ ...first, id: 2, message: 'Next' }, { scheme: 'dark', vars: { '--fg': '#eee' } });
  assert.equal(message.textContent, 'Next');
  assert.deepEqual(root.style.values, { '--fg': '#eee' });
  assert.equal(root.dataset.scheme, 'dark');
  media.matches = false;
  change();
  assert.equal(root.dataset.scheme, 'dark');

  updateTheme(null);
  assert.equal(root.dataset.scheme, 'light');
  assert.deepEqual(root.style.values, {});
});
