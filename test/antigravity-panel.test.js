const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { tempDir } = require('./support');
const { createWebviewSites } = require('../src/tabs/webview-sites');
const { requestHooks } = require('../src/network/request-hooks');

const ORIGIN = 'http://127.0.0.1:5100';
const STATIC = ORIGIN + '/stable-abc/static';
const PRE = STATIC + '/out/vs/workbench/contrib/webview/browser/pre';
const SCRIPT = '/out/vs/code/browser/workbench/workbench.js';
const ID = 'Google.google-antigravity';
const PROXY = ORIGIN + '/proxy/5200/?extensionView=panel&extensionVariant=vscode&hostVersion=1&foo=a%2Fb';

const SOURCE = `(class {
  webviewContentEndpoint(x){let y=this._environmentService.webviewExternalEndpoint;if(!y)throw new Error("missing");return y.replace("{{uuid}}",x)}
  _webviewContentOrigin(x){let z=URL.parse(this.webviewContentEndpoint(x));return z.origin}
  src(x){return \`\${this.webviewContentEndpoint(x)}/index.html?id=1\`}
})`;

function setup(t) {
  const dir = tempDir(t);
  const file = path.join(dir, 'lib/vscode', SCRIPT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SOURCE);
  const index = path.join(dir, 'extensions.json');
  const install = () => fs.writeFileSync(index, JSON.stringify([{ identifier: { id: ID }, relativeLocation: 'ext' }]));
  install();
  const manager = { codeServerDir: dir, extensionsDir: dir, ports: () => [5100] };
  let send;
  const session = { webRequest: {
    onBeforeRequest: (_, handler) => { send = handler; },
    onBeforeSendHeaders() {},
    onHeadersReceived() {},
  } };
  const sites = createWebviewSites();
  sites.connect(5100, { name: 'cookie', value: 'value' });
  sites.attach(session, () => manager);
  const mainFrame = { url: ORIGIN + '/?folder=/test' };
  const webContents = { mainFrame };
  const request = (resourceType, url, frame, contents = webContents) => new Promise(resolve => {
    send({ resourceType, url, frame, webContents: contents }, resolve);
  });
  const script = (url = STATIC + SCRIPT, frame = mainFrame) => request('script', url, frame);
  const hub = ({ url = PROXY, content = PRE + '/fake.html', host = PRE + '/index.html?extensionId=' + ID, page = mainFrame } = {}) =>
    request('subFrame', url, { url: '', parent: { url: content, parent: { url: host, parent: page } } });
  return { file, index, install, manager, session, mainFrame, webContents, request, script, hub };
}

test('only the Google panel uses the workbench for its URL and ready origin', async t => {
  const { file, script } = setup(t);
  const { redirectURL } = await script();
  assert.ok(redirectURL, 'expected a local workbench module');
  const replacement = new URL(redirectURL);
  assert.equal(new URL('.', replacement).href, new URL('.', STATIC + SCRIPT).href);
  assert.equal(fs.readFileSync(file, 'utf8'), SOURCE);
  const text = fs.readFileSync(path.join(path.dirname(file), path.basename(replacement.pathname)), 'utf8');
  const Webview = vm.runInNewContext(text, { location: new URL(ORIGIN), URL });
  const panel = new Webview();
  const template = PRE.replace('127.0.0.1', '{{uuid}}.localhost');
  panel._environmentService = { webviewExternalEndpoint: template };
  for (const value of [ID, ID.toLowerCase(), ID + '-other', 'openai.chatgpt', 'anthropic.claude-code', null]) {
    panel.extension = value ? { id: { value } } : undefined;
    const endpoint = value?.toLowerCase() === ID.toLowerCase() ? PRE : template.replace('{{uuid}}', 'hash');
    assert.equal(panel.src('hash'), endpoint + '/index.html?id=1');
    assert.equal(panel._webviewContentOrigin('hash'), new URL(endpoint).origin);
  }
  assert.deepEqual(await script(), { redirectURL });
  assert.deepEqual(await script(redirectURL), {});
});

test('only Google’s own activity bar container starts beside the other agents', async t => {
  const { file, script } = setup(t);
  const register = 'registerCustomViewContainer(a,b,c,d,e,f){let g=this.viewContainersRegistry.get(a);return g||this.viewContainersRegistry.registerViewContainer({id:a,extensionId:e},f)}';
  fs.writeFileSync(file, SOURCE.replace('(class {', '(class {' + register));
  const { redirectURL } = await script();
  const text = fs.readFileSync(path.join(path.dirname(file), path.basename(new URL(redirectURL).pathname)), 'utf8');
  const Workbench = vm.runInNewContext(text);
  const workbench = new Workbench();
  workbench.viewContainersRegistry = { get() {}, registerViewContainer: (_container, location) => location };
  const sidebar = 'workbench.view.extension.antigravity-sidebar';
  const place = (id, extension, location) => workbench.registerCustomViewContainer(id, '', null, 1, { value: extension }, location);
  assert.equal(place(sidebar, ID, 0), 2);
  assert.equal(place(sidebar, ID.toLowerCase(), 0), 2);
  assert.equal(place(sidebar, ID, 1), 1);
  assert.equal(place(sidebar, ID + '-other', 0), 0);
  assert.equal(place(sidebar + '-other', ID, 0), 0);
});

test('the normal workbench survives missing, unrecognized and ambiguous builds', async t => {
  for (const source of ['', 'other', SOURCE + SOURCE, SOURCE.replace('_webviewContentOrigin', 'unknown')]) {
    const { file, script, hub } = setup(t);
    if (source) fs.writeFileSync(file, source);
    else fs.unlinkSync(file);
    assert.deepEqual(await script(), {});
    assert.deepEqual(await hub(), {});
  }
});

