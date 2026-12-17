const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('the startup panel keeps controls, measured work and elapsed time independent', () => {
  let timer, focus, selected;
  const responses = [], elements = new Map();
  function element() {
    const classes = new Set();
    return {
      children: [], style: {}, classList: { add: (key) => classes.add(key), toggle(key, on) { if (on) classes.add(key); else classes.delete(key); } },
      classes, setAttribute() {}, focus() { selected = this; },
      append(...items) { for (const child of items) { child.parentElement = this; this.children.push(child); } },
      replaceChildren() { this.children = []; },
    };
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const host = { platform: 'win32', onStartupFocus(fn) { focus = fn; }, respondToReveal: (...args) => responses.push(args) };
  const context = vm.createContext({
    window: { host }, document: { getElementById: get, createElement: element },
    setInterval(fn) { timer = fn; }, clearInterval() { timer = null; },
    t: (text, args) => text.replace(/\{(\w+)\}/g, (_, key) => args[key]),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/harness-view/startup.js'), 'utf8'), context);
  const render = context.attachStartup();
  const since = Date.now(), queue = ['openai.chatgpt', 'example.test'];
  const startup = { since, step: since, history: [], stage: { phase: 'transfer', queue, index: 0, bytes: 500000 } };
  const reveal = { since, id: 'first', starting: true };
  render({ startup, reveal });
  get('startup-toggle').onclick();
  assert.equal(get('startup-details').children.length, 2);
  assert.equal(get('startup-track').classes.has('measured'), false);
  startup.stage.total = 2000000;
  render({ startup, reveal });
  assert.equal(get('startup-details').hidden, false);
  assert.equal(get('startup-fill').style.width, '25%');
  startup.stage.phase = 'install';
  render({ startup, reveal });
  assert.equal(get('startup-track').classes.has('measured'), false);
  assert.equal(get('startup-action').textContent, 'Installing Codex · 1 of 2');
  timer();
  focus();
  assert.equal(selected, get('startup-cancel'));
  render({ reveal: { since, id: 'second', stalled: true } });
  focus();
  assert.equal(selected, get('startup-retry'));
  assert.equal(selected.textContent, 'Reload and retry');
  selected.onclick();
  assert.deepEqual(responses, [['second', 'retry']]);
  render({ reveal: { since, id: 'second', opening: true } });
  assert.equal(get('startup-cancel').hidden, true);
  render({});
  assert.equal(timer, null);
  assert.equal(get('startup-panel').hidden, true);
});
