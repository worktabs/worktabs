const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { RepositoryService } = require('../src/repos/repository-service');
const { repoCatalog } = require('../src/repos/repo-catalog');

function deferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
const folder = (name) => path.resolve('test-repos', name);
const repo = (name) => ({ path: folder(name), git: true, sources: ['config'] });
const remote = (url) => ({ provider: 'github', url, visibility: 'private', current: null });

function setup(saved = null, overrides = {}) {
  const messages = [], writes = [], logs = [];
  const config = { unclonedRepos: false, repoSources: [], repos: [], hiddenGithubOwners: [] };
  const deps = {
    config: () => config, tabs: () => new Map(),
    catalog: async () => ({ repos: [], ghq: [], problems: [] }),
    remotes: async () => new Map(), visibility: async () => new Map(),
    hosts: async () => ['github.com'], owned: async () => [], pulls: async () => [],
    running: async () => new Set(), now: () => 1234,
    write: (cache) => writes.push(JSON.parse(JSON.stringify(cache))), log: (line) => logs.push(line),
    changed: () => messages.push(service.message()), ...overrides,
  };
  const service = new RepositoryService(deps, saved);
  return { service, deps, messages, writes, logs, config };
}
const cache = (repos, remotes = {}) => ({ repos, remotes, worktrees: {}, owned: [] });

test('older WSL sessions recover exact primary and linked paths from the catalog in the same distribution', () => {
  const primary = path.win32.join('\\\\wsl.localhost\\Ubuntu', 'home', 'me', 'Project');
  const linked = primary + '-topic';
  const other = primary.replace('Ubuntu', 'Debian');
  const saved = cache([{ path: primary, git: true }, { path: primary + '-svn', git: false }]);
  saved.worktrees[primary.toLowerCase()] = [{ path: linked }, { path: other }];
  const { service } = setup(saved);
  assert.equal(service.restoredWslRepo(primary, undefined), primary);
  assert.equal(service.restoredWslRepo(linked, other), primary);
  assert.equal(service.restoredWslRepo(linked, linked), linked);
  assert.equal(service.restoredWslRepo(other, primary), undefined);
  assert.equal(service.restoredWslRepo(primary + '-svn', {}), undefined);
  assert.equal(service.restoredWslRepo(path.win32.join(primary, 'nested'), null), undefined);
  assert.equal(service.restoredWslRepo(primary.replace('Project', 'project'), undefined), undefined);
  assert.equal(service.restoredWslRepo(folder('local'), primary), undefined);
});

test('active tabs outside the catalog can open GitHub without persisting stale lookups', async () => {
  const first = deferred();
  const a = folder('a'), b = folder('b');
  const known = remote('https://github.com/me/known');
  const other = remote('https://github.com/me/b');
  const reads = [];
  const { service, writes, messages } = setup(cache([repo('known')], { [folder('known').toLowerCase()]: known }), {
    remotes: async ([path]) => {
      reads.push(path);
      return path === a ? first.promise : new Map([[b, other]]);
    },
  });
  assert.equal(service.remoteForTab(folder('known')), known);
  assert.equal(service.remoteForTab(a), undefined);
  assert.equal(service.remoteForTab(a), undefined);
  assert.equal(service.remoteForTab(b), undefined);
  await flush();
  first.resolve(new Map([[a, known]]));
  await flush();
  assert.equal(service.remoteForTab(b), other);
  assert.deepEqual(reads, [a, b]);
  assert.equal(messages.length, 1);
  assert.equal(writes.length, 0);
  service.invalidateRemotes();
  assert.equal(service.remoteForTab(b), undefined);
});

test('the same active tab retries a missing or rejected remote read after a short wait', async () => {
  const path = folder('outside');
  const found = remote('https://github.com/me/outside');
  let now = 0;
  let reads = 0;
  const { service, messages, logs } = setup(null, {
    now: () => now,
    remotes: async () => {
      reads++;
      if (reads === 1) return new Map();
      if (reads === 2) throw new Error('offline');
      return new Map([[path, found]]);
    },
  });
  for (const attempt of [1, 2]) {
    assert.equal(service.remoteForTab(path), undefined);
    await flush();
    assert.equal(service.remoteForTab(path), undefined);
    assert.equal(reads, attempt);
    assert.equal(messages.length, 0);
    now += 15000;
  }
  assert.equal(service.remoteForTab(path), undefined);
  await flush();
  assert.equal(service.remoteForTab(path), found);
  assert.equal(reads, 3);
  assert.equal(messages.length, 1);
  assert.deepEqual(logs, ['remote: offline']);
});

