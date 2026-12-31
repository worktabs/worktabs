'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createNewHosts, NEW, SHOWN } = require('../src/network/new-hosts');

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-hosts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const source = { kind: 'workload', repository: 'C:/repos/api', worktree: 'C:/repos/api-fix', environment: 'windows', agent: null, process: null };
/** @param {string | null} host @param {any} [fields] @returns {any} */
const row = (host, fields = {}) => ({
  id: 1, time: 1000, path: 'core-local', outcome: 'ok', action: 'allow', reason: 'monitor', rule: null, mode: 'monitor', matched: null,
  via: null, handoff: null, unresolved: false, first: false, prompt: null, protocol: 'https', host, port: 443, kind: 'connect',
  source, result: null, bytesUp: 100, bytesDown: 200, duration: 5, ...fields,
});
/** @param {string} dir @param {any} [options] */
const open = (dir, options = {}) => createNewHosts({ dir, schedule: () => 1, cancel: () => {}, ...options });
const names = (/** @type {ReturnType<typeof open>} */ hosts) => hosts.list().items.map((item) => item.host);

test('the first connection to a host is told once, and the host stays listed until it is checked', (t) => {
  const dir = tempDir(t);
  const hosts = open(dir);
  hosts.load();
  const matched = { action: 'deny', reason: 'internal-address', rule: null };
  assert.equal(hosts.seen(row('api.x.com', { time: 5, matched, unresolved: true })), true);
  assert.equal(hosts.seen(row('API.x.com', { port: 8443, source: { ...source, worktree: 'C:/other' } })), false, 'by its name, for the whole computer');
  assert.equal(hosts.seen(row('pypi.org')), true);
  assert.deepEqual(names(hosts), ['pypi.org', 'api.x.com']);
  const [, first] = hosts.list().items;
  assert.deepEqual([first.time, first.port, first.count, first.up, first.source.worktree], [5, 443, 2, 200, 'C:/repos/api-fix']);
  // A rule is made from what the list keeps, whatever became of the history, also after a new start.
  hosts.close();
  const kept = open(dir);
  kept.load();
  for (const list of [hosts, kept]) {
    const found = list.get('api.x.com');
    assert.deepEqual([found?.path, found?.port, found?.reason, found?.matched, found?.unresolved, found?.source], ['core-local', 443, 'monitor', matched, true, source]);
  }
  hosts.check({ host: 'api.x.com' });
  assert.equal(hosts.get('api.x.com'), null);
  assert.deepEqual(names(hosts), ['pypi.org']);
  assert.equal(hosts.seen(row('api.x.com')), false);
  hosts.close();
  // A new start keeps both.
  const again = open(dir);
  again.load();
  assert.deepEqual(names(again), ['pypi.org']);
  assert.equal(again.seen(row('api.x.com')), false);
  assert.equal(again.seen(row('pypi.org')), false);
  assert.equal(again.list().items[0].count, 2);
});

test('hosts inside this computer are not new, also when an earlier version listed them', (t) => {
  const dir = tempDir(t);
  const inside = ['localhost', 'abc123.LocalHost', 'localhost.', '127.0.0.1', '127.8.9.1', '::1', '[::1]', '::ffff:127.0.0.1'];
  // A name can be pointed elsewhere at any time, and the others are other computers.
  const outside = ['localhost.example', 'notlocalhost', '127.0.0.1.nip.io', 'localtest.me', '192.168.1.1', '10.0.0.5', 'fe80::1', '2002:7f00:1::', '64:ff9b::7f00:1'];
  const hosts = open(dir);
  hosts.load();
  for (const host of inside) for (const path of ['core-local', 'electron-tabs']) assert.equal(hosts.seen(row(host, { path })), false, host);
  assert.equal(hosts.list().total, 0);
  for (const host of outside) assert.equal(hosts.seen(row(host)), true, host);
  hosts.close();
  const saved = JSON.parse(fs.readFileSync(hosts.file, 'utf8'));
  const [first] = saved.new;
  saved.new.unshift({ ...first, host: 'v0x1a2b.localhost' }, { ...first, host: '127.0.0.1' });
  fs.writeFileSync(hosts.file, JSON.stringify(saved));
  const again = open(dir);
  again.load();
  assert.deepEqual(names(again).sort(), [...outside].sort());
});

