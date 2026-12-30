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
  const out = { hidden: true };
  const document = { hasFocus: () => true, querySelector: name => ({ textarea: input, img, output: out })[name] };
  hostedPage({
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
  return { messages, handlers, writes };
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
  paste([png]);
  await tick();
  assert.deepEqual(messages.slice(1), [{ type: 'paste', text }, { type: 'paste', png: 'AQID' }]);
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
