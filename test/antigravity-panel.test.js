const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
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

async function workbenchWith(t, methods, globals = {}) {
  const { file, script } = setup(t);
  fs.writeFileSync(file, SOURCE.replace('(class {', '(class {' + methods));
  const { redirectURL } = await script();
  const text = fs.readFileSync(path.join(path.dirname(file), path.basename(new URL(redirectURL).pathname)), 'utf8');
  const Workbench = vm.runInNewContext(text, globals);
  return new Workbench();
}

test('only Google’s own activity bar container starts beside the other agents', async t => {
  const register = 'registerCustomViewContainer(a,b,c,d,e,f){let g=this.viewContainersRegistry.get(a);return g||this.viewContainersRegistry.registerViewContainer({id:a,extensionId:e},f)}';
  const workbench = await workbenchWith(t, register);
  workbench.viewContainersRegistry = { get() {}, registerViewContainer: (_container, location) => location };
  const sidebar = 'workbench.view.extension.antigravity-sidebar';
  const place = (id, extension, location) => workbench.registerCustomViewContainer(id, '', null, 1, { value: extension }, location);
  assert.equal(place(sidebar, ID, 0), 2);
  assert.equal(place(sidebar, ID.toLowerCase(), 0), 2);
  assert.equal(place(sidebar, ID, 1), 1);
  assert.equal(place(sidebar, ID + '-other', 0), 0);
  assert.equal(place(sidebar + '-other', ID, 0), 0);
});

test('the secondary bar orders new and previously saved agent tabs, then remembers a drag', async t => {
  const methods = `
    registerCustomViewContainer(a,b,c,d,e,f){let g=this.viewContainersRegistry.get(a);return g||{id:a,order:d}}
    getPinnedViewContainers(){return JSON.parse(this.pinnedViewContainersValue)}
  `;
  const bar = await workbenchWith(t, methods);
  bar.viewContainersRegistry = { get() {} };
  const register = (name, value, order, location = 2) =>
    structuredClone(bar.registerCustomViewContainer('workbench.view.extension.' + name, '', null, order, { value }, location));
  const google = register('antigravity-sidebar', ID, 7, 0);
  const codex = register('codexSecondaryViewContainer', 'openai.chatgpt', 101);
  const claude = register('claude-sidebar-secondary', 'anthropic.claude-code', 102);
  assert.ok(claude.order < codex.order && codex.order < google.order);
  assert.equal(register('antigravity-sidebar', 'another.extension', 7).order, 7);
  assert.equal(register('claude-sidebar-secondary', 'anthropic.claude-code', 7, 0).order, 7);
  assert.equal(register('other', 'openai.chatgpt', 101).order, 101);

  const other = { id: 'other', order: 5, pinned: true };
  const saved = [{ ...google, order: 7, pinned: false }, other, { ...claude, order: 101, visible: false }];
  const read = (items, location = 2) => {
    bar.location = location;
    bar.pinnedViewContainersValue = JSON.stringify(items);
    return structuredClone(bar.getPinnedViewContainers());
  };
  assert.deepEqual(read(saved, 0), saved);
  assert.deepEqual(read(saved), [{ ...claude, visible: false }, other, { ...google, pinned: false }]);
  const dragged = [google, other, codex, claude];
  assert.deepEqual(read(dragged), dragged);
});