test('only what a tab sends counts, however it ended', (t) => {
  const hosts = open(tempDir(t));
  hosts.load();
  for (const path of ['electron-app', 'electron-header', 'electron-github', 'external-links']) assert.equal(hosts.seen(row('github.com', { path })), false, path);
  assert.equal(hosts.seen(row(null, { protocol: 'mailto', port: null, handoff: 'app' })), false);
  assert.equal(hosts.list().total, 0);
  // Any program on this machine can send one without the tab's token. The history has only how it ended.
  for (const result of ['token_missing', 'token_invalid', 'auth_challenge']) assert.equal(hosts.seen(row(`${result}.example`, { outcome: 'blocked', result })), false, result);
  assert.equal(hosts.list().total, 0);
  // A host Worktabs uses is still new to a tab.
  assert.equal(hosts.seen(row('github.com')), true);
  assert.equal(hosts.seen(row('cdn.example', { path: 'electron-tabs', bytesUp: null })), true);
  assert.equal(hosts.list().items[0].up, null, 'not measured is not 0 B');
  assert.equal(hosts.seen(row('refused.example', { outcome: 'rejected', action: 'deny', bytesUp: 0 })), true);
});

test('what Worktabs itself sends on the paths of a tab does not make a host known', (t) => {
  const app = { ...source, kind: 'app', repository: null, worktree: null };
  const probe = [row('open-vsx.org', { path: 'electron-tabs', source: app }), row('api.example', { source: app })];
  const still = /** @type {any} */ ({ key: '1:1', path: 'core-local', since: 700, protocol: 'https', host: 'long.example', port: 443, kind: 'connect', source: app, up: 9, down: 0 });
  const dir = tempDir(t);
  // Live, from the history, and in a file that an earlier version saved.
  const live = open(dir);
  live.load();
  for (const sent of probe) assert.equal(live.seen(sent), false, sent.path);
  live.opened([still]);
  const replayed = open(tempDir(t), { replay: () => probe });
  replayed.load();
  const file = tempDir(t);
  fs.writeFileSync(path.join(file, 'outbound-hosts.json'), JSON.stringify({ version: 1, checked: [], new: probe.map((sent) => ({ ...sent, count: 1, up: 1 })) }));
  const saved = open(file);
  saved.load();
  for (const hosts of [live, replayed, saved]) {
    assert.equal(hosts.list().total, 0);
    for (const host of ['open-vsx.org', 'api.example', 'long.example']) assert.equal(hosts.seen(row(host)), true, host);
    // Nor does it add to what the tabs sent.
    assert.equal(hosts.seen(probe[1]), false);
    assert.equal(hosts.get('api.example')?.count, 1);
  }
});

test('a host found by an unknown source is listed, and new again to the first tab that reaches it', (t) => {
  const unknown = { ...source, kind: 'unknown', repository: null, worktree: null };
  const dir = tempDir(t);
  const hosts = open(dir);
  hosts.load();
  assert.equal(hosts.seen(row('odd.example', { source: unknown })), true);
  assert.equal(hosts.seen(row('odd.example', { source: unknown })), false);
  assert.equal(hosts.seen(row('other.example', { source: unknown })), true);
  hosts.close();
  // Also after a new start, and whether the tab's connection is seen open first or only ended.
  const later = open(dir);
  later.load();
  assert.equal(later.seen(row('odd.example', { time: 9 }), '1:1'), true);
  assert.deepEqual(names(later), ['odd.example', 'other.example']);
  assert.deepEqual([later.get('odd.example')?.source, later.list().items[0].count, later.list().items[0].time], [source, 3, 9]);
  assert.equal(later.seen(row('odd.example'), '1:2'), false, 'once');
  assert.equal(later.seen(row('odd.example', { source: unknown }), '1:3'), false, 'the tab stays the first');
  assert.deepEqual(later.get('odd.example')?.source, source);
  later.opened([/** @type {any} */ ({ key: '1:4', since: 10, protocol: 'https', host: 'other.example', port: 443, kind: 'connect', source, up: 0, down: 0 })]);
  assert.equal(later.seen(row('other.example', { source: unknown }), '1:5'), false);
  assert.equal(later.seen(row('other.example'), '1:4'), true);
  // Checked is checked, whoever found it. What a page drew before the tab came does not cover the tab.
  const page = open(tempDir(t));
  page.load();
  page.seen(row('odd.example', { source: unknown }));
  const { last } = page.list();
  page.seen(row('odd.example'));
  page.check({ through: last });
  assert.deepEqual(names(page), ['odd.example']);
  page.check({ host: 'odd.example' });
  assert.equal(page.seen(row('odd.example')), false);
});