test('catalog refreshes coalesce and explicit requests during a read schedule one follow-up', async () => {
  const first = deferred(), second = deferred();
  let reads = 0;
  const { service, messages } = setup(null, { catalog: () => ++reads === 1 ? first.promise : second.promise });
  const pending = service.refresh();
  assert.equal(service.refresh(), pending);
  assert.equal(service.refresh({ again: true }), pending);
  assert.equal(service.refresh({ again: true }), pending);
  assert.equal(reads, 1);
  first.resolve({ repos: [repo('a')], problems: [], ghq: [] });
  await pending;
  assert.equal(reads, 2);
  second.resolve({ repos: [repo('b')], problems: [], ghq: [] });
  await service.catalogRead;
  await flush();
  assert.deepEqual(service.list, [repo('b')]);
  assert.ok(messages.some((message) => message.reading));
  assert.ok(messages.every((message, i) => !i || message.seq > messages[i - 1].seq));
});

test('a clone added during an older catalog read appears immediately and survives that reply', async () => {
  const first = deferred(), second = deferred();
  let reads = 0;
  const { service, messages } = setup(null, { catalog: () => ++reads === 1 ? first.promise : second.promise });
  const pending = service.refresh();
  service.add(folder('clone'), 'config', remote('https://github.com/me/clone'));
  assert.ok(messages.at(-1).repos.some((repo) => repo.path === folder('clone')));
  first.resolve({ repos: [], problems: [], ghq: [] });
  await pending;
  assert.ok(service.list.some((repo) => repo.path === folder('clone')));
  assert.equal(service.remotes.get(folder('clone').toLowerCase()).provider, 'github');
  second.resolve({ repos: service.list, problems: [], ghq: [] });
  await service.catalogRead;
});

test('failed catalog sources retain prior entries; a successful empty read clears and prunes them', async () => {
  const saved = cache([{ path: folder('a'), git: true, sources: ['ghq'] }], { [folder('a').toLowerCase()]: remote('https://github.com/me/a') });
  saved.worktrees[folder('a').toLowerCase()] = [{ path: folder('a') }];
  let fails = true;
  const { service, config } = setup(saved, { catalog: (settings, previous) => repoCatalog(settings, previous, {
    platform: 'linux',
    ghq: async () => { if (fails) throw new Error('offline'); return { ghq: true, repos: [] }; },
  }) });
  config.repoSources = ['ghq'];
  await service.refresh();
  assert.equal(service.list.length, 1);
  fails = false;
  await service.refresh();
  await flush();
  assert.deepEqual(service.list, []);
  assert.equal(service.remotes.size, 0);
  assert.equal(service.worktrees.size, 0);
});

test('cache writes deduplicate and preserve worktrees read in this run outside the listed catalog', () => {
  const { service, writes } = setup(cache([repo('a')]));
  service.remember(folder('other'), []);
  assert.equal(writes.length, 0);
  service.flush();
  assert.equal(writes.length, 1);
  service.save();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].worktrees[folder('other').toLowerCase()], []);
});

test('a burst keeps current worktrees in memory and saves the latest lists once without moving the deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, writes } = setup(cache([repo('a'), repo('b')]));
  const a = folder('a'), b = folder('b');
  const latest = [{ path: a, branch: 'latest' }];
  service.remember(a, []);
  assert.deepEqual(service.worktrees.get(a.toLowerCase()), []);
  t.mock.timers.tick(90);
  service.remember(b, []);
  service.remember(a, latest);
  assert.equal(service.worktrees.get(a.toLowerCase()), latest);
  assert.deepEqual(writes, []);
  t.mock.timers.tick(10);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].worktrees, { [a.toLowerCase()]: latest, [b.toLowerCase()]: [] });
  service.remember(a, [{ ...latest[0] }]);
  service.remember(b, []);
  t.mock.timers.tick(100);
  service.flush();
  assert.equal(writes.length, 1);
});

