// The new network destinations over local MCP: what an agent sees of them, and which it may mark.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { git, makeRepo, tempDir } = require('./support');
const { ConversationStore } = require('../src/conversations/conversation-store');
const { destinations } = require('../src/mcp/destinations');
const { startLocalMcp } = require('../src/mcp/server');
const { excludedFolders } = require('../src/mcp/excluded-folders');
const { LocalMcpSettings } = require('../src/mcp/settings');
const { discovery } = require('../src/mcp/discovery');
const { createNewHosts } = require('../src/network/new-hosts');

const token = 'ab'.repeat(32);
const root = path.resolve('work');
const api = path.join(root, 'api');
const fix = path.join(root, 'api-fix');
const secret = path.join(root, 'secret');
const gone = path.join(root, 'secret-old');
const tab = (/** @type {string | null} */ worktree, /** @type {string | null} */ repository = worktree) =>
  ({ kind: worktree ? 'workload' : 'unknown', repository, worktree, environment: 'windows', agent: null, process: null });
/** @returns {any} */
const row = (/** @type {string} */ host, /** @type {any} */ source, fields = {}) => ({
  id: 1, time: Date.UTC(2026, 11, 26, 12), path: 'core-local', outcome: 'ok', action: 'allow', reason: 'monitor', rule: null, mode: 'monitor',
  matched: null, via: null, handoff: null, unresolved: false, first: false, prompt: null, protocol: 'https', host, port: 443, kind: 'connect',
  source, result: null, bytesUp: 100, bytesDown: 200, duration: 5, ...fields,
});

async function fixture(t, grant, { recording = true } = {}) {
  const dir = tempDir(t);
  const file = path.join(dir, 'local-mcp.json');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (probe.address());
  await new Promise((resolve) => probe.close(resolve));
  fs.writeFileSync(file, JSON.stringify({ port, clients: [{ id: 'c', tokenHash: crypto.createHash('sha256').update(token).digest('hex'), ...grant }] }));
  const tabs = new Map([['a', { id: 'a', folder: fix, root: fix, repo: api, linkedWorktree: true, server: 'running' }],
    ['s', { id: 's', folder: secret, root: secret, repo: secret, server: 'running' }]]);
  const hosts = createNewHosts({ dir, schedule: () => 1, cancel: () => {} });
  hosts.load();
  for (const seen of [row('pypi.org', tab(fix, api)), row('PyPI.org', tab(fix, api)), row('hidden.example', tab(secret)),
    row('closed.example', tab(gone, secret)), row('probe.example', tab(null)),
    row('page.example', tab(fix, api), { path: 'electron-tabs', bytesUp: null, reason: 'rule-deny' })]) hosts.seen(seen);
  await excludedFolders.settle(grant.access?.exclude ?? [], tabs.values());
  const server = startLocalMcp(file, null, tabs, new ConversationStore(), { hooks: {}, changed() {}, destinations: { hosts, recording: () => recording } });
  await once(server, 'listening');
  t.after(() => server.close());
  const rpc = (/** @type {string} */ method, /** @type {any} */ params) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  });
  const use = async (/** @type {string} */ name, /** @type {any} */ args) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    return reply.error ? reply.error.code : JSON.parse(reply.result.content[0].text);
  };
  const names = async () => (await rpc('tools/list')).result.tools.map((/** @type {any} */ tool) => tool.name).filter((/** @type {string} */ name) => name.includes('destinations'));
  const settings = new LocalMcpSettings({ file, tabs, discover: discovery(tabs, new ConversationStore()), listener: () => null });
  return { hosts, use, names, rpc, settings, file };
}
const access = (/** @type {string} */ preset, /** @type {string[]} */ exclude = []) => ({ access: { preset, exclude } });

