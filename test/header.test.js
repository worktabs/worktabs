const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('the header follows page changes and leaves report data alone while it is open', () => {
  const elements = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, prepend() {}, addEventListener() {}, querySelectorAll: () => [],
      setAttribute(name, value) { this[name] = value; }, closest() { return this; },
    });
    return elements.get(id);
  }
  let header, keydown;
  const events = [];
  const host = {
    platform: 'win32', onWidth() {}, onCounts() {}, onTheme() {},
    onHeader(fn) { header = fn; }, close() { events.push('close'); },
  };
  const context = vm.createContext({
    window: { host, githubBrowser: { onState() {} } },
    document: { body: get('body'), getElementById: get, addEventListener(name, fn) { if (name === 'keydown') keydown = fn; } },
    createPageTheme: () => () => {}, createIcons: () => ({ logo() {} }),
    t: (text) => text, showAgents: ({ report }) => events.push(report ? 'report' : 'other'),
  });
  const file = path.join(__dirname, '../src/harness-view/header.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  context.attachHeader(() => events.push('release'));
  header({ mode: 'harness', visible: true });
  assert.equal(get('agents')['aria-pressed'], 'true');
  header({ mode: 'github', canBrowse: true });
  assert.equal(get('github-bar').hidden, false);
  assert.equal(get('github')['aria-pressed'], 'true');
  header({ mode: 'code', visible: true });
  assert.equal(get('github-bar').hidden, true);
  assert.equal(get('code')['aria-pressed'], 'true');
  keydown({ key: 'Escape', defaultPrevented: true });
  keydown({ key: 'Escape' });
  assert.deepEqual(events, ['report', 'release', 'other', 'release', 'other', 'close']);
});