test('a slow WSL catalog keeps completed lists available and a later metadata save includes pending worktrees', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = deferred();
  const a = repo('a');
  const wsl = { ...repo('wsl'), path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo' };
  const url = 'https://github.com/me/a';
  const owned = [{ host: 'github.com', owner: 'me', name: 'a', url }];
  const { service, config, writes } = setup(cache([a, wsl]), {
    catalog: () => slow.promise,
    remotes: async () => new Map([[a.path, remote(url)]]),
    owned: async () => owned,
  });
  config.unclonedRepos = true;
  const read = service.refresh();
  service.remember(a.path, []);
  t.mock.timers.tick(100);
  assert.equal(writes.length, 1);
  const items = [{ path: wsl.path, branch: 'main' }];
  service.remember(wsl.path, items);
  slow.resolve({ repos: [a, wsl], ghq: ['wsl:Ubuntu'], problems: [] });
  await read;
  await service.visibilityRead;
  const snapshot = writes.at(-1);
  assert.deepEqual(snapshot.worktrees[wsl.path.toLowerCase()], items);
  assert.equal(snapshot.remotes[a.path.toLowerCase()].url, url);
  assert.deepEqual(snapshot.owned, owned);
  t.mock.timers.tick(100);
  assert.equal(writes.at(-1), snapshot);
  service.remember(a.path, [{ path: a.path, branch: 'quit' }]);
  service.flush();
  assert.deepEqual(writes.at(-1), { ...snapshot, worktrees: {
    ...snapshot.worktrees, [a.path.toLowerCase()]: [{ path: a.path, branch: 'quit' }],
  } });
});

test('a failed batch can be retried at quit even when the log also fails', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, deps, writes } = setup(cache([repo('a')]));
  const write = deps.write;
  deps.write = deps.log = () => { throw new Error('disk full'); };
  service.remember(folder('a'), []);
  t.mock.timers.tick(100);
  assert.equal(writes.length, 0);
  deps.write = write;
  service.flush();
  assert.equal(writes.length, 1);
  service.flush();
  assert.equal(writes.length, 1);
});

test('a global catalog failure retains the startup cache and reports the problem', async () => {
  const { service, logs } = setup(cache([repo('a')]), { catalog: async () => { throw new Error('offline'); } });
  await service.refresh();
  assert.deepEqual(service.list, [repo('a')]);
  assert.ok(logs.some((line) => line.includes('offline')));
});

test('renamed remote addresses match owned repositories and approved pulls', async () => {
  const url = 'https://github.com/me/old', current = 'https://github.com/me/new';
  const { service, config } = setup(cache([repo('a')], { [folder('a').toLowerCase()]: remote(url) }), {
    visibility: async () => new Map([[url, { visibility: 'private', current }]]),
    owned: async () => [{ host: 'github.com', owner: 'me', name: 'new', url: current }],
    pulls: async () => [{ repo: current, number: 7, title: 'Ready', url: `${current}/pull/7` }],
  });
  config.unclonedRepos = true;
  await service.refreshVisibility();
  await service.approvedRead;
  assert.equal(service.remotes.get(folder('a').toLowerCase()).current, current);
  assert.deepEqual(service.uncloned(), []);
  assert.equal(service.approved.get(folder('a').toLowerCase())[0].number, 7);
});

test('the side bar hears whose each repository is on its remote\'s host, and which owners are the accounts\'', async () => {
  const key = (name) => folder(name).toLowerCase();
  const saved = cache([repo('moved'), repo('cloned'), repo('lab'), repo('old-lab'), repo('elsewhere'), repo('path'), repo('none'), repo('unread')], {
    // GitHub has it under another owner now.
    [key('moved')]: { ...remote('https://github.com/old/moved'), owner: { host: 'github.com', owner: 'old' }, key: 'github.com/old/moved', current: 'https://github.com/New/moved' },
    // Put in the list by a clone, or kept by a version before: the owner is in its address.
    [key('cloned')]: { ...remote('https://github.example.com:8443/team/cloned'), key: 'github.example.com/team/cloned' },
    [key('lab')]: { provider: 'gitlab', url: null, owner: { host: 'gitlab.com', owner: 'group/sub' }, key: 'gitlab.com/group/sub/lab', visibility: null, current: null },
    // Kept without its owner by a version before: read once more.
    [key('old-lab')]: { provider: 'gitlab', url: null, visibility: null, current: null },
    [key('path')]: { provider: 'other', url: null, owner: null },
    [key('elsewhere')]: { provider: 'other', url: null, owner: null, visibility: null, current: null },
    [key('none')]: { provider: 'none', url: null, owner: null, visibility: null, current: null },
  });
  saved.owned = [
    { host: 'github.com', owner: 'Me', type: 'user', name: 'a', url: 'https://github.com/Me/a' },
    { host: 'github.com', owner: 'org', type: 'org', name: 'b', url: 'https://github.com/org/b' },
  ];
  const asked = [];
  const { service, config } = setup(saved, {
    remotes: async (folders) => {
      asked.push(...folders);
      return new Map([
        [folder('path'), { provider: 'other', url: null, owner: null }],
        [folder('elsewhere'), { provider: 'other', url: null, owner: { host: 'forge.local', owner: 'team' } }],
        [folder('old-lab'), { provider: 'gitlab', url: null, owner: { host: 'gitlab.com', owner: 'g' } }],
        [folder('unread'), { provider: 'bitbucket', url: null, owner: { host: 'bitbucket.org', owner: 'team' } }],
      ]);
    },
    owned: async () => saved.owned,
  });
  config.unclonedRepos = true;
  const before = service.message();
  assert.deepEqual(before.owners, {
    [key('moved')]: { host: 'github.com', owner: 'New' },
    [key('cloned')]: { host: 'github.example.com', owner: 'team' },
    [key('lab')]: { host: 'gitlab.com', owner: 'group/sub' },
  });
  assert.deepEqual(before.ownerTypes, { 'github.com/me': 'user', 'github.com/org': 'org' });
  await service.refreshVisibility();
  await service.refreshVisibility();
  assert.deepEqual(asked, [folder('old-lab'), folder('elsewhere'), folder('path'), folder('unread')]);
  assert.deepEqual(service.message().owners[key('elsewhere')], { host: 'forge.local', owner: 'team' });
  const after = service.message().owners;
  assert.deepEqual(after[key('old-lab')], { host: 'gitlab.com', owner: 'g' });
  assert.deepEqual(after[key('unread')], { host: 'bitbucket.org', owner: 'team' });
  assert.deepEqual(service.remotes.get(key('unread')), { provider: 'bitbucket', url: null, owner: { host: 'bitbucket.org', owner: 'team' }, key: null, visibility: null, current: null });
});