test('a connection still open lists its host, and is still the first when it ends', (t) => {
  const hosts = open(tempDir(t));
  hosts.load();
  const item = /** @type {any} */ ({ key: '1:1', path: 'core-local', since: 700, protocol: 'https', host: 'upload.example', port: 443, kind: 'connect', source, up: 9, down: 0 });
  hosts.opened([item]);
  hosts.opened([item]);
  assert.deepEqual(hosts.list().items.map(({ host, time, count, reason }) => [host, time, count, reason]), [['upload.example', 700, 0, null]]);
  assert.equal(hosts.get('upload.example'), null, 'how it was decided is not known yet');
  // Another tab connects later and ends sooner: it is not the first.
  hosts.opened([item, { ...item, key: '1:2', since: 800, source: { ...source, worktree: 'C:/other' } }]);
  assert.equal(hosts.seen(row('upload.example', { source: { ...source, worktree: 'C:/other' } }), '1:2'), false);
  assert.equal(hosts.seen(row('upload.example', { path: 'electron-tabs' })), false);
  assert.equal(hosts.seen(row('upload.example'), '1:1'), true);
  assert.equal(hosts.seen(row('upload.example'), '1:3'), false);
  assert.equal(hosts.get('upload.example')?.source.worktree, 'C:/repos/api-fix');
});

test('a program that goes around the core lists its address while it is still connected, without bytes', (t) => {
  const dir = tempDir(t);
  const hosts = open(dir);
  hosts.load();
  const direct = { path: 'core-bypass', source: { ...source, process: 'sync tool.exe' } };
  hosts.opened([/** @type {any} */ ({ key: '1:1', since: 700, protocol: 'https', host: '203.0.113.24', port: 443, kind: null, up: 0, down: 0, ...direct }),
    // Windows does not say where a UDP socket sends: there is no destination to list.
    /** @type {any} */ ({ key: '1:2', since: 700, protocol: 'udp', host: null, port: null, kind: null, up: 0, down: 0, ...direct })]);
  assert.deepEqual(names(hosts), ['203.0.113.24']);
  assert.equal(hosts.seen(row('203.0.113.24', { ...direct, reason: 'bypass', bytesUp: null, bytesDown: null }), '1:1'), true);
  hosts.close();
  const again = open(dir);
  again.load();
  const [item] = again.list().items;
  assert.deepEqual([item.path, item.source.process, item.count, item.up, item.reason], ['core-bypass', 'sync tool.exe', 1, null, 'bypass']);
});

