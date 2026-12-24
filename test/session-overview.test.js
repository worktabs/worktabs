const assert = require('node:assert/strict');
const test = require('node:test');
const { sessionOverview } = require('../src/window/session-overview');
const { createVisualizer } = require('../src/window/visualizer');

const id = '019aaaaa-0000-0000-0000-123456789012';
const reveal = (key) => ({ type: 'reveal', key });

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
  const opened = [];
  const graph = createVisualizer({
    revealSession: (tab, row) => opened.push([tab, row]),
    send: (...args) => sent.push(args),
  });
  const sync = (visible = true) => graph.sync(a, visible, list);
  const cards = () => sent.filter(([type]) => type === 'overview').at(-1)[1];
  sync();
  return { graph, sync, cards, sent, opened, rows, tabs };
}

test('overview groups parent conversations by open worktree, repository and host', () => {
  const { cards, rows, sync, sent, opened } = setup();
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
  assert.deepEqual(opened, []);
});

test('Open tabs includes folders outside Git without treating them as the current repository', () => {
  const { cards, sync, tabs, rows } = setup();
  tabs.push({ id: 'folder', folder: '/some/examples', name: 'examples', server: 'running' });
  rows.folder = [{ id, state: 'working' }];
  sync();
  const card = cards().at(-1);
  assert.equal(card.repo, 'examples');
  assert.equal(card.branch, '');
  assert.equal(card.sameRepo, false);
  assert.equal(card.current, false);
});

test('Activity uses the same store IDs as the sidebar across worktrees, WSL and suspended tabs', async () => {
  const { graph, cards, rows, tabs, opened, sync } = setup();
  tabs[1].server = 'sleeping';
  rows.c.push({ id: 'second', agent: 'codex', threadId: id, state: 'idle' });
  sync();
  for (const card of cards()) await graph.command(reveal(card.key));
  assert.deepEqual(opened, [['a', id], ['a', 'codex-row'], ['b', id], ['c', id], ['c', 'second']]);
});

test('unavailable, stale and hidden cards cannot activate a tab', async () => {
  const { graph, cards, rows, tabs, opened, sync, sent } = setup();
  tabs[2].server = 'error';
  rows.a[1].ephemeral = true;
  sync();
  assert.equal(cards()[3].available, false);
  assert.equal(cards()[1].saved, false);
  rows.b.length = 0;
  for (const key of ['other', ...cards().slice(1).map(c => c.key)]) {
    await graph.command(reveal(key));
    assert.equal(sent.at(-1)[0], 'stopped');
  }
  sync(false);
  await graph.command(reveal(cards()[0].key));
  assert.deepEqual(opened, []);
});

test('Activity names a subagent as the sidebar does: nickname, title, role, then agent path', () => {
  const tab = { id: 'a', repo: '/repo', folder: '/repo', branch: 'main', server: 'running' };
  const timeline = { spans: [], completedAt: null };
  const child = (threadId, extra) => ({ id: threadId, agent: 'codex', threadId, subagent: true, parentThreadId: 'parent',
    state: 'working', timeline, prompt: 'private', ...extra });
  const rows = [{ id: 'parent', agent: 'codex', threadId: 'parent', state: 'working', timeline },
    child('nick', { agentNickname: 'Laplace', title: 'Title', agentRole: 'explorer', agentPath: '/root/first_look' }),
    child('title', { title: 'Title', agentRole: 'explorer', agentPath: '/root/first_look' }),
    child('role', { agentRole: 'explorer', agentPath: '/root/first_look' }),
    child('path', { agentPath: '/root/first_look' }),
    child('none', {})];
  const [{ card }] = sessionOverview(tab, [tab], () => rows);
  // An empty name leaves Activity its generic label; the prompt is never shown.
  assert.deepEqual(card.children.map((c) => c.name), ['Laplace', 'Title', 'explorer', 'first_look', '']);
});