test('remotes kept before they had a key are read once more', async () => {
  const key = (name) => folder(name).toLowerCase();
  const saved = cache([repo('old'), repo('none')], {
    [key('old')]: { provider: 'gitlab', url: null, owner: { host: 'gitlab.com', owner: 'g' }, visibility: null, current: null },
    [key('none')]: { provider: 'none', url: null, owner: null, visibility: null, current: null },
  });
  const asked = [];
  const { service } = setup(saved, {
    remotes: async (folders) => {
      asked.push(...folders);
      return new Map([[folder('old'), { provider: 'gitlab', url: null, owner: { host: 'gitlab.com', owner: 'g' }, key: 'gitlab.com/g/old' }]]);
    },
  });
  await service.refreshVisibility();
  await service.refreshVisibility();
  assert.deepEqual(asked, [folder('old')]);
  assert.equal(service.remotes.get(key('old')).key, 'gitlab.com/g/old');
});

test('visibility replies cannot restore removed repositories or replace a newer remote', async () => {
  const read = deferred();
  const key = folder('a').toLowerCase();
  const { service } = setup(cache([repo('a')], { [key]: remote('https://github.com/me/old') }), { remotes: () => read.promise });
  service.invalidateRemotes();
  const pending = service.refreshVisibility();
  service.add(folder('a'), 'config', remote('https://github.com/me/new'));
  read.resolve(new Map([[folder('a'), remote('https://github.com/me/old')]]));
  await pending;
  assert.equal(service.remotes.get(key).url, 'https://github.com/me/new');
  service.list = [];
  service.save();
  await service.refreshVisibility();
  assert.equal(service.remotes.size, 0);
});