test('a first connection that goes without ending leaves its host listed, and no other is marked', (t) => {
  const hosts = open(tempDir(t));
  hosts.load();
  const item = /** @type {any} */ ({ key: '1:1', path: 'core-local', since: 700, protocol: 'https', host: 'upload.example', port: 443, kind: 'connect', source, up: 9, down: 0 });
  const other = { ...source, worktree: 'C:/other' };
  hosts.opened([item]);
  assert.equal(hosts.seen(row('upload.example', { source: other }), '1:2'), false);
  assert.equal(hosts.get('upload.example')?.source.worktree, 'C:/repos/api-fix', 'a rule for the first one');
  // The core exited: its connections are gone, and none of them ends.
  hosts.opened([]);
  assert.equal(hosts.seen(row('upload.example', { source: other }), '2:1'), false, 'not the first');
  const found = hosts.get('upload.example');
  assert.deepEqual([found?.time, found?.reason, found?.source.worktree], [700, 'monitor', 'C:/repos/api-fix']);
  // One that ends leaves the open ones just before its event comes, and is still the first.
  hosts.opened([{ ...item, key: '2:2', host: 'normal.example' }]);
  hosts.opened([]);
  assert.equal(hosts.seen(row('normal.example'), '2:2'), true);
});

test('whatever order connections start, end, get lost and Worktabs restarts in, only the first to start is ever marked', (t) => {
  // Two tabs reach one host. Every order of these steps, each used at most once, up to all of them.
  const steps = ['start A', 'start B', 'end A', 'end B', 'core exits', 'restart'];
  /** @type {string[][]} */
  const orders = [];
  const grow = (/** @type {string[]} */ order) => {
    if (order.length) orders.push(order);
    for (const step of steps) {
      if (order.includes(step) || (step.startsWith('end') && !order.includes(step.replace('end', 'start')))) continue;
      grow([...order, step]);
    }
  };
  grow([]);
  assert.ok(orders.length > 300);
  const root = tempDir(t);
  orders.forEach((order, number) => {
    const dir = path.join(root, String(number));
    let hosts = open(dir);
    hosts.load();
    /** @type {Map<string, any>} */
    const live = new Map();
    /** @type {string[]} */
    const marked = [];
    let ended = false;
    let time = 0;
    for (const step of order) {
      time++;
      const name = step.at(-1) || '';
      if (step.startsWith('start')) {
        live.set(name, { key: `1:${name}`, path: 'core-local', since: time, protocol: 'https', host: 'a.example', port: 443, kind: 'connect', source: { ...source, worktree: name }, up: 0, down: 0 });
        hosts.opened([...live.values()]);
      } else if (step.startsWith('end') && live.delete(name)) {
        hosts.opened([...live.values()]);
        if (hosts.seen(row('a.example', { source: { ...source, worktree: name } }), `1:${name}`)) marked.push(name);
        ended = true;
      } else if (step === 'core exits') {
        live.clear();
        hosts.opened([]);
      } else if (step === 'restart') {
        live.clear();
        hosts.close();
        hosts = open(dir);
        hosts.load();
      }
    }
    const what = order.join(', ');
    const started = order.find((step) => step.startsWith('start'))?.at(-1);
    if (!started) return assert.equal(hosts.list().total, 0, what);
    assert.equal(hosts.list().items[0].source.worktree, started, `${what}: the first to start is listed`);
    assert.ok(marked.every((name) => name === started) && marked.length <= 1, `${what}: marked ${marked}`);
    assert.equal(hosts.get('a.example') !== null, ended, `${what}: a rule can be made once one ended`);
    // The first one that ends in its own session is marked.
    const end = order.indexOf(`end ${started}`);
    const lost = order.slice(order.indexOf(`start ${started}`), Math.max(end, 0)).some((step) => ['core exits', 'restart'].includes(step));
    assert.equal(marked.length, end >= 0 && !lost ? 1 : 0, `${what}: marked ${marked}`);
  });
});

test('checking all leaves what was found after the page was drawn', (t) => {
  const hosts = open(tempDir(t));
  hosts.load();
  for (const host of ['a.example', 'b.example']) hosts.seen(row(host));
  const drawn = hosts.list();
  hosts.seen(row('c.example'));
  hosts.check({ through: drawn.last });
  assert.deepEqual(names(hosts), ['c.example']);
  // Anything else a page sends checks nothing.
  for (const choice of [null, undefined, 'c.example', {}, { through: '9' }, { host: null }]) hosts.check(choice);
  assert.deepEqual(names(hosts), ['c.example']);
});

