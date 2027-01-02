const assert = require('node:assert/strict');
const test = require('node:test');
const model = require('../src/sidebar/model');
const state = (extra = {}) => ({ repos: [], filter: '', repoUsed: {}, repoPrompted: {}, worktrees: new Map(), savedWorktrees: new Map(), expanded: new Set(), uncloned: [], ownersToggled: new Set(), ...extra, ...model.tabSnapshot(extra.tabs || []) });

test('groups wait for repository lookup and place non-git tabs in the nearest listed folder', () => {
  const view = state({ repos: [{ path: '/a', name: 'A', git: false }, { path: '/a/b', name: 'B', git: false }], tabs: [
    { id: 'unknown', folder: '/a/b/unknown' }, { id: 'inside', folder: '/a/b/c', repo: null },
    { id: 'outside', folder: '/elsewhere', repo: null }, { id: 'git', folder: '/owner/r-work', repo: '/owner/r' },
  ] });
  assert.equal(model.groupKeyOf(view, view.tabs[0]), undefined);
  assert.equal(model.groupKeyOf(view, view.tabs[1]), '/a/b');
  const groups = model.groups(view, 'Other');
  assert.deepEqual(groups.map((g) => [g.key, g.tabs.map((t) => t.id)]), [['/a', []], ['/a/b', ['inside']], ['/owner/r', ['git']], ['<other>', ['outside']]]);
  assert.equal(groups[2].owner, 'owner');
  assert.equal(groups[3].name, 'Other');
  assert.equal(model.isInside('C:\\Repo\\Sub\\', 'c:/repo'), true);
  assert.equal(model.isInside('/repo-copy', '/repo'), false);
});

test('sections order the groups under an owner by name, not by recent use, without mutating the catalog', () => {
  const repos = ['z', 'b', 'a', 'c'].map((name) => ({ name, path: `/${name}`, git: true }));
  const view = state({ repos, tabs: [{ id: 'z', folder: '/z', repo: '/z' }, { id: 'a', folder: '/a', repo: '/a' }, { id: 'out', folder: '/out', repo: null }], repoUsed: { '/c': 50 } });
  const sections = model.sections(view);
  // None of them has an owner: they share the row of those without one.
  assert.deepEqual(sections.open.map((o) => [o.key, o.owner, o.none]), [['<none>', 'Local', true]]);
  assert.deepEqual(sections.open[0].groups.map((g) => g.key), ['/a', '/z', '<other>']);
  assert.deepEqual(sections.other[0].groups.map((g) => g.key), ['/b', '/c']);
  assert.deepEqual(repos.map((r) => r.name), ['z', 'b', 'a', 'c']);
});

test('a repository\'s owner comes from its remote, else from its ghq folder, else it has none', () => {
  // ghq's layout: <root>/<host>/<owner>/<name>, in Windows, in WSL, and on mac.
  assert.deepEqual(model.ghqOwner('C:\\ghq\\github.com\\Acme\\tool'), { host: 'github.com', owner: 'Acme' });
  assert.deepEqual(model.ghqOwner('\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\GitHub.com\\acme\\api'), { host: 'github.com', owner: 'acme' });
  assert.deepEqual(model.ghqOwner('/Users/me/ghq/gitlab.example.com/team/app'), { host: 'gitlab.example.com', owner: 'team' });
  // A folder elsewhere is not taken for one: its grandparent is not named as a host is.
  assert.equal(model.ghqOwner('C:\\project\\novel-writing'), null);
  assert.equal(model.ghqOwner('C:\\Users\\me\\src\\novel-writing'), null);
  assert.equal(model.ghqOwner('/github.com/o/r'), null, 'no root above the host');

  assert.equal(model.ownerOf(state(), { git: false, path: '/ghq/example.com/team/notes' }), null);
  const novel = { path: 'C:\\project\\novel-writing', name: 'novel-writing', owner: 'project', git: true };
  const ghq = { path: 'C:\\ghq\\github.com\\acme\\tool', name: 'tool', owner: 'acme', git: true };
  const moved = { path: 'C:\\ghq\\github.com\\old\\renamed', name: 'renamed', owner: 'old', git: true };
  const local = { path: 'C:\\work\\scratch', name: 'scratch', owner: 'work', git: true };
  const view = state({
    repos: [novel, ghq, moved, local],
    remoteOwners: {
      'c:\\project\\novel-writing': { host: 'github.com', owner: 'sunsetoftanahlot' },
      // The remote wins over the folder: a repository moved to another owner since it was cloned.
      'c:\\ghq\\github.com\\old\\renamed': { host: 'github.com', owner: 'new' },
    },
  });
  assert.deepEqual(model.sections(view).other.map((o) => [o.key, o.groups.map((g) => g.name)]), [
    ['github.com/acme', ['tool']],
    ['github.com/new', ['renamed']],
    // Under its remote's owner, not "project".
    ['github.com/sunsetoftanahlot', ['novel-writing']],
    // Neither a remote's owner nor a ghq folder: last.
    ['<none>', ['scratch']],
  ]);
  const [, , , scratch] = model.groups(view);
  assert.equal(model.ownerKeyOf(view, scratch), '<none>');
  assert.equal(model.ownerOf(view, { other: true, key: '<other>', path: null }), null);
});

