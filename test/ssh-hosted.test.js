const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { tempDir } = require('./support');
const { HostedEditor, inputCommand } = require('../src/wsl/ssh-hosted');
const { browserPath } = require('../src/wsl/ssh-browser');
const { hostedViews } = require('../src/tabs/hosted-views');
const { hostedPage } = require('../src/tabs/hosted-page');

test('the viewer only addresses its current running top-level tab', async () => {
  const sender = { id: 1, mainFrame: { url: '' } };
  const tab = { id: 'a', view: { webContents: sender, getVisible: () => true }, server: 'running' };
  const manager = { hosted: true, instances: new Map([['a', {}]]), hostedRequest: (id, message) => [id, message] };
  const hosted = hostedViews({ tabFor: id => id === 1 ? tab : null, current: () => true, managerFor: () => manager });
  sender.mainFrame.url = hosted.page(tab);
  const event = { sender, senderFrame: sender.mainFrame };
  const message = { type: 'frame', tabId: 'b' };
  assert.deepEqual(await hosted.request(event, message), ['a', message]);
  await assert.rejects(hosted.request({ sender, senderFrame: { ...sender.mainFrame } }, message));
  sender.mainFrame.url = 'http://127.0.0.1:8080/';
  await assert.rejects(hosted.request(event, message));
  sender.mainFrame.url = hosted.page(tab);
  tab.view.getVisible = () => false;
  assert.equal(await hosted.request(event, message), null);
  tab.server = 'stopped';
  await assert.rejects(hosted.request(event, message));
  tab.server = 'running';
  manager.instances.set('a', {});
  await assert.rejects(hosted.request(event, message));
});

test('only bounded viewer input becomes browser commands', () => {
  const key = { type: 'key', event: 'keyDown', key: 'v', code: 'KeyV', keyCode: 86, commands: ['paste'] };
  assert.deepEqual(inputCommand(key), { method: 'Input.dispatchKeyEvent', params: {
    type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 0, text: 'v', autoRepeat: false,
  } });
  assert.equal(inputCommand({ ...key, modifiers: 2 }).params.text, '');
  assert.equal(inputCommand({ ...key, event: 'keyUp' }).params.text, '');
  assert.equal(inputCommand({ type: 'text', text: '日本語' }).params.text, '日本語');
  assert.throws(() => inputCommand({ type: 'text', text: 'x'.repeat(16385) }));
  assert.throws(() => inputCommand({ type: 'key', event: 'Runtime.evaluate' }));
  assert.throws(() => inputCommand({ type: 'mouse', event: 'mousePressed', button: 'left', x: -1, y: 23 }));
  assert.throws(() => inputCommand({ type: 'Page.navigate' }));
});

test('frames are serialized, sized and never retried automatically', async () => {
  const browser = new HostedEditor({ bindPort: assert.fail, killTree: assert.fail });
  browser.sessionId = 'private';
  let captures = 0;
  browser.call = async (method, params) => {
    if (method === 'Emulation.setDeviceMetricsOverride') {
      assert.deepEqual(params, { width: 960, height: 600, deviceScaleFactor: 1, mobile: false });
    } else {
      assert.equal(method, 'Page.captureScreenshot');
      captures++;
      return { data: 'image' };
    }
  };
  const request = { type: 'frame', width: 960, height: 600, view: 'first' };
  const frame = browser.request(request);
  assert.equal(await browser.request(request), null);
  assert.equal(await frame, 'image');
  assert.equal(await browser.request(request), '');
  assert.equal(await browser.request({ ...request, view: 'new' }), 'image');
  await assert.rejects(browser.request({ ...request, width: 30000 }), /Invalid/);
  await browser.stop();
  await assert.rejects(browser.request(request), /Restart/);
  assert.equal(captures, 3);
});