test('a flood of names keeps what came before it, and the page gets a bounded list', (t) => {
  const hosts = open(tempDir(t));
  hosts.load();
  hosts.seen(row('first.example'));
  for (let i = 0; i < NEW + 50; i++) hosts.seen(row(`h${i}.example`));
  const { total, items } = hosts.list();
  assert.deepEqual([total, items.length], [NEW, SHOWN]);
  hosts.check({ host: `h${NEW - 2}.example` });
  hosts.close();
  const file = JSON.parse(fs.readFileSync(hosts.file, 'utf8'));
  assert.equal(file.new[0].host, 'first.example');
});

test('with no file, or a damaged one, the list is made from the history; clearing forgets every host', (t) => {
  const dir = tempDir(t);
  const history = [row('api.github.com', { id: 7, time: 10 }), row('api.x.com', { id: 8, time: 20 }), row('api.github.com', { id: 9, time: 30 })];
  const replay = () => history;
  const hosts = open(dir, { replay });
  hosts.load();
  assert.deepEqual(hosts.list().items.map(({ host, time, count }) => [host, time, count]), [['api.x.com', 20, 1], ['api.github.com', 10, 2]]);
  hosts.check({ host: 'api.github.com' });
  hosts.close();
  const later = open(dir, { replay });
  later.load();
  assert.deepEqual(names(later), ['api.x.com']);
  fs.writeFileSync(hosts.file, '{"version":1,"checked":');
  /** @type {string[]} */
  const log = [];
  const damaged = open(dir, { replay, log: (/** @type {string} */ line) => log.push(line) });
  damaged.load();
  assert.equal(damaged.list().total, 2);
  assert.equal(log.length, 1);
  damaged.clear();
  assert.deepEqual(damaged.list(), { total: 0, last: 2, items: [] });
  assert.doesNotMatch(fs.readFileSync(hosts.file, 'utf8'), /github|x\.com/);
  assert.equal(damaged.seen(row('api.github.com')), true);
});

test('a host keeps the top folder of the tab that reached it first, where one is known', (t) => {
  const dir = tempDir(t);
  const hosts = open(dir);
  hosts.load();
  hosts.seen({ ...row('a.example'), root: 'C:/repos/api-fix' });
  hosts.seen({ ...row('a.example'), root: 'C:/repos/other' });
  hosts.opened([{ ...row('open.example'), key: 'k', since: 5, root: 'C:/repos/api-fix' }]);
  hosts.seen(row('none.example'));
  hosts.close();
  const file = path.join(dir, 'outbound-hosts.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.new.push({ ...saved.new[0], host: 'edited.example', root: { folder: 'x' } });
  fs.writeFileSync(file, JSON.stringify(saved));
  const again = open(dir);
  again.load();
  assert.deepEqual(again.list().items.map(({ host, root }) => [host, root]).reverse(),
    [['a.example', 'C:/repos/api-fix'], ['open.example', 'C:/repos/api-fix'], ['none.example', null], ['edited.example', null]]);
});

test('an edited file adds no fields and no host that is not one', (t) => {
  const dir = tempDir(t);
  const entry = { number: 1, time: 5, path: 'core-local', protocol: 'https', host: 'ok.example', port: 443, source: { ...source, password: 'SYNTHETIC' }, count: 1, up: 1, reason: 'monitor', matched: null, unresolved: false, cookie: 'SYNTHETIC' };
  fs.writeFileSync(path.join(dir, 'outbound-hosts.json'), JSON.stringify({ version: 1, checked: ['known.example', 5, null], new: [
    entry, entry, { ...entry, host: 'user:SYNTHETIC@example.com' }, { ...entry, host: 'known.example' }, { ...entry, host: 'app.example', path: 'electron-app' }, null, 'x',
  ] }));
  const hosts = open(dir);
  hosts.load();
  assert.deepEqual(names(hosts), ['ok.example']);
  assert.doesNotMatch(JSON.stringify(hosts.list()), /SYNTHETIC/);
});
