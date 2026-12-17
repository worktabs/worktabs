const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { sourceRoots, teamSnapshot, teamRecords, serveTeam } = require('../src/harness/team');
const { teamSources, startTeam, startReader } = require('../src/harness/team-sources');
const { teamLines } = require('../src/harness/visualizer-tools');

const now = Date.now();
const row = { agent: 'codex', id: 'same', status: 'thinking', lastEventAt: now, cwd: '/demo' };
const logs = { claude: '/home/test/.claude', codex: '/home/test/.codex' };
const source = (name, rows = [row]) => ({ name, roots: sourceRoots(name, logs), rows });
function snapshot(watcher, options) {
  assert.equal(options.privacy, false);
  const sessions = watcher.sessions().map(s => ({ ...s, key: s.agent + ':' + s.id, project: 'demo', today: { turns: 1 } }));
  return { now, sessions, summary: {} };
}

test('Team separates matching projects, parents and resume IDs, expires rows and deduplicates shared drives', () => {
  const win = source('Windows', [row, { ...row, id: 'expired', lastEventAt: now - 86400000 }]);
  const ubuntu = source('Ubuntu', [row, { ...row, id: 'child', parentId: row.id }]);
  const fedora = source('Fedora', [row, { ...row, agent: 'claude' }]);
  win.roots = sourceRoots(win.name, { ...logs, codex: 'C:\\Logs\\Codex' });
  fedora.roots = sourceRoots(fedora.name, { ...logs, codex: '/mnt/c/logs/codex/' });
  const linked = sourceRoots('Ubuntu', logs, dir => dir.replace('/home/test/.codex', '/mnt/c/Logs/Codex'));
  assert.equal(linked.codex, win.roots.codex);
  const { data, routes } = teamSnapshot([win, ubuntu, fedora], snapshot, now);
  assert.deepEqual(data.sessions.map(s => s.key), ['codex:0:same', 'codex:1:same', 'codex:1:child', 'claude:2:same']);
  assert.equal(data.sessions[1].id, 'same');
  assert.equal(data.sessions[2].parentId, data.sessions[1].key);
  assert.equal(data.summary.projects['Ubuntu · demo'], 2);
  assert.deepEqual(routes.get('codex:1:same'), { index: 1, id: 'same', key: 'codex:same' });
  assert.notEqual(sourceRoots('a', logs).claude, sourceRoots('b', logs).claude);
});