test('an agent reads the new destinations and marks the ones it names', async (t) => {
  const { hosts, use, names, rpc } = await fixture(t, access('send'));
  assert.deepEqual(await names(), ['list_new_destinations', 'mark_destinations_checked']);
  // A client asks its user before a tool that is not read-only.
  assert.deepEqual((await rpc('tools/list')).result.tools.slice(-2).map((/** @type {any} */ tool) => tool.annotations.readOnlyHint), [true, false]);
  const listed = await use('list_new_destinations');
  assert.equal(listed.total, 5);
  assert.equal(listed.recording, true);
  assert.deepEqual(listed.destinations[0], { host: 'page.example', port: 443, protocol: 'https', firstAt: '2026-12-26T12:00:00.000Z', from: 'page', direct: false, process: null,
    workspace: 'api-fix', repository: 'api', environment: 'windows', connections: 1, bytesSent: null, decision: 'rule-deny' });
  const found = listed.destinations.find((/** @type {any} */ item) => item.host === 'pypi.org');
  assert.deepEqual([found.from, found.connections, found.bytesSent], ['tools', 2, 200]);
  assert.deepEqual(await use('mark_destinations_checked', { hosts: ['PYPI.org', 'pypi.org', 'other.example'] }), { checked: ['pypi.org'], notListed: ['other.example'] });
  assert.equal(hosts.get('pypi.org'), null);
  assert.equal(hosts.list().total, 4);
  assert.equal(hosts.seen(row('pypi.org', tab(fix, api))), false, 'not new again');
  for (const args of [undefined, {}, { hosts: [] }, { hosts: 'page.example' }, { hosts: [1] }, { through: 99 }, { hosts: ['page.example'], through: 99 },
    { hosts: Array(51).fill('page.example') }]) assert.equal(await use('mark_destinations_checked', args), -32602, JSON.stringify(args));
  assert.equal(hosts.list().total, 4);
});

test('an agent is told which destinations a program reached around the core, and which program', async (t) => {
  const { hosts, use } = await fixture(t, access('view'));
  hosts.seen(row('203.0.113.24', { ...tab(fix, api), process: 'sync.exe',
    direct: { parents: ['bash.exe'], command: 'sync.exe now', sameAs: 'example.com' } }, { path: 'core-bypass', reason: 'bypass', bytesUp: null, bytesDown: null }));
  const [found] = (await use('list_new_destinations')).destinations;
  assert.deepEqual([found.host, found.from, found.direct, found.process, found.bytesSent], ['203.0.113.24', 'tools', true, 'sync.exe', null]);
  assert.deepEqual([found.startedBy, found.command, found.sameAddressAs], [['bash.exe'], 'sync.exe now', 'example.com']);
});

test('nothing of an excluded repository is listed or marked, nor a destination of no known tab', async (t) => {
  const { hosts, use } = await fixture(t, access('send', [secret]));
  const listed = async () => (await use('list_new_destinations')).destinations;
  assert.deepEqual((await listed()).map((/** @type {any} */ item) => item.host), ['page.example', 'pypi.org']);
  // The numbers cover every tab, so they would tell what an excluded one does with the same host.
  const before = await listed();
  hosts.seen(row('pypi.org', tab(secret), { bytesUp: 5000 }));
  assert.deepEqual(await listed(), before);
  assert.deepEqual([before[1].connections, before[1].bytesSent], [null, null]);
  // Nor does another name with the same address, which the core may have looked up for an excluded tab.
  hosts.seen(row('203.0.113.24', { ...tab(fix, api), process: 'sync.exe',
    direct: { parents: ['bash.exe'], command: 'sync.exe now', sameAs: 'hidden.example' } }, { path: 'core-bypass', reason: 'bypass', bytesUp: null, bytesDown: null }));
  const [direct] = await listed();
  assert.deepEqual([direct.host, direct.command, direct.sameAddressAs], ['203.0.113.24', 'sync.exe now', null]);
  const asked = ['hidden.example', 'closed.example', 'probe.example'];
  assert.deepEqual(await use('mark_destinations_checked', { hosts: asked }), { checked: [], notListed: asked });
  assert.equal(hosts.list().total, 6);
});

test('no destination is listed while an excluded path cannot be looked up', async (t) => {
  const { use, file } = await fixture(t, access('send'));
  assert.equal((await use('list_new_destinations')).total, 5);
  const stuck = path.join(root, 'stuck');
  const { realpath } = fs.promises;
  t.mock.method(fs.promises, 'realpath', (/** @type {string} */ folder) => folder === stuck ? new Promise(() => {}) : realpath(folder));
  const grants = JSON.parse(fs.readFileSync(file, 'utf8'));
  grants.clients[0].access.exclude = [stuck];
  fs.writeFileSync(file, JSON.stringify(grants));
  assert.equal((await use('list_new_destinations')).total, 0);
});

