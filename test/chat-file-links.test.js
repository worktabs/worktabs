const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { CHAT_FILE_LINKS, followPageLinks } = require('../src/conversations/chat-file-links');
const { tempDir } = require('./support');

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// A chat's page with the script in it, followed by the app. `agent` lists the links whose click
// reached the agent, which opens them in the editor; `opened` the files the app opened.
function chat({ tabFolder, folder, stat, openFile = async () => true }) {
  const listeners = {};
  const agent = [];
  const opened = [];
  let selected = false;
  const window = {
    document: { hasFocus: () => true }, getSelection: () => ({ isCollapsed: !selected }),
    addEventListener: (name, listener) => { listeners[name] = listener; },
  };
  const context = vm.createContext({ window });
  let gone;
  const closed = new Promise((_resolve, reject) => { gone = () => reject(new Error('frame gone')); });
  closed.catch(() => {});
  const frame = { executeJavaScript: (js) => Promise.race([closed, Promise.resolve(vm.runInContext(js, context))]) };
  const fire = (name, link, { isTrusted = true, ...event } = {}) => {
    let kept = false;
    listeners[name]({ isTrusted, button: 0, detail: 1, target: { closest: () => link }, preventDefault() {}, stopImmediatePropagation() { kept = true; }, ...event });
    if (!kept) agent.push(link.name);
  };
  const link = (target, { reference = true, name = target, ...more } = {}) => {
    const attrs = { ...(reference ? { 'data-file-reference': '', 'data-markdown-copy-text': target } : { href: target }), ...more };
    const element = { name, textContent: name, hasAttribute: (key) => Object.hasOwn(attrs, key), getAttribute: (key) => attrs[key] ?? null,
      click: () => fire('click', element, { isTrusted: false }) };
    return element;
  };
  vm.runInContext(CHAT_FILE_LINKS, context);
  followPageLinks(/** @type {any} */ (frame), {
    contents: { getURL: () => 'http://127.0.0.1:5001/?folder=' + encodeURIComponent(folder) }, tabFolder, stat,
    openFile: async (file) => { opened.push(file); return openFile(file); },
  }).catch(() => {});
  return { agent, opened, link, gone, select: (on) => { selected = on; },
    click: async (element, event) => { fire('click', element, event); await settle(); },
    doubleClick: async (element) => {
      fire('click', element);
      fire('click', element, { detail: 2 });
      fire('dblclick', element, { detail: 2 });
      await settle();
    } };
}

// A folder with pages in it, as a tab of this machine opens it.
function local(t, options) {
  const tabFolder = tempDir(t);
  for (const file of ['page.html', 'My Page.HTM', 'notes.md']) fs.writeFileSync(path.join(tabFolder, file), '');
  fs.mkdirSync(path.join(tabFolder, 'folder.html'));
  const slashed = tabFolder.replaceAll('\\', '/');
  const page = chat({ tabFolder, folder: slashed.startsWith('/') ? slashed : '/' + slashed, ...options });
  t.after(page.gone);
  return { ...page, tabFolder, at: (file) => path.join(tabFolder, file) };
}

test('a click on an HTML page in a chat opens it in the browser, not in the editor', async (t) => {
  const page = local(t);
  await page.click(page.link(page.at('page.html')));
  await page.click(page.link('page.html'));
  await page.click(page.link('My Page.HTM#results'));
  await page.click(page.link('My%20Page.HTM?theme=dark#top', { reference: false }));
  assert.deepEqual(page.opened, [page.at('page.html'), page.at('page.html'), page.at('My Page.HTM'), page.at('My Page.HTM')]);
  assert.deepEqual(page.agent, []);
});

test('a file that only looks like a page in its query or fragment is never opened', async (t) => {
  const page = local(t);
  for (const file of ['run.bat', 'C#.html']) fs.writeFileSync(page.at(file), '');
  const targets = ['run.bat#x.html', 'run.bat?x.html', 'run.bat?a#x.html', 'notes.md#preview.html'];
  for (const target of targets) await page.click(page.link(target, { reference: false }));
  await page.click(page.link('run.bat#x.html'));
  assert.deepEqual(page.opened, []);
  assert.deepEqual(page.agent, [...targets, 'run.bat#x.html']);
  // Codex's links carry the path as it is, where # may be part of a name.
  await page.click(page.link('C#.html'));
  assert.deepEqual(page.opened, [page.at('C#.html')]);
});

test('the app opens only a page, whatever the chat frame says was clicked', async (t) => {
  const tabFolder = tempDir(t);
  fs.writeFileSync(path.join(tabFolder, 'run.bat'), '');
  const opened = [];
  const links = ['run.bat', 'run.bat#x.html', 'run.bat?x.html', 'run.bat:1'].map((target) => ({ target, reference: false }));
  const slashed = tabFolder.replaceAll('\\', '/');
  await followPageLinks(/** @type {any} */ ({ executeJavaScript: async (js) => (js.includes('NextPageLink') ? links.shift() : undefined) }), {
    contents: { getURL: () => 'http://127.0.0.1:5001/?folder=' + encodeURIComponent(slashed.startsWith('/') ? slashed : '/' + slashed) },
    tabFolder, openFile: async (file) => opened.push(file) > 0,
  });
  assert.deepEqual(opened, []);
});

