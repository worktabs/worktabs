const assert = require('node:assert/strict');
const test = require('node:test');
const { createTabPair } = require('../src/tabs/tab-pair');

const REPO = 'C:\\src\\repo';
const ONE = 'C:\\src\\repo-one';
const TWO = 'C:\\src\\repo-two';
const idOf = (folder) => folder.toLowerCase();

// The main worktree's tab in front, with a conversation in each worktree and one in neither.
function setup({ repo = REPO, folders = [ONE, TWO], view = 'code', gone = [] } = {}) {
  const tabs = new Map();
  const all = { view, active: null, showing: [], changes: [], started: [], time: 1 };
  const worktrees = new Map([[repo.toLowerCase(), [{ path: repo, main: true }, ...folders.map((path) => ({ path, main: false }))]]]);
  const conversations = [
    { id: 'one', agent: 'claude', workFolders: [repo, folders[0]] },
    { id: 'two', agent: 'claude', workFolders: [folders[1]] },
    { id: 'main', agent: 'claude' },
    { id: 'parent', threadId: 'p', agent: 'codex', workFolders: [folders[1]] },
    { id: 'child', threadId: 'c', parentThreadId: 'p', subagent: true, agent: 'codex' },
  ];
  const add = (folder) => tabs.set(idOf(folder), { id: idOf(folder), folder, repo, server: 'running' });
  const pair = createTabPair({
    tabs, activeId: () => all.active, view: () => all.view, idOf, worktrees: () => worktrees, present: (folder) => !gone.includes(folder),
    rows: (tab) => (tab.folder === repo ? conversations : []), shownIds: () => all.showing,
    open: add, start: (tab) => all.started.push(tab.id), changed: (list) => all.changes.push(list.map((tab) => tab.id)), now: () => all.time,
  });
  add(repo);
  const activate = (folder) => {
    all.active = idOf(folder);
    pair.activated(tabs.get(all.active));
  };
  const reveal = (id) => {
    pair.expect(idOf(repo), id);
    activate(repo);
  };
  const press = (next) => {
    pair.press();
    all.view = next;
    pair.update();
  };
  const close = (folder) => {
    const tab = tabs.get(idOf(folder));
    tabs.delete(tab.id);
    pair.closed(tab);
  };
  activate(repo);
  const shown = () => { const both = pair.shown(); return both && [both.chat.folder, both.code.folder]; };
  return { ...all, all, pair, tabs, worktrees, conversations, activate, reveal, press, close, shown, tab: (folder) => tabs.get(idOf(folder)) };
}

test('a conversation shows its chat beside the worktree it is listed under, and one listed in its own tab shows it whole', () => {
  const { reveal, shown, pair, tab, all } = setup();
  reveal('one');
  assert.deepEqual(shown(), [REPO, ONE]);
  assert.deepEqual([pair.roleOf(tab(REPO)), pair.roleOf(tab(ONE))], ['chat', 'code']);
  assert.deepEqual([pair.inFront(tab(REPO)), pair.inFront(tab(ONE)), pair.code().folder, pair.folder()], [true, true, ONE, ONE]);
  assert.deepEqual(all.changes, [[idOf(REPO), idOf(ONE)]]);
  reveal('main');
  assert.equal(shown(), null);
  assert.deepEqual([pair.inFront(tab(ONE)), pair.code().folder, pair.folder()], [false, REPO, null]);
});

test('the same conversation again changes nothing, and another one moves the code only', () => {
  const { reveal, shown, all } = setup();
  reveal('one');
  reveal('one');
  assert.equal(all.changes.length, 1);
  reveal('two');
  assert.deepEqual(shown(), [REPO, TWO]);
  assert.deepEqual(all.changes[1], [idOf(REPO), idOf(ONE), idOf(TWO)]);
});

test('a subagent is shown beside the worktree of its parent', () => {
  const { reveal, shown } = setup();
  reveal('child');
  assert.deepEqual(shown(), [REPO, TWO]);
});

test('in Chat the worktree keeps its row, and its tab opens and starts only once Code or Review needs it', () => {
  const { reveal, press, shown, tabs, pair, tab, all } = setup({ view: 'chat' });
  reveal('one');
  assert.deepEqual([shown(), tabs.size, pair.folder(), pair.code()], [null, 1, ONE, undefined]);
  press('review');
  assert.deepEqual(shown(), [REPO, ONE]);
  press('chat');
  assert.deepEqual([shown(), pair.folder(), pair.code().folder], [null, ONE, ONE]);
  tab(ONE).server = 'sleeping';
  assert.deepEqual(all.started, []);
  press('code');
  assert.deepEqual(all.started, [idOf(ONE)]);
});