test('owners come as the repositories not cloned do: one\'s own accounts first, then the others by name', () => {
  const repo = (folder) => ({ path: folder, name: folder.split(/[\\/]/).pop(), git: true });
  const view = state({
    repos: [
      repo('C:\\ghq\\github.com\\zeta\\z1'), repo('C:\\ghq\\github.com\\Beta\\b1'), repo('C:\\ghq\\ghe.example.com\\me\\e1'),
      repo('C:\\ghq\\github.com\\me\\m2'), repo('C:\\ghq\\github.com\\me\\M1'), repo('C:\\ghq\\gitlab.com\\alpha\\a1'),
      repo('C:\\ghq\\github.com\\alpha\\a2'), repo('C:\\elsewhere\\x'), repo('C:\\ghq\\github.com\\org\\o1'),
    ],
    ownerTypes: { 'github.com/me': 'user', 'ghe.example.com/me': 'user', 'github.com/org': 'org' },
  });
  const owners = model.sections(view).other;
  assert.deepEqual(owners.map((o) => [o.key, o.type]), [
    // The accounts gh is signed in to, github.com first.
    ['github.com/me', 'user'],
    ['ghe.example.com/me', 'user'],
    // Then the others by name, organizations among them; one name on two hosts, github.com first.
    ['github.com/alpha', undefined],
    ['gitlab.com/alpha', undefined],
    ['github.com/beta', undefined],
    ['github.com/org', 'org'],
    ['github.com/zeta', undefined],
    ['<none>', undefined],
  ]);
  assert.deepEqual(owners[0].groups.map((g) => g.name), ['M1', 'm2'], 'by name, case aside');
  assert.equal(owners[4].owner, 'Beta', 'as its folder spells it');
});