test('approval follow-up requests combine the all flag and periodic reads do not wake WSL', async () => {
  const first = deferred();
  const local = repo('a'), wsl = { path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo', git: true };
  let reads = 0;
  const places = [];
  const saved = cache([local, wsl], {
    [local.path.toLowerCase()]: remote('https://github.com/me/a'),
    [wsl.path.toLowerCase()]: remote('https://github.com/me/wsl'),
  });
  const { service } = setup(saved, { pulls: async (_host, { folder }) => {
    places.push(folder);
    return ++reads === 1 ? first.promise : [];
  } });
  const pending = service.refreshApproved();
  await flush();
  service.refreshApproved(true);
  service.refreshApproved(false);
  assert.equal(service.approvedAgain.all, true);
  first.resolve([]);
  await pending;
  await service.approvedRead;
  assert.deepEqual(places, [local.path, local.path, wsl.path]);
  assert.equal(service.approvedAt, 1234);
});

test('failed approval reads keep prior marks and successful empty reads clear them', async () => {
  const key = folder('a').toLowerCase();
  const { service, deps } = setup(cache([repo('a')], { [key]: remote('https://github.com/me/a') }), {
    pulls: async () => { throw new Error('offline'); },
  });
  service.approved.set(key, [{ number: 7 }]);
  await service.refreshApproved();
  assert.equal(service.approved.get(key)[0].number, 7);
  deps.pulls = async () => [];
  await service.refreshApproved();
  assert.equal(service.approved.size, 0);
});

test('failed owned hosts keep their cache and signed-out hosts are removed', async () => {
  const saved = cache([]);
  saved.owned = [{ host: 'github.com', owner: 'me', name: 'a', url: 'https://github.com/me/a' }];
  const { service, config, deps } = setup(saved, { owned: async () => { throw new Error('offline'); } });
  config.unclonedRepos = true;
  await service.refreshVisibility();
  assert.equal(service.owned.length, 1);
  deps.hosts = async () => [];
  await service.refreshVisibility();
  assert.equal(service.owned.length, 0);
});

test('visibility asks each host at once, and a host that fails leaves the others answered', async () => {
  const urls = { a: 'https://github.com/me/a', b: 'https://ghe.example.com/me/b', c: 'https://gitlab-like.example.org/me/c' };
  const asked = new Map();
  const { service, logs } = setup(cache([repo('a'), repo('b'), repo('c')], Object.fromEntries(
    Object.entries(urls).map(([name, url]) => [folder(name).toLowerCase(), { ...remote(url), visibility: null }]),
  )), {
    visibility: (list) => {
      const reply = deferred();
      asked.set(new URL(list[0]).host, reply);
      return reply.promise;
    },
  });
  const pending = service.refreshVisibility();
  for (let i = 0; i < 5 && asked.size < 3; i++) await flush();
  // All three hosts are asked before any answers.
  assert.deepEqual([...asked.keys()].sort(), ['ghe.example.com', 'github.com', 'gitlab-like.example.org']);
  asked.get('ghe.example.com').resolve(new Map([[urls.b, { visibility: 'internal', current: null }]]));
  asked.get('github.com').resolve(new Map([[urls.a, { visibility: 'public', current: null }]]));
  asked.get('gitlab-like.example.org').resolve(Promise.reject(new Error('offline')));
  await pending;
  const visibility = (name) => service.remotes.get(folder(name).toLowerCase()).visibility;
  assert.equal(visibility('a'), 'public');
  assert.equal(visibility('b'), 'internal');
  assert.equal(visibility('c'), null);
  assert.ok(logs.some((line) => line.includes('offline')));
});

test('visibility refreshes serialize and coalesce requests made during an earlier read', async () => {
  const first = deferred();
  let reads = 0;
  const { service } = setup(cache([]), { remotes: () => ++reads === 1 ? first.promise : Promise.resolve(new Map()) });
  const pending = service.refreshVisibility();
  assert.equal(service.refreshVisibility(), pending);
  assert.equal(service.refreshVisibility(), pending);
  first.resolve(new Map());
  await pending;
  await service.visibilityRead;
  assert.equal(reads, 2);
});

test('failed WSL source reads keep clone destinations; successful reads replace them', async () => {
  const { service, deps } = setup(cache([]), { catalog: async () => ({ repos: [], ghq: [], problems: [{ source: 'wsl:Ubuntu', message: 'offline' }] }) });
  service.ghqDistros.set('ubuntu', 'Ubuntu');
  service.ghqDistros.set('debian', 'Debian');
  await service.refresh();
  assert.deepEqual([...service.ghqDistros.values()], ['Ubuntu']);
  deps.catalog = async () => ({ repos: [], ghq: ['wsl:Debian'], problems: [] });
  await service.refresh();
  assert.deepEqual([...service.ghqDistros.values()], ['Debian']);
});

test('the distributions installed and not chosen are asked about, until put off for this run', async () => {
  let installed = ['Ubuntu', 'Debian', 'Alpine'];
  const { service, config } = setup(null, { catalog: async () => ({ repos: [], ghq: [], problems: [], distros: installed }) });
  config.repoSources = ['ghq', 'wsl:ubuntu'];
  config.ignoredRepoSources = ['wsl:Alpine'];
  // Not known before the first read.
  assert.deepEqual(service.message().newDistros, []);
  await service.refresh();
  assert.deepEqual(service.message().newDistros, ['Debian']);
  // A read that cannot tell keeps what the last one said.
  installed = null;
  await service.refresh();
  assert.deepEqual(service.newDistros(), ['Debian']);
  service.putOffDistros();
  assert.deepEqual(service.newDistros(), []);
  // One installed later is asked about.
  installed = ['Ubuntu', 'Debian', 'Alpine', 'Kali'];
  await service.refresh();
  assert.deepEqual(service.newDistros(), ['Kali']);
});
