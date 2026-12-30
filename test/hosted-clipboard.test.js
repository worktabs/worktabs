const assert = require('node:assert/strict');
const test = require('node:test');
const { HostedEditor } = require('../src/wsl/ssh-hosted');
const { hostedPage } = require('../src/tabs/hosted-page');

const tick = () => new Promise(resolve => setImmediate(resolve));

async function viewer() {
  const messages = [], writes = [], handlers = {};
  const addEventListener = (name, handle) => { handlers[name] = handle; };
  const input = { addEventListener, focus() {} };
  const img = { decode: async () => {} };
  const out = { hidden: true }, busy = { hidden: true };
  const document = { hasFocus: () => true, querySelector: name => ({ textarea: input, img, output: out, '#clipboard-busy': busy })[name] };
  hostedPage({
    Uint8Array: class extends Uint8Array { toBase64() { return Buffer.from(this).toString('base64'); } },
    addEventListener, document, location: { search: '?enhanced' },
    crypto: { randomUUID: () => 'view' }, innerWidth: 800, innerHeight: 500, setTimeout() {},
    navigator: { clipboard: { writeText: text => writes.push(text) } },
    hosted: { request: async msg => {
      messages.push(msg);
      if (msg.type === 'frame') return 'image';
      if (msg.type === 'copy') return 'selected';
    } },
  });
  await tick();
  return { messages, handlers, writes, busy };
}

test('only a real copy shortcut writes the returned text to the local clipboard', async () => {
  const { handlers, messages, writes } = await viewer();
  const key = { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true, preventDefault() {} };
  handlers.keydown({ ...key, isTrusted: false });
  await tick();
  assert.deepEqual(writes, []);
  handlers.keydown({ ...key, isTrusted: true });
  await tick();
  assert.equal(messages.at(-1).type, 'copy');
  assert.deepEqual(writes, ['selected']);
  handlers.keydown({ ...key, isTrusted: true });
  handlers.blur();
  await tick();
  assert.deepEqual(writes, ['selected']);
});

test('the viewer sends multiline text as paste and prefers a PNG over its alternate text', async () => {
  const { handlers, messages } = await viewer();
  const text = '行\n'.repeat(10000);
  const png = { type: 'image/png', size: 3, arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer };
  const paste = files => handlers.paste({ preventDefault() {}, clipboardData: { files, getData: () => text } });
  paste([]);
  await tick();
  paste([png]);
  await tick();
  assert.equal(messages[1].type, 'paste');
  assert.equal(messages[1].text, text);
  assert.deepEqual(messages[2], { type: 'paste', png: 'AQID' });
});

test('the hosted browser accepts bounded clipboard data only and revokes permissions on failure', async () => {
  const editor = new HostedEditor({});
  editor.sessionId = 'private';
  editor.origin = 'http://private.localhost:8888';
  const permissions = [];
  editor.call = async (method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: editor.origin + '/' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 2 };
    if (method === 'Browser.setPermission') {
      assert.equal(params.origin, editor.origin);
      permissions.push(params.setting);
    }
    if (method === 'Runtime.callFunctionOn') {
      assert.equal(params.executionContextId, 2);
      assert.doesNotMatch(params.functionDeclaration, /user payload/);
      throw new Error('write failed');
    }
  };
  await assert.rejects(editor.request({ type: 'paste', png: 'not png!' }), /Invalid/);
  await assert.rejects(editor.request({ type: 'paste', text: 'x'.repeat(1024 * 1024 + 1) }), /Invalid/);
  assert.deepEqual(permissions, []);
  await assert.rejects(editor.request({ type: 'paste', text: 'user payload', executionContextId: 3 }), /write failed/);
  assert.deepEqual(permissions, ['granted', 'prompt']);
});

test('clipboard data travels separately from code and only native paste reaches the focused webview', async () => {
  const editor = new HostedEditor({});
  editor.sessionId = 'private';
  editor.origin = 'http://private.localhost:8888';
  const edits = [];
  editor.call = async (method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: editor.origin + '/' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 2 };
    if (method === 'Runtime.callFunctionOn') {
      assert.deepEqual(params.arguments, [{ value: 'text' }, { value: 'payload' }]);
      assert.doesNotMatch(params.functionDeclaration, /payload/);
      return { result: { type: 'undefined' } };
    }
    if (method === 'Input.dispatchKeyEvent') edits.push(params);
  };
  await editor.request({ type: 'paste', text: 'payload', commands: ['Cut'] });
  assert.deepEqual(edits, [{ type: 'rawKeyDown', commands: ['Paste'] }, { type: 'keyUp' }]);
});

test('a paste before copy completes reports busy and never sends stale clipboard data', async () => {
  const { handlers, messages, busy } = await viewer();
  handlers.keydown({ code: 'KeyC', ctrlKey: true, isTrusted: true, preventDefault() {} });
  handlers.paste({ preventDefault() {}, clipboardData: { files: [], getData: () => 'stale' } });
  assert.equal(busy.hidden, false);
  await tick();
  assert.deepEqual(messages.map(msg => msg.type), ['frame', 'copy']);
});