test('a tab that comes to the front any other way shows whole', () => {
  const { reveal, activate, shown, all, pair, tab } = setup();
  reveal('one');
  all.time = 50;
  activate(ONE);
  assert.deepEqual([shown(), pair.roleOf(tab(ONE)), tab(ONE).lastUsed], [null, null, 50]);
  reveal('one');
  activate(REPO);
  assert.equal(shown(), null);
});

test('a press finds the worktree the agent made meanwhile, only when one conversation shows', () => {
  const { conversations, press, shown, all, worktrees } = setup();
  const row = conversations.find(({ id }) => id === 'main');
  all.showing = ['main'];
  press('code');
  assert.equal(shown(), null);
  const made = 'C:\\src\\repo-made';
  worktrees.get(REPO.toLowerCase()).push({ path: made, main: false });
  row.workFolders = [made];
  all.showing = ['main', 'two'];
  press('code');
  assert.equal(shown(), null);
  all.showing = ['main'];
  press('code');
  assert.deepEqual(shown(), [REPO, made]);
  // The person has gone to another conversation in the chat itself.
  row.workFolders = [];
  press('review');
  assert.equal(shown(), null);
});

test('closing either tab, or a chat that cannot stand alone, ends the pair until the next press', () => {
  for (const finish of [({ close }) => close(ONE), ({ pair, tab }) => pair.notAlone(tab(REPO))]) {
    const all = setup();
    all.reveal('one');
    finish(all);
    assert.deepEqual([all.shown(), all.pair.folder()], [null, null]);
    all.all.showing = ['one'];
    all.press('code');
    assert.deepEqual(all.shown(), [REPO, ONE]);
  }
  const { reveal, close, shown, pair } = setup();
  reveal('one');
  close(REPO);
  assert.deepEqual([shown(), pair.folder()], [null, null]);
});

test('a worktree whose folder is gone and an SSH tab never pair', () => {
  const missing = setup({ gone: [ONE] });
  missing.reveal('one');
  assert.equal(missing.shown(), null);
  const removed = setup();
  removed.conversations[0].workFolders = [ONE, TWO];
  removed.worktrees.get(REPO.toLowerCase()).splice(1, 1);
  removed.reveal('one');
  assert.equal(removed.pair.code().folder, REPO);
  const ssh = setup({ repo: 'ssh://box/src/repo', folders: ['ssh://box/src/repo-one', 'ssh://box/src/repo-two'] });
  ssh.reveal('one');
  assert.equal(ssh.shown(), null);
});

test('the changes of a conversation are those of its worktree while that is open', () => {
  const { pair, tab, reveal } = setup();
  assert.equal(pair.worksIn(tab(REPO), 'one').folder, REPO);
  reveal('one');
  assert.equal(pair.worksIn(tab(REPO), 'one').folder, ONE);
  assert.equal(pair.worksIn(tab(REPO), 'main').folder, REPO);
});

test('refresh releases deleted code without closing its tab or pairing it again', () => {
  for (const removed of [true, false]) {
    const { reveal, pair, worktrees, tab, shown } = setup();
    reveal('one');
    const list = worktrees.get(REPO.toLowerCase());
    pair.refreshed('/other', []);
    assert.deepEqual(shown(), [REPO, ONE]);
    if (removed) list.splice(1, 1);
    else list[1].missing = true;
    pair.refreshed(REPO, list);
    assert.equal(pair.folder(), null);
    assert.equal(pair.code(), tab(REPO));
    assert.ok(tab(ONE));
    reveal('one');
    assert.equal(shown(), null);
  }
});

test('refresh in Chat releases a removed worktree even before its editor is opened', () => {
  const { reveal, pair, worktrees, tab, tabs } = setup({ view: 'chat' });
  reveal('one');
  const list = worktrees.get(REPO.toLowerCase());
  list.splice(1, 1);
  pair.refreshed(REPO, list);
  assert.equal(pair.folder(), null);
  assert.equal(pair.code(), tab(REPO));
  assert.equal(tabs.size, 1);
});