test('an excluded worktree stays hidden once its tab is closed, however the tab was opened', async (t) => {
  const dir = fs.realpathSync.native(tempDir(t));
  const repo = makeRepo(dir);
  const [kept, out] = ['kept', 'out'].map((name) => {
    const folder = path.join(dir, name);
    git(repo, 'worktree', 'add', '-q', '-b', name, folder);
    fs.mkdirSync(path.join(folder, 'src'));
    return folder;
  });
  const link = path.join(dir, 'link');
  fs.symlinkSync(out, link, 'junction');
  const hosts = createNewHosts({ dir, schedule: () => 1, cancel: () => {} });
  hosts.load();
  /** @type {Map<string, any>} */
  const tabs = new Map();
  const opened = { own: out, link, subfolder: path.join(out, 'src'), 'kept-own': kept, 'kept-subfolder': path.join(kept, 'src') };
  for (const [name, folder] of Object.entries(opened)) {
    const root = name.startsWith('kept') ? kept : out;
    tabs.set(name, { id: name, folder, repo, root });
    hosts.seen({ ...row(`${name}.example`, tab(folder, repo)), root });
    // As an earlier version saved it.
    hosts.seen(row(`${name}-old.example`, tab(folder, repo)));
  }
  const listed = async (/** @type {string[]} */ exclude, from = hosts) => {
    await excludedFolders.settle(exclude, tabs.values(), 30000);
    const [list] = destinations({ tabs, hosts: from, recording: () => true }).tools({ id: 'closed', access: { preset: 'send', exclude }, workspaces: [] });
    return list.run({}).destinations.map((/** @type {any} */ item) => item.host.replace('.example', '')).sort();
  };
  // Of an old entry, only a tab on the top folder itself tells which worktree it was.
  const keptHosts = ['kept-own', 'kept-own-old', 'kept-subfolder'];
  const all = Object.keys(opened).flatMap((name) => [name, `${name}-old`]).sort();
  assert.deepEqual(await listed([out]), keptHosts);
  tabs.clear();
  assert.deepEqual(await listed([out]), ['kept-own', 'kept-subfolder']);
  assert.deepEqual(await listed([]), all);
  assert.deepEqual(await listed([repo]), []);
  assert.deepEqual(await listed([path.join(out, 'src')]), ['kept-own', 'kept-subfolder', 'link', 'own']);
  // A whole repository is told by what an old entry has too.
  const other = makeRepo(dir, 'other');
  assert.deepEqual(await listed([other]), all);
  assert.deepEqual(await listed([other, out]), ['kept-own', 'kept-subfolder']);
  // A folder in WSL cannot be a worktree here.
  assert.deepEqual(await listed(['\\\\wsl.localhost\\Ubuntu\\home\\me\\notes']), all);

  // Its repository was not known yet when the tab reached the host.
  hosts.seen({ ...row('early.example', tab(kept, null)), root: kept });
  assert.deepEqual(await listed([out]), ['kept-own', 'kept-subfolder']);
  tabs.set('early', { id: 'early', folder: kept, repo, root: kept });
  assert.deepEqual(await listed([out]), ['early', ...keptHosts]);
  tabs.clear();
  hosts.check({ host: 'early.example' });

  // A link that leads elsewhere now, a worktree that is gone, and a new start change nothing.
  fs.rmSync(link);
  fs.symlinkSync(kept, link, 'junction');
  tabs.set('link', { id: 'link', folder: link, repo, root: kept });
  assert.deepEqual(await listed([out]), ['kept-own', 'kept-subfolder']);
  // Git gave no top folder for the open tab.
  tabs.set('link', { id: 'link', folder: link, repo, root: null });
  assert.deepEqual(await listed([out]), ['kept-own', 'kept-subfolder']);
  tabs.clear();
  git(repo, 'worktree', 'remove', '--force', out);
  hosts.close();
  const again = createNewHosts({ dir, schedule: () => 1, cancel: () => {} });
  again.load();
  assert.deepEqual(await listed([out], again), ['kept-own', 'kept-subfolder']);
  // Another repository has a worktree at its path now.
  git(other, 'worktree', 'add', '-q', '-b', 'out', out);
  tabs.set('own', { id: 'own', folder: out, repo: other, root: out });
  assert.deepEqual(await listed([repo], again), []);
});