test('tabs share preparation, and a lost companion never sends a later tab to a missing script', async t => {
  const { file, script, hub, mainFrame, request } = setup(t);
  const secondTab = { mainFrame: { ...mainFrame } };
  const [{ redirectURL }, second] = await Promise.all([
    script(), request('script', STATIC + SCRIPT, secondTab.mainFrame, secondTab),
  ]);
  assert.ok(redirectURL);
  assert.deepEqual(second, { redirectURL });
  assert.equal(fs.readdirSync(path.dirname(file)).length, 2);
  fs.unlinkSync(path.join(path.dirname(file), path.basename(new URL(redirectURL).pathname)));
  assert.deepEqual(await script(), {});
  assert.deepEqual(await hub(), {});
  assert.deepEqual(await script(), { redirectURL });
});

test('only an active local workbench with the installed extension gets the module', async t => {
  const { index, install, manager, mainFrame, script, file } = setup(t);
  for (const url of [STATIC + SCRIPT + '.map', ORIGIN + '/proxy/5200' + SCRIPT, (STATIC + SCRIPT).replace('127.', 'me@127.'),
    (STATIC + SCRIPT).replace('5100', '5101'), (STATIC + SCRIPT).replace('http:', 'https:')]) {
    assert.deepEqual(await script(url), {});
  }
  assert.deepEqual(await script(STATIC + SCRIPT, { url: mainFrame.url, parent: mainFrame }), {});
  fs.unlinkSync(index);
  assert.deepEqual(await script(), {});
  fs.writeFileSync(index, 'not json');
  assert.deepEqual(await script(), {});
  install();
  manager.ports = () => [];
  assert.deepEqual(await script(), {});
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['workbench.js']);
  manager.ports = () => [5100];
  assert.ok((await script()).redirectURL);
});

test('only the connected Google webview can unproxy its own local hub navigation', async t => {
  const { script, hub, manager, mainFrame } = setup(t);
  assert.deepEqual(await hub(), {});
  await script();
  assert.deepEqual(await hub(), { redirectURL: PROXY.replace('127.0.0.1:5100/proxy/', 'localhost:') });
  for (const url of [PROXY.replace('127.', 'me@127.'), PROXY.replace('5100', '5101'), PROXY.replace('/?', '/other?'),
    PROXY.replace('5200', '65536'), PROXY.replace('5200', '0'), PROXY.replace('5200', '5100'), PROXY.split('?')[0]]) {
    assert.deepEqual(await hub({ url }), {});
  }
  for (const host of [PRE + '/index.html?extensionId=' + ID + '-other', PRE + '/index.html',
    PRE.replace('5100', '5101') + '/index.html?extensionId=' + ID]) assert.deepEqual(await hub({ host }), {});
  for (const content of [PRE + '/other.html', PRE.replace('5100', '5101') + '/fake.html', PRE.replace('127.', 'x@127.') + '/fake.html']) {
    assert.deepEqual(await hub({ content }), {});
  }
  assert.deepEqual(await hub({ page: { url: mainFrame.url } }), {});
  manager.ports = () => [];
  assert.deepEqual(await hub(), {});
});

test('a restored conversation keeps its route and query when the Google panel reopens', async t => {
  const { script, hub } = setup(t);
  await script();
  const url = PROXY.replace('/?', '/c/abc-123_4?');
  assert.deepEqual(await hub({ url }), { redirectURL: url.replace('127.0.0.1:5100/proxy/', 'localhost:') });
  assert.deepEqual(await hub({ url, host: PRE + '/index.html?extensionId=openai.chatgpt' }), {});
  for (const route of ['c/', 'c/id/', 'c/id/more', 'c/a%2Fb', 'c/' + 'a'.repeat(201)]) {
    assert.deepEqual(await hub({ url: PROXY.replace('/?', '/' + route + '?') }), {});
  }
});

test('a replacement page cannot reuse the previous page’s Google redirect', async t => {
  const { mainFrame, webContents, script, hub } = setup(t);
  await script();
  webContents.mainFrame = { ...mainFrame };
  assert.deepEqual(await hub({ page: webContents.mainFrame }), {});
});

test('an outbound denial always wins over a local redirect', async t => {
  const { session, script, hub } = setup(t);
  await script();
  const hooks = requestHooks(session);
  for (const order of [-10, 10]) {
    const remove = hooks.add('beforeRequest', { urls: ['http://*/*'] }, async () => ({ cancel: true }), { order });
    assert.deepEqual(await hub(), { cancel: true });
    assert.deepEqual(await hub({ url: PROXY.replace('/?', '/c/abc-123_4?') }), { cancel: true });
    remove();
  }
});

test('only the redirected Google child matches its wrapper and hub origin', async t => {
  const { hubOrigin, isAntigravityHub } = require('../src/tabs/antigravity-hub');
  const { request, script, mainFrame } = setup(t);
  const wrapper = { url: PRE + '/fake.html', parent: { url: PRE + '/index.html?extensionId=' + ID, parent: mainFrame } };
  const frame = { url: '', parent: wrapper };
  await script();
  assert.equal(hubOrigin(wrapper), undefined);
  frame.url = (await request('subFrame', PROXY, frame)).redirectURL;
  assert.equal(hubOrigin(wrapper), 'http://localhost:5200');
  assert.equal(isAntigravityHub(frame), true);
  assert.equal(isAntigravityHub({ ...frame, parent: { ...wrapper } }), false);
  assert.equal(isAntigravityHub({ ...frame, url: 'http://localhost:5201/' }), false);
  assert.equal(isAntigravityHub({ get url() { throw Error('gone'); } }), false);
});