test('an owner\'s repositories in Windows and in WSL share its row, and each section has its own rows', () => {
  const win = { path: 'C:\\ghq\\github.com\\acme\\tool', name: 'tool', git: true };
  const wsl = { path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\github.com\\acme\\api', name: 'api', git: true };
  const wslOpen = { path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\github.com\\acme\\web', name: 'web', git: true };
  const view = state({
    repos: [win, wsl, wslOpen],
    tabs: [{ id: 'web', folder: wslOpen.path, repo: wslOpen.path }],
    remoteOwners: { [win.path.toLowerCase()]: { host: 'github.com', owner: 'acme' } },
  });
  const { open, other } = model.sections(view);
  assert.deepEqual(other.map((o) => [o.key, o.groups.map((g) => g.name)]), [['github.com/acme', ['api', 'tool']]]);
  assert.deepEqual(open.map((o) => [o.key, o.groups.map((g) => g.name)]), [['github.com/acme', ['web']]]);
});

test('the filter matches owners, which then show all their repositories, and folded owners open up for matches', () => {
  const repo = (owner, name) => ({ path: `C:\\ghq\\ghe.example.com\\${owner}\\${name}`, name, git: true });
  const view = state({ repos: [repo('acme', 'tool'), repo('acme', 'api'), repo('other', 'toolbox'), repo('other', 'site')] });
  const shown = (filter, folded = new Set()) => {
    view.filter = filter;
    return model.shownOwnerGroups(view, model.sections(view).other, folded)
      .map(({ owner, groups, expanded }) => [owner.owner, groups.map(({ group }) => group.name), expanded]);
  };
  assert.deepEqual(shown(''), [['acme', ['api', 'tool'], true], ['other', ['site', 'toolbox'], true]]);
  assert.deepEqual(shown('', new Set(['ghe.example.com/acme'])), [['acme', ['api', 'tool'], false], ['other', ['site', 'toolbox'], true]]);
  // An owner's name shows all its repositories; the owner stays as it was.
  assert.deepEqual(shown('ACM', new Set(['ghe.example.com/acme'])), [['acme', ['api', 'tool'], false]]);
  // A repository's name shows it alone, and its owner opens up.
  assert.deepEqual(shown('tool', new Set(['ghe.example.com/acme'])), [['acme', ['tool'], true], ['other', ['toolbox'], true]]);
  // A host other than github.com matches too.
  assert.deepEqual(shown('ghe.example').map(([owner]) => owner), ['acme', 'other']);
  // The row of those without an owner is not matched by its own name.
  view.repos.push({ path: 'C:\\work\\scratch', name: 'scratch', git: true });
  view.filter = 'no owner';
  assert.deepEqual(model.shownOwnerGroups(view, model.sections(view, 'Other', 'Local').other, new Set()), []);
});

test('groups expand when a tab first opens in them and collapse when their last tab closes', () => {
  const keys = (set) => [...set].sort();
  // The first time, the groups without a tab collapse, even those the last run left expanded.
  let expanded = model.followOpenTabs(new Set(['/old', '/open']), null, new Set(['/open', '/new']));
  assert.deepEqual(keys(expanded), ['/new', '/open']);
  // One collapsed by hand while open stays collapsed; one expanded by hand without a tab stays expanded.
  expanded.delete('/open');
  expanded.add('/browsed');
  expanded = model.followOpenTabs(expanded, new Set(['/open', '/new']), new Set(['/open', '/new']));
  assert.deepEqual(keys(expanded), ['/browsed', '/new']);
  // The last tab of '/new' closes and a tab opens in '/other'.
  const before = new Set(expanded);
  expanded = model.followOpenTabs(expanded, new Set(['/open', '/new']), new Set(['/open', '/other']));
  assert.deepEqual(keys(expanded), ['/browsed', '/other']);
  assert.deepEqual(keys(before), ['/browsed', '/new'], 'the given set is not changed');
});

test('a folder lookup preserves first matches, saved ordering and paths outside Git', () => {
  const repo = '\\\\wsl.localhost\\Ubuntu\\home\\me\\Project';
  const linked = repo + '-topic';
  const extra = repo + '-extra';
  const tabs = [
    { id: 'first', repo, folder: linked.toUpperCase(), branch: 'live' },
    { id: 'second', repo, folder: linked, branch: 'older' },
    { id: 'extra', repo, folder: extra },
    { id: 'loose', repo: null, folder: '/Loose' },
    { id: 'nested', repo: null, folder: '/loose/nested' },
  ];
  const saved = [{ path: repo, main: true }, { path: linked, branch: 'saved' }];
  const view = state({ tabs, repos: [{ git: false, path: '/loose' }], savedWorktrees: new Map([[model.keyOf(repo), saved]]) });
  const rows = () => model.groups(view).flatMap((group) => model.foldersOf(view, group))
    .map((row) => [row.path, row.tab?.id]);
  assert.deepEqual(rows(), [
    ['/loose', 'loose'], ['/loose/nested', 'nested'], [repo, undefined], [linked, 'first'], [extra, 'extra'],
  ]);
  Object.assign(view, model.tabSnapshot(tabs.slice(1)));
  assert.deepEqual(rows().slice(-3), [[repo, undefined], [linked, 'second'], [extra, 'extra']]);
  Object.assign(view, model.tabSnapshot([tabs[2]]));
  assert.deepEqual(rows().slice(-3), [[repo, undefined], [linked, undefined], [extra, 'extra']]);
});

test('folder rows merge saved or live worktrees with open tabs and use the live branch', () => {
  const view = state({ tabs: [{ id: 'main', folder: '/repo', repo: '/repo', branch: 'new' }, { id: 'added', folder: '/repo-new', repo: '/repo', branch: 'topic' }], savedWorktrees: new Map([['/repo', [{ path: '/repo', branch: 'old', main: true }]]]) });
  const group = model.groups(view)[0];
  let rows = model.foldersOf(view, group);
  assert.equal(rows.length, 2);
  assert.equal(model.branchOf(rows[0]), 'new');
  assert.equal(model.folderName(rows[0]), 'primary');
  assert.equal(model.folderName(rows[1]), 'new');
  view.worktrees.set('/repo', { items: [{ path: '/repo-live', branch: 'live' }] });
  rows = model.foldersOf(view, group);
  assert.deepEqual(rows.map((r) => r.path), ['/repo-live', '/repo', '/repo-new']);
});

test('filters show matching conversations and owners while retaining row metadata', () => {
  const view = state({ filter: 'needle', tabs: [{ id: 'tab', repo: '/repo', folder: '/repo', conversations: [{ title: 'Needle result', prompt: 'prompt' }, { title: 'Hidden' }] }], uncloned: [{ key: 'org', owner: 'Org', host: 'github.com', type: 'org', repos: [{ name: 'One', description: 'needle description' }, { name: 'Two' }] }] });
  const shown = model.shownGroups(view, model.groups(view));
  assert.equal(shown[0].expanded, true);
  assert.equal(shown[0].entries[0].conversations.length, 1);
  assert.equal(model.shownOwners(view)[0].repos.length, 1);
  assert.equal(model.shownOwners(view)[0].expanded, true);
  assert.equal(model.badgeOf({ server: 'starting', agent: 'working' }), 'starting');
  assert.equal(model.badgeOf({ server: 'running', pendingReveal: 'thread', agent: 'idle' }), 'idle');
  assert.equal(model.badgeOf({ server: 'running', agent: 'done', unread: false }), 'idle');
  assert.equal(model.conversationBadge({ state: 'done', unread: true }), 'done');
});

test('sections sort names as Japanese, ignoring case and width, and keep each group\'s tabs in order', () => {
  const names = ['beta', 'Alpha', 'ｇａｍｍａ', 'あいう', 'アイウエ', 'alpha2', 'Delta', '漢字'];
  const view = state({
    repos: names.map((name) => ({ path: `/r/${name}`, name, git: true })),
    tabs: [{ id: 't2', folder: '/r/beta-2', repo: '/r/beta' }, { id: 't1', folder: '/r/beta-1', repo: '/r/beta' }],
  });
  const { open, other } = model.sections(view);
  assert.deepEqual(open.flatMap((owner) => owner.groups).map((group) => group.tabs.map((tab) => tab.id)), [['t2', 't1']]);
  const expected = names.filter((name) => name !== 'beta').sort((a, b) => a.localeCompare(b, 'ja', { sensitivity: 'base' }));
  assert.deepEqual(other.flatMap((owner) => owner.groups).map((group) => group.name), expected);
});

test('subagents follow their parent one level in, and orphans stay at the top', () => {
  const rows = [
    { id: 'a', threadId: 'a' }, { id: 'b', threadId: 'b' },
    { id: 'a1', threadId: 'a1', subagent: true, parentThreadId: 'a' },
    { id: 'a1x', threadId: 'a1x', subagent: true, parentThreadId: 'a1' },
    { id: 'orphan', threadId: 'orphan', subagent: true, parentThreadId: 'gone' },
    { id: 'p', threadId: 'p', subagent: true, parentThreadId: 'q' }, { id: 'q', threadId: 'q', subagent: true, parentThreadId: 'p' },
  ];
  assert.deepEqual(model.nestConversations(rows).map(({ conversation, depth }) => `${conversation.id}:${depth}`),
    ['a:0', 'a1:1', 'a1x:2', 'b:0', 'orphan:0', 'p:0', 'q:1']);
  assert.equal(model.conversationName({ subagent: true, agentPath: '/root/review_docs' }), 'review_docs');

  assert.equal(model.conversationName({ subagent: true, savedLabel: 'Antigravity · 12345678' }), 'Antigravity · 12345678');

  // Count descendants for their root only. Orphaned and cyclic families have no Projects row.
  const folder = { path: '/repo', tab: { conversations: rows } };
  assert.deepEqual(model.shownFolder(state(), folder, false).conversations, [
    { conversation: rows[0], childCount: 2 }, { conversation: rows[1], childCount: 0 },
  ]);
});

test('the picker lists each project with sessions once across worktrees and keeps plain folders separate', () => {
  const view = state({
    repos: [{ name: 'app', path: '/R/app', git: true }, { name: 'notes', path: '/notes', git: false }],
    tabs: [
      { folder: '/R/app-fix', repo: '/r/app', conversations: [{ state: 'idle' }] },
      { folder: '/R/app-test', repo: '/R/app', conversations: [{ state: 'working' }] },
      { folder: '/notes/drafts', repo: null, conversations: [{ state: 'idle' }] },
      { folder: '/chat', repo: null, conversations: [{ state: 'done' }] },
      { folder: '/empty', repo: null, conversations: [] },
    ],
    repoPrompted: { '/r/app': 20, '/notes/drafts': 10, '/empty': 7 * 86400000 },
    repoUsed: { '/notes/drafts': 100 },
  });
  const { withSessions, recent, other } = model.projectChoices(view, 8 * 86400000);
  assert.deepEqual(withSessions.map((p) => p.path), ['/R/app', '/notes/drafts', '/chat']);
  assert.deepEqual(recent.map((p) => p.path), ['/empty']);
  assert.deepEqual(other.map((p) => p.path), ['/notes']);
});

test('the picker includes exactly seven days of prompts and tab use and ignores older prompts when sorting', () => {
  const now = Date.UTC(2026, 11, 25, 18);
  const cutoff = now - 7 * 86400000;
  const repos = ['old', 'opened', 'used', 'prompted', 'expired', 'alpha'].map((name) => ({ name, path: `/${name}`, git: true }));
  const view = state({ repos,
    repoPrompted: { '/prompted': cutoff, '/expired': cutoff - 1, '/used': cutoff - 1 },
    repoUsed: { '/used': cutoff, '/old': cutoff - 1, '/opened': now },
  });
  const { recent, other } = model.projectChoices(view, now);
  assert.deepEqual(recent.map((p) => p.name), ['prompted', 'opened', 'used']);
  assert.deepEqual(other.map((p) => p.name), ['alpha', 'expired', 'old']);
});

test('the picker lists prompted projects newest first, then only used ones, then the rest by name', () => {
  const repos = ['zeta', 'beta', 'alpha', 'old', 'new', 'opened', 'closed'].map((name) => ({ name, path: `/R/${name}`, git: true }));
  const view = state({ repos, tabs: [{ id: 'z', folder: '/R/zeta', repo: '/R/zeta' }, { id: 'n', folder: '/notes', repo: null }],
    repoPrompted: { '/r/old': 10, '/r/new': 20 }, repoUsed: { '/r/old': 900, '/r/closed': 100, '/r/opened': 200, '/notes': 150 } });
  const { recent, other } = model.projectChoices(view, 7 * 86400000);
  assert.deepEqual(recent.map((p) => p.name), ['new', 'old', 'opened', 'notes', 'closed']);
  assert.deepEqual(recent[3], { name: 'notes', path: '/notes', kind: 'folder' });
  // An open tab alone does not put a project above the others.
  assert.deepEqual(other.map((p) => [p.name, p.kind]), [['alpha', 'repo'], ['beta', 'repo'], ['zeta', 'repo']]);
});

// A repository with its main worktree open, and conversations there that work elsewhere.
function placing(conversations, { tabs = [], filter = '' } = {}) {
  const main = { id: 'main', folder: '/src/repo', repo: '/src/repo', branch: 'main', server: 'running', agent: 'waiting', conversations };
  const view = state({
    repos: [{ path: '/src/repo', name: 'repo', git: true }], tabs: [main, ...tabs], filter,
    worktrees: new Map([['/src/repo', { items: [
      { path: '/src/repo', branch: 'main', main: true }, { path: '/src/repo-one', branch: 'one' },
      { path: '/src/repo/.claude/worktrees/two', branch: 'two' },
    ] }]]),
  });
  const [{ entries }] = model.shownGroups(view, model.groups(view));
  return { view, main, rows: Object.fromEntries(entries.map((entry) => [entry.folder.branch,
    [entry.badge, ...entry.conversations.map(({ conversation, tab }) => `${conversation.id}@${tab.id}`)]])) };
}
const row = (id, state, workFolders, extra = {}) => ({ id, state, unread: true, workFolders, ...extra });

test('a conversation returns to main when its newest linked worktree disappears', () => {
  const { rows } = placing([
    row('nested', 'waiting', ['/SRC/repo', '/SRC/repo/.claude/worktrees/two', '/src/repo-one']),
    row('finished', 'done', ['/src/repo-removed', '/src/repo-one', '/src/repo']),
    // Another repository, and main itself, leave it where it was opened.
    row('other', 'idle', ['/src/other', '/src/repo', '/src/repo-one']),
  ]);
  assert.deepEqual(rows, {
    main: ['done', 'finished@main', 'other@main'], one: ['closed'], two: ['waiting', 'nested@main'],
  });
});

test('a conversation opened in a linked worktree stays there, and its own come before visiting ones', () => {
  const tab = { id: 'one', folder: '/src/repo-one', repo: '/src/repo', server: 'running',
    conversations: [row('own', 'idle', ['/src/repo/.claude/worktrees/two'])] };
  const { rows } = placing([row('visitor', 'working', ['/src/repo-one'])], { tabs: [tab] });
  assert.deepEqual(rows.one, ['working', 'own@one', 'visitor@main']);
  assert.deepEqual(rows.two, ['closed']);
});

test('a closed worktree keeps its ring while its visitors are idle, and only a more urgent visitor hides a tab\'s server state', () => {
  assert.deepEqual(placing([row('a', 'idle', ['/src/repo-one'])]).rows.one, ['closed', 'a@main']);
  for (const server of ['sleeping', 'stopped', 'starting']) {
    const tab = { id: 'one', folder: '/src/repo-one', repo: '/src/repo', server, conversations: [] };
    assert.equal(placing([row('a', 'idle', ['/src/repo-one'])], { tabs: [tab] }).rows.one[0], server);
    assert.equal(placing([row('a', 'waiting', ['/src/repo-one'])], { tabs: [tab] }).rows.one[0], 'waiting');
  }
});

test('a visiting conversation that matches the filter brings up the worktree it is listed under', () => {
  const { rows } = placing([row('a', 'idle', ['/src/repo-one'], { title: 'Needle' }), row('b', 'working', undefined, { title: 'Hay' })], { filter: 'needle' });
  assert.deepEqual(rows, { one: ['closed', 'a@main'] });
});

test('a Sessions card names the branch of the worktree its conversation is listed under', () => {
  const { view, main } = placing([row('a', 'idle', ['/src/repo-one']), row('b', 'idle', ['/src/other'])]);
  const cards = model.sessionCards(view.tabs, undefined, model.placement(view));
  assert.deepEqual(cards.map((card) => [card.branch, card.search.includes(card.branch), card.tab]),
    [['one', true, main], ['main', true, main]]);
});

test('a conversation is found by its pull requests, in Projects and in Sessions', () => {
  const pulls = [{ number: 12, name: 'tools', title: 'Needle' }, { number: 48, name: null, title: '' }];
  for (const filter of ['tools#12', '#48', 'needle']) {
    const { view, rows } = placing([row('a', 'idle', undefined, { title: 'Linked', pulls }), row('b', 'idle', undefined, { title: 'Hay' })], { filter });
    assert.deepEqual(rows.main.slice(1), ['a@main'], filter);
    const [linked, hay] = model.sessionCards(view.tabs).map((card) => card.search.some((text) => text?.toLowerCase().includes(filter)));
    assert.deepEqual([linked, hay], [true, false]);
  }
});

test('a child cannot join a different agent with the same thread ID', () => {
  const rows = [
    { agent: 'codex', threadId: 'root' },
    { agent: 'antigravity', threadId: 'child', subagent: true, parentThreadId: 'root' },
  ];
  assert.deepEqual(model.nestConversations(rows).map(row => row.depth), [0, 0]);
});

test('only listed worktrees can host chats from main, even while their tabs are open', () => {
  const root = '/src/repo';
  const gone = '/src/repo-one';
  const chat = row('chat', 'working', [gone]);
  const { view, main } = placing([chat]);
  const tab = { id: 'old', folder: gone, repo: root, branch: 'old', server: 'sleeping' };
  Object.assign(view, model.tabSnapshot([main, tab]));
  const items = view.worktrees.get(root).items;
  const branch = () => model.sessionCards(view.tabs, undefined, model.placement(view))[0].branch;
  assert.equal(branch(), 'old');
  items[1].missing = true;
  assert.equal(branch(), 'main');
  Object.assign(view, model.tabSnapshot([main]));
  assert(!model.foldersOf(view, model.groups(view)[0]).some((folder) => folder.path === gone));
  items.splice(1, 1);
  Object.assign(view, model.tabSnapshot([main, tab]));
  assert.equal(branch(), 'main');
});