test('a folder outside Git has its destinations listed while its tab is open', async (t) => {
  const dir = fs.realpathSync.native(tempDir(t));
  const [plain, other] = ['plain', 'other'].map((name) => path.join(dir, name));
  for (const folder of [plain, other]) fs.mkdirSync(folder);
  const hosts = createNewHosts({ dir, schedule: () => 1, cancel: () => {} });
  hosts.load();
  hosts.seen({ ...row('plain.example', tab(plain, null)), root: null });
  const tabs = new Map([['plain', { id: 'plain', folder: plain, repo: null, root: null, outsideGit: true }]]);
  const listed = async (/** @type {string[]} */ exclude) => {
    await excludedFolders.settle(exclude, tabs.values(), 30000);
    const [list] = destinations({ tabs, hosts, recording: () => true }).tools({ id: 'plain', access: { preset: 'send', exclude }, workspaces: [] });
    return list.run({}).destinations.map((/** @type {any} */ item) => item.host);
  };
  // Reached while the same path led to a repository.
  hosts.seen({ ...row('before.example', tab(plain, other)), root: null });
  assert.deepEqual(await listed([other]), ['plain.example']);
  assert.deepEqual(await listed([plain]), []);
  tabs.clear();
  assert.deepEqual(await listed([other]), []);
});

test('listing destinations does not change which work in progress goes on', async (t) => {
  const dir = fs.realpathSync.native(tempDir(t));
  const repo = makeRepo(dir);
  const [out, link] = ['out', 'link'].map((name) => path.join(dir, name));
  git(repo, 'worktree', 'add', '-q', '-b', 'out', out);
  const hosts = createNewHosts({ dir, schedule: () => 1, cancel: () => {} });
  hosts.load();
  // Reached while the link led to the excluded worktree. It leads to the main one now.
  hosts.seen({ ...row('link.example', tab(link, repo)), root: out });
  const open = { id: 'link', folder: link, repo, root: repo };
  const tabs = new Map([['link', open]]);
  await excludedFolders.settle([out], tabs.values(), 30000);
  assert.equal(excludedFolders.excludes('work', [out], tabs.values())(open), false);
  const [list] = destinations({ tabs, hosts, recording: () => true }).tools({ id: 'work', access: { preset: 'send', exclude: [out] }, workspaces: [] });
  assert.deepEqual(list.run({}).destinations, []);
  // The next exclusion is not looked up yet.
  assert.equal(excludedFolders.excludes('work', [out, path.join(dir, 'new')], tabs.values(), true)(open), false);
  await excludedFolders.settle([path.join(dir, 'new')], tabs.values(), 30000);
});

test('View only lists them without marking, and a grant made by hand gets neither', async (t) => {
  const view = await fixture(t, access('view'), { recording: false });
  assert.deepEqual(await view.names(), ['list_new_destinations']);
  assert.equal((await view.use('list_new_destinations')).recording, false);
  assert.equal(await view.use('mark_destinations_checked', { hosts: ['pypi.org'] }), -32602);
  assert.equal(view.hosts.list().total, 5);
  assert.equal(view.settings.status().clients[0].visible.tools, 3);
  const hand = await fixture(t, { workspaces: [{ folder: fix, alias: 'fix', actions: ['list_workspaces'], conversations: '*' }] });
  assert.deepEqual(await hand.names(), []);
});

test('a long list is cut at the newest, with the total', async (t) => {
  const { hosts, use } = await fixture(t, access('send'));
  for (let n = 0; n < 300; n++) hosts.seen(row(`h${n}.example`, tab(fix, api)));
  const { total, destinations } = await use('list_new_destinations');
  assert.deepEqual([total, destinations.length, destinations[0].host], [305, 200, 'h299.example']);
});
