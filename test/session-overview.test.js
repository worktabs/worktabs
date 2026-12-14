const assert = require('node:assert/strict');
const test = require('node:test');
const { sessionOverview } = require('../src/window/session-overview');
const { createVisualizer } = require('../src/window/visualizer');

const id = '019aaaaa-0000-0000-0000-123456789012';
const inspect = (key) => ({ type: 'inspect', key, follow: true, cols: 100, rows: 30 });

function setup() {
  const a = { id: 'a', repo: '/repo', folder: '/repo', branch: 'main', server: 'running' };
  const b = { ...a, id: 'b', folder: '/other', branch: 'topic' };
  const c = { ...a, id: 'c', repo: '//wsl.localhost/Debian/home/user/app', folder: '//wsl.localhost/Debian/home/user/app' };
  const tabs = [a, b, c];
  const rows = {
    a: [{ id, state: 'working' }, { id: 'codex-row', agent: 'codex', threadId: id, state: 'waiting' },
      { id: 'child', agent: 'codex', threadId: id, subagent: true, state: 'working' }],
    b: [{ id, state: 'working' }],
    c: [{ id, state: 'working' }],
  };
  const conversations = (key) => rows[key];
  const list = (active) => sessionOverview(active, tabs, conversations);
  const sent = [];
  const starts = [];
  const stops = [];
  const graph = createVisualizer({
    conversations, prepare: async (tab) => tab.folder,
    start: (tab, exe, options, output, exit) => {
      starts.push({ tab, exe, options, output, exit });
      return { stop: () => stops.push(tab.id) };
    },
    send: (...args) => sent.push(args),
  });
  const sync = (visible = true) => graph.sync(a, visible, list);
  const cards = () => sent.filter(([type]) => type === 'overview').at(-1)[1];
  sync();
  return { graph, sync, cards, sent, starts, stops, rows, tabs };
}

test('overview groups parent conversations by open worktree, repository and host', () => {
  const { cards, rows, sync, sent, starts } = setup();
  const all = cards();
  assert.equal(all.length, 4);
  assert.equal(new Set(all.map(row => row.key)).size, 4);
  assert.equal(all.filter(row => row.sameRepo).length, 3);
  assert.equal(all.filter(row => row.current).length, 2);
  assert.equal(all[1].state, 'waiting');
  assert.equal(all[3].host, 'Debian');
  assert.equal(all[3].repo, 'app');
  assert.ok(all.every(row => !row.tab && !row.session));
  const count = sent.length;
  sync();
  assert.equal(sent.length, count);
  rows.c[0].state = 'done';
  sync();
  assert.equal(cards()[3].state, 'idle');
  assert.equal(cards()[3].key, all[3].key);
  assert.deepEqual(starts, []);
});

test('a detail survives Code and Harness but stops on Back or when its own worktree closes', async () => {
  const { graph, cards, rows, tabs, starts, stops, sync } = setup();
  const request = inspect(cards()[3].key);
  await graph.command(request);
  assert.equal(starts[0].tab, tabs[2]);
  assert.equal(starts[0].options.id, id);
  rows.a[0].state = 'done';
  rows.c[0].state = 'idle';
  sync();
  assert.deepEqual(stops, []);
  await graph.command({ type: 'stop' });
  await graph.command(request);
  sync(false);
  sync();
  await graph.command(request);
  starts[0].exit(true);
  assert.equal(starts.length, 2);
  assert.deepEqual(stops, ['c']);
  tabs.pop();
  sync(false);
  assert.deepEqual(stops, ['c', 'c']);
});

test('unavailable rows and changes during a download do not prevent opening another session', async () => {
  const { graph, cards, rows, tabs, starts, sync, sent } = setup();
  tabs[2].server = 'sleeping';
  rows.a[1].ephemeral = true;
  sync();
  assert.equal(cards()[3].available, false);
  assert.equal(cards()[1].saved, false);
  for (const key of ['other', cards()[1].key, cards()[3].key]) {
    await graph.command(inspect(key));
    assert.equal(sent.at(-1)[0], 'stopped');
  }
  const pending = graph.command(inspect(cards()[2].key));
  tabs[1] = { ...tabs[1] };
  await pending;
  assert.equal(starts.length, 0);
  await graph.command(inspect(cards()[0].key));
  starts[0].exit(true);
  assert.match(sent.at(-1)[1], /transcript/);
  await graph.command(inspect(cards()[2].key));
  assert.equal(starts[1].tab, tabs[1]);
});