async function viewer() {
  const handlers = {};
  const messages = [];
  const input = { addEventListener: (name, handle) => { handlers[name] = handle; } };
  const screen = { decode: async () => {} };
  const out = { hidden: true };
  hostedPage({
    addEventListener: input.addEventListener, document: { querySelector: name => ({ textarea: input, img: screen, output: out })[name] },
    crypto: { randomUUID: () => 'view' }, innerWidth: 800, innerHeight: 500, setTimeout() {}, hosted: { request: async msg => { messages.push(msg); return 'image'; } },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { handlers, messages, out };
}

test('AltGr inserts the resolved character once and leaves ordinary Ctrl+Alt shortcuts alone', async () => {
  const { handlers, messages } = await viewer();
  let prevented = 0;
  const chord = { ctrlKey: true, altKey: true, preventDefault() { prevented++; } };
  const q = { ...chord, key: '@', code: 'KeyQ', keyCode: 81, getModifierState: name => name === 'AltGraph' };
  handlers.keydown(q);
  handlers.keyup(q);
  const alt = { ...chord, key: 'Alt', code: 'AltRight', keyCode: 18 };
  const v = { ...chord, key: '{', code: 'KeyV', keyCode: 86 };
  handlers.keydown(alt);
  handlers.keydown(v);
  handlers.keyup(v);
  handlers.keyup(alt);
  handlers.keydown({ ...v, key: 'v' });
  handlers.keyup({ ...v, key: 'v' });
  handlers.keydown({ ...v, key: 'v', altKey: false, preventDefault: assert.fail });
  assert.equal(prevented, 4);
  assert.deepEqual(messages.map(m => m.event || m.text || m.type), ['frame', '@', 'keyDown', '{', 'keyUp', 'keyDown', 'keyUp']);
  assert.equal(messages.at(-2).modifiers, 3);
  assert.equal(messages.at(-2).code, 'KeyV');
});

test('the hosted page commits IME and paste once and releases modifiers on blur', async () => {
  const { handlers, messages, out } = await viewer();
  handlers.keydown({ isComposing: true });
  handlers.compositionend({ data: '続ける' });
  handlers.input({ isComposing: false });
  handlers.paste({ preventDefault() {}, clipboardData: { getData: () => 'paste' } });
  handlers.keydown({ preventDefault() {}, key: 'Control', code: 'ControlLeft', keyCode: 17, ctrlKey: true });
  handlers.blur();
  assert.equal(out.hidden, true);
  assert.deepEqual(messages.map(m => m.event || m.text || m.type), ['frame', '続ける', 'paste', 'keyDown', 'keyUp']);
  assert.equal(messages.at(-1).modifiers, 0);
});

test('a private browser belongs to one editor and terminates with its profile', { skip: process.platform !== 'linux' }, async t => {
  const dir = tempDir(t);
  assert.equal(browserPath(dir, dir), null);
  const previous = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = previous; });
  const log = path.join(dir, 'commands');
  fs.writeFileSync(path.join(dir, 'chromium'), `#!${process.execPath}
const fs = require('node:fs');
const log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify(process.argv) + '\\n');
let buffer = '';
const stream = new (require('node:net').Socket)({ fd: 3 });
stream.on('data', chunk => {
  const messages = (buffer + chunk).split('\\0');
  buffer = messages.pop();
  for (const data of messages) {
    const command = JSON.parse(data);
    fs.appendFileSync(log, data + '\\n');
    const result = { targetId: 'target', sessionId: 'session', success: true, data: 'jpeg' };
    fs.writeSync(4, JSON.stringify({ id: command.id, result }) + '\\0');
  }
});
`, { mode: 0o700 });
  let closed = 0;
  const browser = new HostedEditor({
    bindPort: () => ({ bound: Promise.resolve(), server: { address: () => ({ port: 8150 }), close: () => closed++ } }),
    killTree: async pid => process.kill(pid),
  });
  t.after(() => browser.stop());
  const editor = { socket: path.join(dir, 'private.sock'), sessionKey: 'cookie-value', tabId: 'tab', folder: '/demo' };
  await Promise.all([browser.start(editor), browser.start(editor)]);
  assert.equal(await browser.request({ type: 'frame', width: 800, height: 500 }), 'jpeg');
  const [args, ...commands] = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.doesNotMatch(args.join(' '), /--no-sandbox|--remote-debugging-port|cookie-value/);
  assert.equal(commands.filter(c => c.method === 'Target.createTarget').length, 1);
  const login = commands.find(c => c.method === 'Network.setCookie');
  assert.equal(login.params.value, 'cookie-value');
  assert.equal(login.params.httpOnly, true);
  assert.equal(commands.find(c => c.method === 'Page.navigate').params.url, login.params.url + '?folder=%2Fdemo');
  await browser.stop();
  assert.equal(closed, 1);
  assert.equal(fs.existsSync(browser.profile), false);
});
