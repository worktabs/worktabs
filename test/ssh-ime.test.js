const assert = require('node:assert/strict');
const test = require('node:test');
const { hostedPage } = require('../src/tabs/hosted-page');
const { HostedEditor, inputCommand } = require('../src/wsl/ssh-hosted');

async function viewer(search = '?enhanced', caret) {
  const handlers = {}, messages = [];
  const input = { style: {}, focus() {}, addEventListener: (name, handle) => { handlers[name] = handle; } };
  const elements = { textarea: input, img: { decode: async () => {} }, output: {} };
  hostedPage({
    location: { search }, addEventListener: input.addEventListener, document: { querySelector: name => elements[name] },
    crypto: { randomUUID: () => 'view' }, innerWidth: 800, innerHeight: 500, setTimeout() {},
    hosted: { request: async msg => {
      if (msg.type === 'frame') return 'image';
      messages.push(msg);
      if (msg.type === 'composition') return caret;
    } },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { handlers, messages, input };
}

test('a hosted IME replaces preedit text, commits once and cancels without submitting Enter', async () => {
  const { handlers, messages } = await viewer();
  handlers.compositionupdate({ data: 'にほ' });
  handlers.compositionupdate({ data: '日本' });
  handlers.keydown({ isComposing: true, code: 'Enter' });
  handlers.compositionend({ data: '日本' });
  handlers.input({ isComposing: false });
  handlers.compositionupdate({ data: 'あ' });
  handlers.compositionend({ data: '' });
  assert.deepEqual(messages.map(m => [m.type, m.text]), [
    ['composition', 'にほ'], ['composition', '日本'], ['text', '日本'], ['composition', 'あ'], ['composition', ''],
  ]);
});

test('an older supervisor receives only committed text', async () => {
  const { handlers, messages } = await viewer('?view=2');
  handlers.compositionupdate({ data: 'かな' });
  handlers.compositionend({ data: '仮名' });
  assert.deepEqual(messages, [{ type: 'text', text: '仮名' }]);
});

test('the local IME follows the click when the remote caret is unavailable', async () => {
  const { handlers, input } = await viewer();
  handlers.mousedown({ clientX: 555, clientY: 335, button: 0, buttons: 1, detail: 1, preventDefault() {} });
  assert.equal(input.style.left, '555px');
  assert.equal(input.style.top, '335px');
});

test('a late caret reply cannot move the next IME window', async () => {
  const { handlers, input } = await viewer('?enhanced', { x: 123, y: 234 });
  handlers.compositionupdate({ data: 'そ' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.style.left, '123px');
  assert.equal(input.style.top, '234px');
  handlers.compositionend({ data: 'そ' });
  handlers.compositionupdate({ data: 'に' });
  handlers.compositionend({ data: 'に' });
  handlers.mousedown({ clientX: 400, clientY: 350, button: 0, buttons: 1, detail: 1, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.style.left, '400px');
});

test('composition cannot set replacement ranges or select arbitrary browser commands', () => {
  const message = { type: 'composition', text: '日本語', replacementStart: 17, method: 'Page.navigate' };
  assert.deepEqual(inputCommand(message), {
    method: 'Input.imeSetComposition', params: { text: '日本語', selectionStart: 3, selectionEnd: 3 },
  });
  assert.throws(() => inputCommand({ ...message, text: 'x'.repeat(16385) }));
});

test('a replacement viewer cancels an interrupted preedit', async () => {
  const editor = new HostedEditor({});
  editor.sessionId = 'private';
  const calls = [];
  editor.call = async (method, params) => {
    if (method === 'Input.imeSetComposition') calls.push(params.text);
    return { data: 'image' };
  };
  const first = { type: 'frame', width: 800, height: 500, view: 'first' };
  await editor.request(first);
  await editor.request({ type: 'composition', text: 'にほ' });
  await editor.request(first);
  assert.deepEqual(calls, ['にほ']);
  await editor.request({ ...first, view: 'second' });
  assert.deepEqual(calls, ['にほ', '']);
});