test('a double click opens the page once', async (t) => {
  const page = local(t);
  await page.doubleClick(page.link('page.html'));
  assert.deepEqual(page.opened, [page.at('page.html')]);
  assert.deepEqual(page.agent, []);
});

test('other files, lines of a page, tool rows and modified clicks stay with the agent', async (t) => {
  const page = local(t);
  const links = [page.link('notes.md'), page.link('page.html:12'), page.link('page.html:12:3-14:1'), page.link('page.html.js'),
    page.link('page.html#L12', { reference: false }), page.link('https://example.com/page.html', { reference: false }),
    page.link('#!', { reference: false, name: 'page.html' }), page.link('page.html', { 'aria-disabled': 'true' })];
  for (const link of links) await page.click(link);
  for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) await page.click(page.link('page.html'), { [key]: true });
  page.select(true);
  await page.click(page.link('page.html'));
  assert.deepEqual(page.opened, []);
  assert.deepEqual(page.agent, [...links.map((link) => link.name), ...Array(5).fill('page.html')]);
});

test('a page the browser cannot open goes to the agent, and the next one still opens', async (t) => {
  const page = local(t, { openFile: async (file) => !file.endsWith('.HTM') });
  for (const target of ['missing.html', 'folder.html', '//server/share/page.html', 'My Page.HTM']) await page.click(page.link(target));
  assert.deepEqual(page.agent, ['missing.html', 'folder.html', '//server/share/page.html', 'My Page.HTM']);
  await page.click(page.link('page.html'));
  assert.deepEqual(page.opened, [page.at('My Page.HTM'), page.at('page.html')]);
});

test('links clicked while a page is still opening each go where they should', async (t) => {
  const opening = [];
  const page = local(t, { openFile: () => new Promise((resolve) => { opening.push(resolve); }) });
  await page.click(page.link('page.html'));
  await page.click(page.link('My Page.HTM'));
  await page.click(page.link('notes.md'));
  assert.deepEqual(page.agent, ['notes.md']);
  opening[0](false);
  await settle();
  assert.deepEqual(page.agent, ['notes.md', 'page.html']);
  opening[1](true);
  await settle();
  assert.deepEqual(page.opened, [page.at('page.html'), page.at('My Page.HTM')]);
  assert.deepEqual(page.agent, ['notes.md', 'page.html']);
});

test('a link that decodes to a network path is not looked up, and stays with the agent', { skip: process.platform !== 'win32' }, async () => {
  for (const [tabFolder, folder] of [['C:\\repo', '/c:/repo'], ['\\\\wsl.localhost\\Ubuntu\\home\\me\\app', '/home/me/app']]) {
    const looked = [];
    const page = chat({ tabFolder, folder, stat: async (file) => { looked.push(path.normalize(file)); return { isFile: () => true }; } });
    const targets = ['/%5Cattacker.example%5Cshare%5Cpage.html', '%5C%5Cattacker.example%5Cshare%5Cpage.html', '/%5C%5Cattacker.example/share/page.html',
      'file:///%5Cattacker.example%5Cshare%5Cpage.html', 'file://attacker.example/share/page.html', '/%5C%3F%5CUNC%5Cattacker.example%5Cshare%5Cpage.html',
      '/..%5C..%5C..%5C%5Cattacker.example%5Cshare%5Cpage.html', '//attacker.example/share/page.html'];
    for (const target of targets) await page.click(page.link(target, { reference: false }));
    const outside = looked.filter((file) => !/^[a-z]:\\/i.test(file) && !file.startsWith('\\\\wsl.localhost\\Ubuntu\\'));
    assert.deepEqual(outside, [], tabFolder);
    page.gone();
  }
});

test('a page in WSL opens by its Windows path, and one on an SSH host stays in the editor', { skip: process.platform !== 'win32' }, async () => {
  const stat = async () => ({ isFile: () => true });
  const wsl = chat({ tabFolder: '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', folder: '/home/me/app', stat });
  await wsl.click(wsl.link('out/page.html'));
  await wsl.click(wsl.link('/mnt/c/out/page.html'));
  assert.deepEqual(wsl.opened, ['\\\\wsl.localhost\\Ubuntu\\home\\me\\app\\out\\page.html', 'C:\\out\\page.html']);
  const ssh = chat({ tabFolder: 'ssh://host/home/me/app', folder: '/home/me/app', stat });
  await ssh.click(ssh.link('out/page.html'));
  assert.deepEqual(ssh.opened, []);
  assert.deepEqual(ssh.agent, ['out/page.html']);
  for (const each of [wsl, ssh]) each.gone();
});