function room() {
  const watcher = new EventEmitter();
  watcher.sessions = () => [row];
  watcher.transcript = key => [key];
  const requests = [];
  let reply;
  const serve = serveTeam({ watcher, local: source('Windows'), snapshot,
    receive: fn => { reply = fn; }, send: request => requests.push(request) });
  function get(url) {
    const res = { writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
    assert.ok(serve({ url }, res));
    return res;
  }
  const detail = index => get('/api/transcript?key=codex:' + index + ':same');
  reply({ index: 1, source: source('Ubuntu') });
  return { requests, reply, detail, get };
}

test('Team routes details to exactly one reader and drops stale responses after a disconnect', () => {
  const { requests, reply, detail, get } = room();
  assert.equal(detail(3).code, 404);
  assert.deepEqual(detail(0).body.messages, ['codex:same']);
  const remote = detail(1);
  assert.deepEqual(requests, [{ id: 1, index: 1, key: 'codex:same' }]);
  reply({ id: 1, index: 2, messages: ['wrong'] });
  assert.equal(remote.code, undefined);
  reply({ id: 1, index: 1, messages: ['Ubuntu'] });
  assert.deepEqual(remote.body.messages, ['Ubuntu']);
  const pending = detail(1);
  reply({ index: 1, source: null });
  assert.equal(pending.code, 404);
  assert.deepEqual(get('/api/sessions').body.sessions.map(s => s.status), ['thinking']);
  reply({ index: 1, source: source('Ubuntu') });
  reply({ id: 2, index: 1, messages: ['late'] });
  assert.equal(get('/api/sessions').body.sessions.length, 2);
  assert.deepEqual(pending.body.messages, []);
});

test('Team sends conversation details for supported agents and leaves unrelated fields out', () => {
  const details = { title: 'Title', prompt: 'Question', activity: 'Read', reply: 'Answer', error: 'Error' };
  const watcher = { sessions: () => ['claude', 'codex', 'other'].map(agent =>
    ({ ...row, agent, ...details, unrelated: 'ignored' })) };
  const rows = teamRecords(watcher);
  assert.deepEqual(rows.map(s => s.agent), ['claude', 'codex']);
  for (const record of rows) {
    for (const [key, value] of Object.entries(details)) assert.equal(record[key], value);
    assert.equal('unrelated' in record, false);
  }
});

test('Team connects only running distributions and drops stale replies after recovery or restart', t => {
  const active = { wsl: { name: 'Ubuntu', agent: {} }, codeServerDir: '/node' };
  const stopped = { wsl: { name: 'Stopped', agent: null }, codeServerDir: '/node' };
  const registry = { local: () => ({}), wsl: new Map([['ubuntu', active], ['stopped', stopped]]) };
  registry.wsl.set('ssh:dev', { host: 'dev', wsl: { name: 'ssh:dev', agent: {} }, codeServerDir: '/node' });
  const sources = teamSources(registry);
  assert.deepEqual(sources.slice(1), ['WSL · Ubuntu']);
  const readers = [], sent = [], unavailable = [];
  let ask, retry;
  t.mock.method(global, 'setInterval', fn => { retry = fn; });
  const web = (_, folder, options) => {
    ask = options.question;
    return { stop() {}, send: msg => sent.push(msg) };
  };
  const reader = (manager, dir, update, lost) => {
    assert.equal(manager, active);
    const r = { update, lost, stop() { this.stopped = true; }, request(id, key) { this.requested = [id, key]; } };
    readers.push(r);
    return r;
  };
  const launch = () => startTeam(registry, { sources, logs }, assert.fail, assert.fail,
    names => unavailable.push(names), { web, reader });
  const first = launch();
  const online = r => r.update({ rows: [row], roots: sourceRoots('Ubuntu', logs) });
  online(readers[0]);
  assert.deepEqual(unavailable.at(-1), []);
  active.wsl.agent = null;
  readers[0].lost();
  assert.deepEqual(sent.at(-1), { index: 1, source: null });
  assert.deepEqual(unavailable.at(-1), ['WSL · Ubuntu']);
  retry();
  assert.equal(readers.length, 1);
  active.wsl.agent = {};
  retry();
  retry();
  assert.equal(readers.length, 2);
  online(readers[1]);
  const request = { index: 1, id: 1, key: 'codex:same' };
  ask(request);
  assert.deepEqual(readers[1].requested, [1, request.key]);
  first.stop();
  const second = launch();
  online(readers[2]);
  ask(request);
  assert.deepEqual(readers[2].requested, [1, request.key]);
  for (const r of readers.slice(0, 2)) r.update({ id: 1, messages: ['late'] });
  readers[2].update({ id: 1, messages: ['current'] });
  assert.deepEqual(sent.at(-1), { index: 1, id: 1, messages: ['current'] });
  assert.doesNotMatch(JSON.stringify(sent), /late/);
  second.stop();
  assert.ok(readers.every(r => r.stopped));
});

test('a lost agent during setup cannot start a fallback process and reader pipes accept split lines', async () => {
  const wsl = Object.assign(new EventEmitter(), { agent: {}, exec: async () => '[null,null,false]' });
  let lost = 0;
  const reader = startReader({ wsl, home: '/home/test' }, '/unused', assert.fail, () => lost++);
  wsl.agent = null;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lost, 1);
  reader.stop();
  assert.deepEqual(wsl.eventNames(), []);
  const received = [];
  const consume = teamLines(data => received.push(data));
  consume('WORKTABS_TEAM ?\nWORKTABS_TEAM null\nWORKTABS_');
  consume('TEAM {"rows":[]}\n');
  assert.deepEqual(received, [{ rows: [] }]);
});