test('the normal workbench survives missing, unrecognized and ambiguous builds', async t => {
  for (const source of ['', 'other', SOURCE + SOURCE, SOURCE.replace('_webviewContentOrigin', 'unknown')]) {
    const { file, script, hub } = setup(t);
    if (source) fs.writeFileSync(file, source);
    else fs.unlinkSync(file);
    assert.deepEqual(await script(), {});
    assert.deepEqual(await hub(), {});
    fs.writeFileSync(file, SOURCE);
    assert.ok((await script()).redirectURL, 'a restored build should work on the same manager');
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

test('Google Settings connects to the local hub without becoming a chat', async t => {
  const { hubOrigin } = require('../src/tabs/antigravity-hub');
  const { request, script, hub, mainFrame } = setup(t);
  const url = ORIGIN + '/proxy/5200/settings-standalone?extensionView=true&extensionVariant=vs-code&hostVersion=1&targetScreen=Account';
  const wrapper = { url: PRE + '/fake.html', parent: { url: PRE + '/index.html?extensionId=' + ID, parent: mainFrame } };
  await script();
  assert.deepEqual(await request('subFrame', url, { url: '', parent: wrapper }), {
    redirectURL: url.replace('127.0.0.1:5100/proxy/', 'localhost:'),
  });
  assert.equal(hubOrigin(wrapper), undefined);
  assert.deepEqual(await hub({ url, host: PRE + '/index.html?extensionId=openai.chatgpt' }), {});
  for (const route of ['settings', 'settings-standalone/', 'settings-standalone/more']) {
    assert.deepEqual(await hub({ url: url.replace('settings-standalone', route) }), {});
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
    assert.deepEqual(await hub({ url: PROXY.replace('/?', '/settings-standalone?') }), { cancel: true });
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

test('Antigravity Settings uses a modal editor only while Chat fills the workbench', async t => {
  const open = 'open(e,t){return n.openEditor({resource:L.from(e,!0),options:{pinned:!0,...l,override:t}},hO(r,a,c))}';
  let chat = true;
  const workbench = await workbenchWith(t, open, {
    document: { querySelector: () => chat },
    n: { openEditor: (_input, group) => group },
    L: { from: uri => uri }, l: {}, hO: (_groups, _config, column) => column, r: {}, a: {}, c: 1,
  });
  const settings = { scheme: 'jetski-settings', authority: 'global' };
  const editor = 'jetski.settingsEditor';
  assert.equal(workbench.open(settings, editor), -4);
  assert.equal(workbench.open(settings, 'other.editor'), 1);
  assert.equal(workbench.open({ ...settings, scheme: 'file' }, editor), 1);
  assert.equal(workbench.open({ ...settings, authority: 'other' }, editor), 1);
  chat = false;
  assert.equal(workbench.open(settings, editor), 1);
});

const panels = `
  openWebview(e,t,i,n,r){let a=this._webviewService.createWebviewOverlay(e);return r.group}
  revealWebview(e,t,i){let n=this.findTopLevelEditorForWebview(e);return t}
`;

test('Codex Settings opens and reopens over Chat without changing other editors', async t => {
  let chat = true;
  const workbench = await workbenchWith(t, panels, { document: { querySelector: () => chat } });
  workbench._webviewService = { createWebviewOverlay() {} };
  workbench.findTopLevelEditorForWebview = () => {};
  const check = (expected, title = 'Codex Settings', value = 'openai.chatgpt', type = 'chatgpt.panelView') => {
    const extension = { id: { value } };
    assert.equal(workbench.openWebview({ extension, providedViewType: type, title }, '', title, null, { group: 1 }), expected);
    assert.equal(workbench.revealWebview({ extension, providerId: type, getName: () => title }, 1, false), expected);
  };
  check(-4);
  check(1, 'Codex Diff');
  check(1, 'Codex Settings', 'another.extension');
  check(1, 'Codex Settings', 'openai.chatgpt', 'chatgpt.conversationEditor');
  chat = false;
  check(1);
});

test('a Codex-only install gets the settings editor without enabling the Google hub', async t => {
  const { file, index, install, script, hub } = setup(t);
  fs.writeFileSync(file, SOURCE.replace('(class {', '(class {' + panels));
  fs.writeFileSync(index, JSON.stringify([{ identifier: { id: 'openai.chatgpt' }, relativeLocation: 'ext' }]));
  const { redirectURL } = await script();
  assert.ok(redirectURL);
  assert.deepEqual(await hub(), {});
  install();
  assert.notEqual((await script()).redirectURL, redirectURL);
  assert.ok((await hub()).redirectURL);
});

test('the Linux Google hub uses only this page and its live authenticated editor tunnel', async t => {
  const editor = http.createServer((req, res) => {
    assert.equal(req.headers.cookie, 'tab=editor');
    assert.equal(req.headers['x-worktabs-hub'], undefined);
    res.writeHead(200, { 'Set-Cookie': 'other=blocked' });
    res.end(req.url);
  });
  editor.on('upgrade', (req, socket) => {
    assert.equal(req.url, '/proxy/' + hubPort + '/ws');
    assert.equal(req.headers.cookie, 'tab=editor');
    assert.equal(req.headers['x-worktabs-hub'], undefined);
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nok');
  });
  editor.listen(0, '127.0.0.1');
  await once(editor, 'listening');
  t.after(() => editor.close());
  const port = editor.address().port;
  const hubPort = port === 5200 ? 5201 : 5200;
  const origin = 'http://127.0.0.1:' + port;
  const mainFrame = { url: origin + '/?folder=/test' };
  const contents = Object.assign(new EventEmitter(), { mainFrame });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const disk = new Map([
    ['/home/user/extensions/extensions.json', JSON.stringify([{ identifier: { id: ID }, relativeLocation: 'ext' }])],
    ['/opt/server/lib/vscode' + SCRIPT, SOURCE],
  ]);
  const server = {
    codeServerDir: '/opt/server', extensionsDir: '/home/user/extensions', ports: () => [port], signal: controller.signal,
    files: { join: path.posix.join, read: file => disk.get(file), write: (file, text) => disk.set(file, text),
      mtime: file => disk.has(file) ? 1 : null },
  };
  let send, headers;
  const sites = createWebviewSites();
  sites.connect(port, { name: 'tab', value: 'editor' });
  sites.attach({ webRequest: {
    onBeforeRequest: (_, handler) => { send = handler; },
    onBeforeSendHeaders: (_, handler) => { headers = handler; },
    onHeadersReceived() {},
  } }, (page, requested) => page === contents && port === requested ? server : null);
  const here = url => url.replace(ORIGIN, origin);
  const wrapper = { url: here(PRE) + '/fake.html',
    parent: { url: here(PRE) + '/index.html?extensionId=' + ID, parent: mainFrame } };
  const frame = { url: '', parent: wrapper };
  const call = (listener, resourceType, url, target, webContents = contents) => new Promise(resolve => {
    listener({ resourceType, url, frame: target, webContents }, resolve);
  });
  const script = await call(send, 'script', here(STATIC + SCRIPT), mainFrame);
  const file = path.posix.basename(new URL(script.redirectURL).pathname);
  assert.match(disk.get(path.posix.join('/opt/server/lib/vscode', path.posix.dirname(SCRIPT), file)), /google.google-antigravity/);
  assert.deepEqual(await call(send, 'subFrame', here(PROXY), frame, { mainFrame }), {});
  const hubUrl = here(PROXY).replace('/proxy/5200/', '/proxy/' + hubPort + '/');
  const { redirectURL } = await call(send, 'subFrame', hubUrl, frame);
  const target = new URL(redirectURL);
  assert.equal(target.hostname, 'localhost');
  assert.equal(target.search, new URL(PROXY).search);
  const settings = await call(send, 'subFrame', hubUrl.replace('/?', '/settings-standalone?'), {
    url: '', parent: { ...wrapper },
  });
  assert.equal(new URL(settings.redirectURL).origin, target.origin);
  assert.equal(new URL(settings.redirectURL).pathname, '/settings-standalone');
  const { requestHeaders } = await call(headers, 'subFrame', redirectURL, frame);
  assert.ok(requestHeaders);
  frame.url = redirectURL;
  const asset = target.origin + '/scripts/chat.js';
  assert.deepEqual(await call(headers, 'script', asset, { ...frame, parent: { ...wrapper } }), { cancel: true });
  assert.deepEqual(await call(headers, 'script', asset, frame, { mainFrame }), { cancel: true });
  const request = (path, headers) => new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: target.port, path, headers: { host: target.host, ...headers } });
    req.on('response', async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ text, status: res.statusCode, cookie: res.headers['set-cookie'] });
    });
    req.on('upgrade', (_, socket, head) => {
      if (head.length) resolve(head.toString());
      else socket.on('data', chunk => resolve(chunk.toString()));
      socket.on('end', () => socket.destroy());
    });
    req.on('error', reject);
  });
  assert.equal((await request('/', {})).status, 403);
  assert.deepEqual(await request('/scripts/chat.js', { ...requestHeaders, cookie: 'other=private' }),
    { text: '/proxy/' + hubPort + '/scripts/chat.js', status: 200, cookie: undefined });
  const ws = await call(headers, 'webSocket', 'ws://' + target.host + '/ws', frame);
  assert.equal(await request('/ws', { ...ws.requestHeaders, connection: 'Upgrade', upgrade: 'websocket' }), 'ok');
  controller.abort();
  await assert.rejects(request('/', requestHeaders));
  assert.deepEqual(await call(headers, 'script', asset, frame), {});
});
