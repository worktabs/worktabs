const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const { ICONS, LOGOS } = require('../src/sidebar/icons');
const { sidebarTheme } = require('../src/window/theme');
const { spendView, usageView } = require('../src/agents/usage');
const { CodexUsageTracker } = require('../src/codex/codex-usage');
const { quotaBuckets } = require('../src/codex/codex-quota');
const { ConversationStore } = require('../src/conversations/conversation-store');

const { loadSidebar } = require('./support/sidebar-page');

// A section's repository rows, without its owners' rows (.row.repo too, as in the section of the
// repositories not cloned).
const repoRows = (document, section) => document.querySelectorAll(`#${section}-tree .row.repo`).filter((row) => !row.classList.contains('owner'));

test('New chat keeps the empty Sessions view and its filters while choosing a worktree', async () => {
  const project = path.join('src', 'sample');
  const feature = path.join('src', 'sample-feature');
  const folder = path.join('notes', 'sample');
  const opened = [];
  const host = new Proxy({
    getState: async () => ({ tabs: [{ id: 'notes', folder, repo: null, conversations: [] }], removing: [], repoUsed: {} }),
    getRepos: async () => ({ seq: 1, repos: [{ name: 'sample', path: project, git: true, sources: ['ghq'] }], reading: false }),
    getWorktrees: async () => [{ path: project, main: true, branch: 'main' }, { path: feature, branch: 'fix/retry' }],
    newChat: async (target) => opened.push(target),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const byId = (id) => document.getElementById(id);
  const trigger = byId('new-chat');
  const picker = byId('project-picker');
  const search = byId('project-filter');
  const rows = () => byId('project-list').querySelectorAll('.project');
  assert.equal(trigger.hidden, true);
  byId('sessions-view').click();
  assert.equal(trigger.hidden, false);
  byId('filter').value = 'original';
  byId('filter').dispatchEvent({ type: 'input' });
  byId('session-counts').querySelector('button').click();
  trigger.click();
  assert.equal(picker.open, true);
  assert.deepEqual(rows().map((button) => button.title), [folder, project]);
  search.value = 'SRC';
  search.dispatchEvent({ type: 'input' });
  assert.deepEqual(rows().map((button) => button.title), [project]);
  search.dispatchEvent({ type: 'keydown', key: 'Enter' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rows().map((button) => button.title), [project, feature]);
  assert.match(rows()[1].textContent, /fix\/retry/);
  byId('project-back').click();
  assert.equal(search.value, 'SRC');
  rows()[0].click();
  await new Promise((resolve) => setImmediate(resolve));
  rows()[1].click();
  assert.equal(picker.open, false);
  assert.deepEqual(opened, [feature]);
  assert.equal(byId('filter').value, 'original');
  assert.equal(byId('session-counts').querySelector('button').getAttribute('aria-pressed'), 'true');
  assert.equal(byId('sessions').hidden, false);
  await new Promise((resolve) => setImmediate(resolve));
  trigger.click();
  rows()[0].click();
  assert.deepEqual(opened, [feature, folder]);
});

test('New chat updates repository logos without moving the selection or changing folder icons', async () => {
  const repos = ['Alpha', 'beta', 'gamma', 'local', 'notes'].map((name) => ({
    name, path: path.join('src', name), git: name !== 'notes', sources: ['ghq'],
  }));
  const providers = { [repos[0].path.toLowerCase()]: 'github', [repos[3].path]: 'none' };
  let publish;
  const host = new Proxy({
    getState: async () => ({ tabs: [], removing: [], repoUsed: {} }),
    getRepos: async () => ({ seq: 1, repos, reading: false, providers }),
    onRepos: (callback) => { publish = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, localStorageValues: { showSessions: true } });
  const list = document.getElementById('project-list');
  const filter = document.getElementById('project-filter');
  const marks = () => list.querySelectorAll('.project').map((row) => row.querySelector('path').getAttribute('d'));
  const book = ICONS.repo[0][1].d;
  const folder = ICONS.folder[0][1].d;
  document.getElementById('new-chat').click();
  assert.deepEqual(marks(), [LOGOS.github, book, book, book, folder]);

  filter.value = 'src';
  filter.dispatchEvent({ type: 'input' });
  const selected = list.querySelectorAll('.project')[1];
  selected.focus();
  list.scrollTop = 30;
  publish({ seq: 2, repos, reading: false, providers: {
    ...providers, [repos[1].path]: 'gitlab', [repos[2].path]: 'bitbucket', [repos[4].path]: 'github',
  } });
  assert.deepEqual(marks(), [LOGOS.github, LOGOS.gitlab, LOGOS.bitbucket, book, folder]);
  assert.equal(filter.value, 'src');
  assert.equal(list.scrollTop, 30);
  assert.equal(document.activeElement, selected);
  assert.equal(list.querySelectorAll('.project')[1], selected);
});

test('New chat ignores stale reads after cancellation or Back and starts once for a single worktree', async () => {
  const project = path.join('home', 'sample');
  const pending = [];
  const opened = [];
  const host = new Proxy({
    getState: async () => ({ tabs: [], removing: [], repoUsed: {} }),
    getRepos: async () => ({ seq: 1, repos: [{ name: 'sample', path: project, git: true, sources: ['ghq'] }] }),
    getWorktrees: () => new Promise((resolve) => pending.push(resolve)),
    newChat: async (target) => opened.push(target),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, localStorageValues: { showSessions: true } });
  const byId = (id) => document.getElementById(id);
  const select = () => byId('project-list').querySelector('.project').click();
  byId('new-chat').click();
  select();
  byId('project-cancel').click();
  byId('new-chat').click();
  select();
  byId('project-back').click();
  select();
  pending.shift()([{ path: project }]);
  pending.shift()([{ path: project }]);
  pending.shift()({ error: 'Worktree read failed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, []);
  assert.match(byId('project-list').textContent, /Worktree read failed/);
  byId('project-back').click();
  select();
  pending.shift()([{ path: project }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, [project]);
  byId('new-chat').click();
  byId('project-browse').click();
  byId('project-browse').click();
  assert.deepEqual(opened, [project, null]);
});

test('New chat can browse without any projects and picks up a late repository list', async () => {
  const folder = path.join('home', 'imported');
  const opened = [];
  let publish;
  const host = new Proxy({
    getState: async () => ({ tabs: [], removing: [], repoUsed: {} }),
    getRepos: async () => ({ seq: 1, repos: [], reading: true }),
    onRepos: (callback) => { publish = callback; },
    newChat: async (target) => opened.push(target),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, localStorageValues: { showSessions: true } });
  const byId = (id) => document.getElementById(id);
  byId('new-chat').click();
  assert.equal(byId('project-browse').hidden, false);
  byId('project-filter').value = 'import';
  publish({ seq: 2, repos: [{ path: folder, git: false, sources: ['ghq'] }], reading: false });
  assert.equal(byId('project-list').querySelector('.project')?.title, folder);
  assert.equal(byId('project-filter').value, 'import');
  byId('project-filter').dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(byId('project-picker').open, false);
  assert.deepEqual(opened, []);
  byId('new-chat').click();
  byId('project-filter').dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.equal(document.activeElement.title, folder);
  document.activeElement.click();
  assert.deepEqual(opened, [folder]);
});

test('New chat lists recent projects, folds the others away and still finds them by typing', async () => {
  const repo = (name) => path.join('src', name);
  const now = Date.now();
  const state = { tabs: [], removing: [], repoUsed: { [repo('used')]: now }, repoPrompted: { [repo('prompted')]: now - 1000 }, usage: [] };
  const opened = [];
  let update;
  const host = new Proxy({
    getState: async () => state,
    getRepos: async () => ({ seq: 1, reading: false, repos: ['beta', 'used', 'alpha', 'prompted'].map((name) => ({ name, path: repo(name), git: true })) }),
    onUpdate: (callback) => { update = callback; },
    getWorktrees: async (target) => [{ path: target, main: true, branch: 'main' }],
    newChat: async (target) => opened.push(target),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, localStorageValues: { showSessions: true } });
  const byId = (id) => document.getElementById(id);
  const list = byId('project-list');
  const search = byId('project-filter');
  const headings = () => list.querySelectorAll('.section-label');
  const listed = () => list.querySelectorAll('.project').filter((row) => !row.parentNode.hidden).map((row) => path.basename(row.title));
  const press = (key) => document.activeElement.dispatchEvent({ type: 'keydown', key });
  const type = (value) => { search.value = value; search.dispatchEvent({ type: 'input' }); };
  const focused = () => document.activeElement.title ? path.basename(document.activeElement.title) : document.activeElement.textContent;

  byId('new-chat').click();
  assert.equal(document.activeElement, search);
  assert.deepEqual(headings().map((button) => [button.textContent, button.getAttribute('aria-expanded')]),
    [['Used in the last 7 days2', 'true'], ['Other projects2', 'false']]);
  assert.deepEqual(listed(), ['prompted', 'used']);

  type('alp');
  assert.equal(headings().length, 0);
  assert.deepEqual(listed(), ['alpha']);
  type('');
  assert.equal(headings()[1].getAttribute('aria-expanded'), 'false');

  press('ArrowDown');
  assert.equal(focused(), 'prompted');
  press('ArrowUp');
  assert.equal(focused(), 'Used in the last 7 days2');
  press('ArrowUp');
  assert.equal(document.activeElement, search);
  press('ArrowDown');
  press('ArrowDown');
  press('ArrowDown');
  assert.equal(focused(), 'Other projects2');
  press('ArrowDown');
  assert.equal(focused(), 'Other projects2', 'the folded rows are skipped');
  list.scrollTop = 40;
  document.activeElement.click();
  assert.equal(focused(), 'Other projects2');
  assert.equal(list.scrollTop, 40);
  press('ArrowDown');
  assert.equal(focused(), 'alpha');
  headings()[0].click();
  assert.deepEqual(listed(), ['alpha', 'beta']);

  // A search and the worktree step leave the sections as the user had them.
  type('src');
  assert.deepEqual(listed(), ['prompted', 'used', 'alpha', 'beta']);
  type('');
  assert.deepEqual(listed(), ['alpha', 'beta']);
  search.focus();
  press('ArrowDown');
  assert.equal(focused(), 'alpha');
  search.focus();
  press('Enter');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, [repo('alpha')], 'the first listed project, not a heading or a folded row');

  // Opening the picker again starts from the defaults.
  await new Promise((resolve) => setImmediate(resolve));
  byId('new-chat').click();
  assert.deepEqual(listed(), ['prompted', 'used']);
  byId('project-cancel').click();

  update({ ...state, tabs: [{ id: 'chat', folder: repo('used'), repo: repo('used'),
    conversations: [{ id: 'thread', state: 'idle', title: 'Discussion' }] }] });
  byId('new-chat').click();
  assert.deepEqual(headings().map((button) => [button.textContent, button.getAttribute('aria-expanded')]),
    [['Active1', 'true'], ['Used in the last 7 days1', 'false'], ['Other projects2', 'false']]);
  assert.deepEqual(listed(), ['used']);
  press('ArrowDown');
  assert.equal(focused(), 'used');
  press('ArrowDown');
  assert.equal(focused(), 'Used in the last 7 days1');
  press('ArrowDown');
  assert.equal(focused(), 'Other projects2');
  headings()[1].click();
  assert.deepEqual(listed(), ['used', 'prompted']);
  headings()[1].click();
  type('src');
  assert.deepEqual(listed(), ['used', 'prompted', 'alpha', 'beta']);
  type('');
  assert.deepEqual(listed(), ['used']);
  byId('project-cancel').click();

  // Without recent projects, the others are open and there is no empty heading.
  update({ tabs: [], removing: [], repoUsed: {}, usage: [] });
  byId('new-chat').click();
  assert.deepEqual(headings().map((button) => [button.textContent, button.getAttribute('aria-expanded')]), [['Other projects4', 'true']]);
  search.focus();
  press('ArrowDown');
  assert.equal(focused(), 'alpha');
});

test('Projects counts subagents without listing or searching them while Sessions keeps their details', async () => {
  const folder = path.join(path.parse(process.cwd()).root, 'repos', 'worktabs');
  const store = new ConversationStore();
  store.handleCodex('tab', { threadId: 'parent', state: 'working', title: 'Parent task', conversation: true, submitted: true }, '100');
  const metadata = { threadId: 'child', subagent: true, parentThreadId: 'parent', agentNickname: 'Locke', agentRole: 'reviewer' };
  store.handleCodex('tab', { ...metadata, state: 'working', conversation: true }, '100');
  let update;
  const revealed = [];
  const snapshot = () => ({ tabs: [{ id: 'tab', folder, repo: null, server: 'running', provider: 'codex', active: true,
    agent: store.tabState('tab'), unread: store.hasUnread('tab'), conversations: store.displayRows('tab').map((row) => ({ ...row, shown: row.threadId === 'child' })) }],
  removing: [], repoUsed: {}, usage: [] });
  const host = new Proxy({ getState: async () => snapshot(), getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    onUpdate: (callback) => { update = callback; }, revealSession: (...args) => revealed.push(args),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const names = () => document.querySelectorAll('.row.conversation .name').map((el) => el.textContent);
  const counts = () => document.querySelectorAll('.row.conversation .session-children').map((el) => el.textContent);
  assert.deepEqual(names(), ['Parent task']);
  assert.deepEqual(counts(), ['+1']);
  assert.match(document.querySelector('.row.conversation').getAttribute('aria-label'), /Subagents \(1\)/);
  assert.equal(document.querySelector('.row.worktree').classList.contains('holds-shown'), false);
  const filter = document.getElementById('filter');
  function search(value) {
    filter.value = value;
    filter.dispatchEvent({ type: 'input' });
  }
  search('Parent task');
  assert.deepEqual(counts(), ['+1']);
  search('Locke');
  assert.equal(document.querySelector('.row.worktree'), null);
  document.getElementById('sessions-view').click();
  const card = document.querySelector('.session-card');
  assert.equal(card.querySelector('.session-name').textContent, 'Parent task');
  assert.equal(card.querySelector('.session-children').textContent, '+1');
  assert.match(card.querySelector('.activity-detail').textContent, /Active subagents: 1/);
  assert.match(card.title, /Locke/);
  search('Locke');
  document.querySelector('.session-card').click();
  assert.deepEqual(revealed, [['tab', 'codex:tab:parent']]);

  document.getElementById('explorer-view').click();
  search('');
  store.handleCodex('tab', { ...metadata, state: 'done' }, '100');
  store.markUnread('codex:tab:child');
  store.handleCodex('tab', { threadId: 'orphan', subagent: true, state: 'working', conversation: true }, '100');
  store.handleCodex('tab', { threadId: 'solo', title: 'Solo', state: 'working', conversation: true }, '100');
  update(snapshot());
  assert.equal(store.hasUnread('tab'), false);
  assert.deepEqual(names(), ['Parent task', 'Solo']);
  assert.deepEqual(counts(), ['+1']);
});

test('the footer distinguishes Claude, Codex and both, with used percentages and warning/full/unknown states', async () => {
  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 3600;
  const claude = usageView({ five_hour: { utilization: 0.84, resetsAt, at: now } }, now);
  const codex = new CodexUsageTracker();
  codex.take('tab', '1', { type: 'codex-usage', at: now, receivedAt: now, seq: 1, accountKey: null, complete: true,
    buckets: quotaBuckets({ rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 80, windowDurationMins: 300, resetsAt }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt } },
      other: { limitName: '<img src=x onerror=alert(1)>', primary: { usedPercent: null, windowDurationMins: 15, resetsAt }, secondary: null },
    } }),
  }, now);
  let update;
  const claudeEntry = (view) => ({ agent: 'claude', name: 'Claude', ...view });
  const codexEntry = (view) => ({ agent: 'codex', name: 'Codex', ...view });
  const both = [claudeEntry({ windows: claude, status: '' }), codexEntry(codex.view(now))];
  const state = { tabs: [], update: null, removing: [], repoUsed: {}, usage: both };
  const host = new Proxy({
    getState: async () => state,
    getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const footer = document.getElementById('usage');
  assert.equal(footer.hidden, false);
  assert.deepEqual(footer.querySelectorAll('.usage-heading').map((e) => e.textContent), ['Claude · Used', 'Codex · Used']);
  assert.ok(footer.querySelector('.usage-heading .agent-icon.claude'));
  assert.ok(footer.querySelector('.usage-heading .agent-icon.codex'));
  assert.deepEqual(footer.querySelectorAll('.usage-percent').map((e) => e.textContent), ['84%', '80%', '100%', '—']);
  assert.equal(footer.querySelectorAll('.usage-percent')[3].getAttribute('aria-label'), 'Unknown');
  assert.equal(footer.querySelectorAll('.usage-row.warn').length, 2);
  assert.equal(footer.querySelectorAll('.usage-row.over').length, 1);
  assert.deepEqual(footer.querySelectorAll('.usage-fill').map((e) => e.style.width), ['84%', '80%', '100%']);
  // The even pace on each known window: 4 of 5 hours and 7 days less an hour have passed.
  assert.deepEqual(footer.querySelectorAll('.usage-pace').map((e) => e.style.left), ['80%', '80%', '99.4%']);
  assert.match(footer.querySelector('.usage-row').title, /\nEven pace: 80% by now\n/);
  assert.equal(footer.querySelectorAll('.usage-reset').length, 4);
  assert.equal(footer.querySelectorAll('.usage-detail').length, 0);
  assert.equal(footer.querySelectorAll('.usage-received').length, 0);
  assert.doesNotMatch(footer.textContent, /Received|Updated/);
  assert.match(footer.querySelector('.usage-reset').textContent, /^↻ /);
  assert.match(footer.querySelector('.usage-reset').getAttribute('aria-label'), /^Resets /);
  assert.equal(footer.querySelectorAll('img').length, 0);
  assert.match(footer.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.match(footer.querySelector('.usage-row').title, /84% used/);
  assert.match(footer.querySelector('.usage-row').title, /Received/);

  const warning = footer.querySelector('.usage-row.warn');
  assert.equal(warning.tabIndex, 0);
  assert.ok(warning.getAttribute('aria-label').includes(warning.title));
  assert.match(warning.getAttribute('aria-label'), /Usage warning/);
  assert.match(footer.querySelector('.usage-row.over').getAttribute('aria-label'), /Limit reached/);
  assert.equal(footer.querySelectorAll('.usage-heading')[1].tabIndex, 0);

  const weekOnly = new CodexUsageTracker();
  weekOnly.take('tab', '1', { type: 'codex-usage', at: now, receivedAt: now, seq: 1, accountKey: null, complete: true,
    buckets: quotaBuckets({ rateLimits: { primary: { usedPercent: 13, windowDurationMins: 10080, resetsAt }, secondary: null } }),
  }, now);
  update({ ...state, usage: [both[0], codexEntry(weekOnly.view(now))] });
  assert.deepEqual(footer.querySelectorAll('.usage-label').map((element) => element.textContent), ['5 hours', 'Week']);
  assert.equal(footer.querySelectorAll('.usage-bucket').length, 0);
  assert.deepEqual(footer.querySelectorAll('.usage-percent').map((element) => element.textContent), ['84%', '13%']);

  update({ ...state, usage: [both[0]] });
  assert.deepEqual(footer.querySelectorAll('.usage-heading').map((e) => e.textContent), ['Claude · Used']);
  update({ ...state, usage: [both[1]] });
  assert.deepEqual(footer.querySelectorAll('.usage-heading').map((e) => e.textContent), ['Codex · Used']);
  update({ ...state, usage: [codexEntry(codex.view(now + 15 * 60000))] });
  assert.equal(footer.querySelectorAll('.usage-fill').length, 0);
  assert.equal(footer.querySelectorAll('.usage-pace').length, 0);
  assert.match(footer.textContent, /Stale usage/);
  codex.refreshStatus = 'Usage unavailable';
  codex.refresh = { active: false, attemptAt: now + 14 * 60000, nextAt: now + 19 * 60000 };
  update({ ...state, usage: [codexEntry(codex.view(now + 15 * 60000))] });
  assert.match(footer.textContent, /Usage unavailable/);
  assert.match(footer.textContent, /Stale usage/);
  assert.match(footer.querySelector('.usage-provider').title, /Last refresh attempt.*\nNext refresh/);
  assert.match(footer.querySelector('.usage-row').title, /Usage unavailable/);
  footer.querySelectorAll('.usage-row')[1].focus();
  codex.refresh.active = true;
  update({ ...state, usage: [codexEntry(codex.view(now + 15 * 60000))] });
  assert.match(footer.textContent, /Refreshing usage/);
  assert.equal(document.activeElement, footer.querySelectorAll('.usage-row')[1]);
  assert.match(document.activeElement.getAttribute('aria-label'), /Refreshing usage/);
  update({ ...state, usage: [codexEntry({ windows: [], status: 'Usage unavailable with API key', received: '' })] });
  assert.match(footer.textContent, /Codex · UsedUsage unavailable with API key/);
  assert.equal(footer.querySelectorAll('.usage-percent').length, 0);
  update({ ...state, usage: [] });
  assert.equal(footer.hidden, true);
  for (const status of ['Waiting for refresh', 'Usage unavailable']) {
    update({ ...state, usage: [claudeEntry({ windows: [], status })] });
    assert.equal(footer.hidden, false);
    assert.equal(footer.querySelectorAll('.usage-heading').length, 1);
    assert.match(footer.textContent, /Claude/);
    assert.ok(footer.textContent.includes(status));
    assert.equal(footer.querySelectorAll('.usage-fill').length, 0);
  }

  // A Claude Enterprise account with only a monthly spend limit: the amounts go where a reset time goes.
  const month = spendView({ used: 8500, limit: 10000, places: 2, currency: 'USD', reached: false, at: now }, now);
  update({ ...state, usage: [claudeEntry({ windows: month, status: '' })] });
  assert.deepEqual(footer.querySelectorAll('.usage-label').map((e) => e.textContent), ['Month']);
  assert.deepEqual(footer.querySelectorAll('.usage-percent').map((e) => e.textContent), ['85%']);
  assert.equal(footer.querySelectorAll('.usage-row.warn').length, 1);
  assert.equal(footer.querySelector('.usage-reset').textContent, '$85 / $100');
  assert.equal(footer.querySelector('.usage-reset').getAttribute('aria-label'), '$85 / $100');
  // It has no reset time, so no even pace either.
  assert.equal(footer.querySelectorAll('.usage-pace').length, 0);
  assert.match(footer.querySelector('.usage-row').title, /^Monthly spend: \$85\.00 of \$100\.00 used\nReceived /);
});

test('usage rows distinguish zero from unknown and keep unrounded thresholds and uncapped totals', async () => {
  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 9000;
  const usage = usageView({ five_hour: { utilization: 0, resetsAt }, seven_day: { utilization: 0.799, resetsAt } }, now);
  usage.push(...spendView({ used: 123000, limit: 10000, places: 2, currency: 'USD', reached: true, at: now }, now));
  const host = new Proxy({
    getState: async () => ({ tabs: [], repoUsed: {}, usage: [{ agent: 'claude', name: 'Claude', windows: usage }] }),
    getRepos: async () => ({ seq: 1, repos: [], reading: false }),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const footer = document.getElementById('usage');
  assert.deepEqual(footer.querySelectorAll('.usage-percent').map((e) => e.textContent), ['0%', '80%', '1230%']);
  assert.deepEqual(footer.querySelectorAll('.usage-fill').map((e) => e.style.width), ['0%', '80%', '100%']);
  assert.equal(footer.querySelectorAll('.usage-row.ok').length, 2);
  assert.equal(footer.querySelectorAll('.usage-row.warn').length, 0);
  assert.equal(footer.querySelector('.usage-row.over .usage-pace'), null);
  assert.equal(footer.querySelector('.usage-pace').style.left, '50%');
});

test('saved worktree rows pick up opened and removed tabs on every snapshot', async () => {
  const repo = path.join(path.parse(process.cwd()).root, 'repos', 'one');
  const linked = repo + '-topic';
  const main = { id: 'main', folder: repo, repo, server: 'running', agent: 'idle', conversations: [] };
  const opened = { ...main, id: 'linked', folder: linked.toUpperCase() };
  const snapshot = (...tabs) => ({ tabs, repoUsed: {} });
  let update;
  const host = new Proxy({
    getState: async () => snapshot(main),
    getRepos: async () => ({ seq: 1, repos: [{ path: repo, name: 'one', git: true, sources: [] }],
      worktrees: { [repo.toLowerCase()]: [{ path: repo, main: true }, { path: linked, branch: 'topic' }] } }),
    getWorktrees: () => new Promise(() => {}),
    github: async () => null,
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const rows = () => document.querySelectorAll('.row.worktree').map((row) => [row.dataset.folder, row.classList.contains('open')]);
  assert.deepEqual(rows(), [[repo, true], [linked, false]]);
  update(snapshot(main, opened));
  assert.deepEqual(rows(), [[repo, true], [linked, true]]);
  update(snapshot(main));
  assert.deepEqual(rows(), [[repo, true], [linked, false]]);
});

test('a selected worktree stays selected across a theme switch and a child approval', async () => {
  const folder = path.join(path.parse(process.cwd()).root, 'repos', 'worktabs');
  const snapshot = (state, bg, selection) => ({
    tabs: [{ id: 'tab', folder, active: true, repo: null, server: 'running', agent: state, conversations: [
      { id: 'one', agent: 'codex', state, title: 'Review' },
      { id: 'two', agent: 'claude', state: 'done', unread: true, title: 'Tests' },
    ] }],
    theme: sidebarTheme({ kind: 'vs', colors: { 'sideBar.background': bg, foreground: '#171821',
      'list.inactiveSelectionBackground': selection, focusBorder: '#921564' } }),
  });
  let update;
  const host = new Proxy({
    getState: async () => snapshot('waiting', '#f6f7fb', '#dae4f5'),
    getRepos: async () => ({ seq: 1, repos: [] }),
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const check = (state, selection) => {
    const root = document.documentElement;
    assert.equal(root.dataset.scheme, 'light');
    assert.equal(root.style.values['--row-active'], selection);
    assert.ok(document.querySelector('.worktree.active'));
    const [first, second] = document.querySelectorAll('.row.conversation');
    assert.equal(first.querySelector('.dot').className, 'dot ' + state);
    assert.equal(second.querySelector('.dot').className, 'dot done');
  };
  check('waiting', '#dae4f5');
  update(snapshot('waiting', '#fdf7ed', '#eee0cf'));
  check('waiting', '#eee0cf');
  update(snapshot('working', '#fdf7ed', '#eee0cf'));
  check('working', '#eee0cf');
});

test('the Codex mark uses its gradient without a background', () => {
  const svg = fs.readFileSync(path.join(__dirname, '../src/assets/codex.svg'), 'utf8');
  assert.deepEqual(svg.match(/<(?:path|rect|circle|ellipse|polygon)\b/g), ['<path']);
  assert.match(svg, /fill="url\(#.+?\)"/);
  assert.deepEqual([...svg.matchAll(/stop-color="([^"]+)"/g)].map((stop) => stop[1]), ['#B1A7FF', '#7A9DFF', '#3941FF']);
});

test('conversation providers and labels stay separate from state badges across updates', async () => {
  const folder = path.join(path.parse(process.cwd()).root, 'repos', 'worktabs');
  const states = ['idle', 'working', 'waiting', 'done', 'error'];
  const conversations = ['claude', 'codex'].flatMap((agent) => states.map((state) => ({
    id: `${agent}-${state}`, agent, state, unread: true, since: Date.now(),
    title: 'Shared title', prompt: '<img src=x onerror=alert(1)>', cwd: folder,
  })));
  let update;
  const tab = { id: 'tab', folder, repo: null, server: 'running', agent: 'working', provider: 'codex', conversations };
  const initial = { tabs: [tab], removing: [], repoUsed: {}, usage: [] };
  const revealed = [];
  const host = new Proxy({
    getState: async () => initial,
    getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    onUpdate: (callback) => { update = callback; },
    revealSession: (tabId, sessionId) => revealed.push([tabId, sessionId]),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const providerPaths = new Map();
  const checkRows = (expectedStates) => {
    const rows = document.querySelectorAll('.row.conversation');
    assert.equal(rows.length, conversations.length);
    rows.forEach((row, index) => {
      const { agent } = conversations[index];
      const label = agent === 'codex' ? 'Codex' : 'Claude Code';
      const mark = row.querySelector('.agent-icon');
      const badge = row.querySelector('.dot');
      assert.ok(mark.classList.contains(agent));
      assert.equal(mark.getAttribute('aria-hidden'), 'true');
      assert.equal(mark.getAttribute('viewBox'), '0 0 24 24');
      const shape = agent === 'claude' ? mark.querySelector('path.fill').getAttribute('d')
        : mark.querySelector('image').getAttribute('href');
      if (agent === 'codex') assert.equal(shape, '../assets/codex.svg');
      if (providerPaths.has(agent)) assert.equal(shape, providerPaths.get(agent));
      else providerPaths.set(agent, shape);
      assert.ok(badge.classList.contains(expectedStates[index]));
      assert.equal(mark.parentNode, row);
      assert.equal(badge.parentNode, row);
      assert.notEqual(mark, badge);
      assert.ok(row.title.includes(`Agent: ${label}`));
      assert.ok(row.title.includes('Last prompt: <img src=x onerror=alert(1)>'));
      assert.equal(row.getAttribute('role'), 'treeitem');
      assert.equal(row.getAttribute('aria-label'), row.title);
      assert.equal(row.querySelector('.name').textContent, 'Shared title');
      assert.equal(row.querySelectorAll('img').length, 0);
    });
    return rows;
  };
  const rows = checkRows(conversations.map((conversation) => conversation.state));
  assert.notEqual(providerPaths.get('claude'), providerPaths.get('codex'));
  rows[5].click();
  assert.deepEqual(revealed, [['tab', 'codex-idle']]);
  // The tab default and the activity may change without changing a conversation's provider.
  update({ ...initial, tabs: [{ ...tab, provider: 'claude', conversations: conversations.map((conversation) => ({ ...conversation, state: 'working' })) }] });
  checkRows(conversations.map(() => 'working'));
});

test('Projects shows the time next to the status mark while Sessions keeps activity details', async () => {
  const since = Date.now() - 120000;
  const conversations = ['working', 'waiting', 'done', 'error', 'idle'].map((state) => ({
    id: state, state, agent: 'codex', title: 'Review', since, lastPromptAt: since,
    display: { state, since, progress: since, questions: 1, outcome: state === 'idle' ? 'completed' : null, outcomeAt: since },
  }));
  const tab = { id: 'tab', folder: '/repo', repo: null, server: 'running', conversations };
  const host = new Proxy({
    getState: async () => ({ tabs: [tab], repoUsed: {}, removing: [] }),
    getRepos: async () => ({ seq: 1, repos: [] }),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const rows = document.querySelectorAll('.row.conversation');
  assert.equal(rows.length, conversations.length);
  rows.forEach((row, index) => {
    const time = row.querySelector('.elapsed');
    assert.equal(time.textContent, index < 2 ? '2 min' : '2 min ago');
    assert.equal(row.textContent, 'Review' + time.textContent);
    assert.equal(row.children[row.children.indexOf(time) + 1], row.querySelector('.dot'));
    assert.ok(row.querySelector('.agent-icon.codex'));
    assert.ok(row.querySelector('.dot.' + conversations[index].state));
    assert.equal(row.querySelector('.name').parentNode, row);
    assert.equal(row.getAttribute('aria-label'), row.title);
    assert.match(row.title, /2 min/);
  });
  assert.match(rows[1].title, /Question/);
  assert.match(rows[4].title, /Completed · read/);
  document.getElementById('sessions-view').click();
  const card = document.querySelector('.session-card');
  assert.equal(card.querySelector('.activity-name').textContent, 'Working');
  assert.equal(card.querySelector('.activity-time').textContent, '2 min');
  assert.equal(card.querySelector('.activity-detail').textContent, 'Last progress 2 min ago');
});

test('the notice cards float above the usage footer, after the tree and the session list', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/sidebar/index.html'), 'utf8');
  const at = (text) => {
    const index = html.indexOf(text);
    assert.notEqual(index, -1, text);
    return index;
  };
  const notices = at('<div id="notices">');
  assert.ok(at('<div id="foot">') < notices);
  assert.ok(at('id="repos"') < notices);
  assert.ok(at('id="sessions"') < notices);
  for (const id of ['app-update', 'update', 'new-distro', 'install-failures']) {
    const card = at(`<section id="${id}"`);
    assert.ok(notices < card && card < at('<footer id="usage"'), id);
  }
});

test('rows scrolled into view stop above the floating notices', () => {
  // scrollIntoView and focus scrolling go by the scroll padding, not the padding.
  const css = fs.readFileSync(path.join(__dirname, '../src/sidebar/sidebar.css'), 'utf8');
  for (const selector of ['main', '#session-list']) {
    const rule = css.match(new RegExp(`(?:^|\\n)${selector.replace('#', '\\#')} \\{([^}]*)\\}`));
    assert.ok(rule, selector);
    assert.match(rule[1], /scroll-padding-bottom: var\(--notices-height, 0px\);/, selector);
  }
});

test('a Sessions card shows its × for silent subagents where its archive button would be', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/sidebar/sidebar.css'), 'utf8');
  assert.match(css, /\.session-row :is\(\.archive-session, \.dismiss-children\) \{[^}]*position: absolute;/);
  assert.match(css, /\.session-row:is\(:hover, :focus-within\) :is\(\.archive-session, \.dismiss-children\) \{[^}]*opacity: 1;/);
});

test('the tree leaves room under its last rows for the floating notices', async () => {
  const state = { tabs: [], removing: [], repoUsed: {}, usage: [] };
  const host = new Proxy({
    getState: async () => state, getRepos: async () => ({ seq: 1, repos: [], reading: false }),
  }, { get: (target, key) => target[key] || (() => {}) });
  const observers = [];
  class ResizeObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.target = target; }
  }
  const { document } = await loadSidebar({ host, ResizeObserver });
  const notices = document.getElementById('notices');
  const observer = observers.find((item) => item.target === notices);
  assert.ok(observer);
  notices.offsetHeight = 132;
  observer.callback();
  assert.equal(document.body.style.values['--notices-height'], '132px');
  notices.offsetHeight = 0;
  observer.callback();
  assert.equal(document.body.style.values['--notices-height'], '0px');
});

test('startup does not insert a card above the sidebar controls', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/sidebar/index.html'), 'utf8');
  assert.doesNotMatch(html, /id="reveal"/);
  const state = { tabs: [], removing: [], repoUsed: {}, usage: [] };
  let update;
  const host = new Proxy({
    getState: async () => state, getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const control = document.getElementById('sessions-view');
  control.focus();
  update({ ...state, reveal: { id: 'old', starting: true } });
  assert.equal(document.activeElement, control);
  assert.equal(document.getElementById('reveal'), null);
});

test('a failure before an update starts leaves the tree and dismiss button usable', async () => {
  let send;
  let dismissed = false;
  const state = { tabs: [], removing: [], repoUsed: {}, usage: [] };
  const host = new Proxy({
    getState: async () => state,
    getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    onUpdate: (callback) => { send = callback; },
    dismissUpdate: () => { dismissed = true; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const tab = { id: 'a', name: 'sample', folder: '/sample', repo: null, server: 'running', conversations: [] };
  send({ ...state, tabs: [tab], update: { status: 'failed', detail: 'Release changed' } });
  assert.match(document.getElementById('update').textContent, /Release changed/);
  assert.equal(document.querySelectorAll('.row.worktree.open').length, 1);
  document.querySelector('#update button').click();
  assert.equal(dismissed, true);
});

test('identical snapshots skip frames and card and usage bursts preserve filtered rows and clicks', async (t) => {
  const folder = path.resolve('test-repos', 'tool');
  const snapshot = { tabs: [{ id: 'tab', repo: null, folder, agent: 'working', server: 'running',
    conversations: [{ id: 'one', agent: 'claude', title: 'Review', state: 'working', since: Date.now() - 120000 }] }], repoUsed: {} };
  let update;
  const revealed = [], frames = [];
  const host = new Proxy({
    getState: async () => snapshot,
    getRepos: async () => ({ seq: 1, repos: [] }),
    onUpdate: (callback) => { update = callback; },
    revealSession: (...args) => revealed.push(args),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document, localStorage } = await loadSidebar({ host, frames });
  const draw = () => { for (const fn of frames.splice(0)) fn(); };
  draw();
  const writes = t.mock.method(localStorage, 'setItem');
  const filter = document.getElementById('filter');
  filter.value = 'review';
  filter.dispatchEvent({ type: 'input' });
  draw();
  const row = document.querySelector('.row.conversation');
  assert.equal(row.querySelector('.elapsed').textContent, '2 min');
  update(structuredClone(snapshot));
  assert.equal(frames.length, 0);
  snapshot.usage = [{ agent: 'claude', name: 'Claude', windows: [{ label: '5h', level: 'ok', percent: 14 }] }];
  update(structuredClone(snapshot));
  snapshot.update = { status: 'applying', progress: 0.5 };
  update(structuredClone(snapshot));
  assert.equal(frames.length, 1);
  draw();
  assert.equal(document.querySelector('.row.conversation'), row);
  assert.equal(document.querySelector('.usage-percent').textContent, '14%');
  assert.equal(document.querySelector('#update .update-progress').getAttribute('aria-valuenow'), '50');
  const bar = document.querySelector('#update .update-progress');
  const close = document.querySelector('.row.worktree .close');
  close.focus();
  snapshot.tabs[0].conversations[0].state = 'waiting';
  update(structuredClone(snapshot));
  snapshot.usage[0].windows[0].percent++;
  update(structuredClone(snapshot));
  draw();
  assert.equal(document.querySelector('#update .update-progress'), bar);
  assert.notEqual(document.activeElement, close);
  assert.equal(document.activeElement, document.querySelector('.row.worktree .close'));
  assert.equal(document.querySelector('.usage-percent').textContent, '15%');
  assert.ok(document.querySelector('.row.conversation .dot.waiting'));
  assert.equal(writes.mock.callCount(), 0);
  document.querySelector('.row.conversation').click();
  assert.deepEqual(revealed, [['tab', 'one']]);
  assert.equal(filter.value, '');
});

test('a burst of updates renders the tree once, with the latest state, in the next frame', async () => {
  let update;
  const tab = (id) => ({ id, name: id, folder: `C:\\work\\${id}`, repo: null, server: 'running', agent: null, provider: 'claude', conversations: [] });
  const initial = { tabs: [], removing: [], repoUsed: {}, usage: [] };
  const host = new Proxy({
    getState: async () => initial,
    getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const frames = [];
  const { document } = await loadSidebar({ host, frames });
  for (const fn of frames.splice(0)) fn();
  const tree = document.getElementById('open-tree');
  let rebuilt = 0;
  const replaceChildren = tree.replaceChildren.bind(tree);
  tree.replaceChildren = (...rows) => { rebuilt++; return replaceChildren(...rows); };
  update({ ...initial, tabs: [tab('a')] });
  update({ ...initial, tabs: [tab('a'), tab('b')] });
  update({ ...initial, tabs: [tab('a'), tab('b'), tab('c')] });
  assert.equal(rebuilt, 0);
  assert.equal(frames.length, 1);
  for (const fn of frames.splice(0)) fn();
  assert.equal(rebuilt, 1);
  assert.equal(document.querySelectorAll('.row.worktree.open').length, 3);
});

test('other repositories show only their own rows, at start and once their last tab closes', async () => {
  const used = '/repos/used';
  const left = '/repos/left';
  const tab = { id: 'tab', folder: used, repo: used, branch: 'main', server: 'running', conversations: [] };
  const snapshot = (tabs) => ({ tabs, removing: [], repoUsed: {}, usage: [] });
  const repo = (folder) => ({ path: folder, name: path.posix.basename(folder), owner: 'repos', git: true, sources: ['ghq'] });
  const worktrees = (folder) => [{ path: folder, branch: 'main', main: true }];
  let update;
  const host = new Proxy({
    getState: async () => snapshot([tab]),
    getRepos: async () => ({ seq: 1, reading: false, repos: [repo(used), repo(left)],
      worktrees: { [used]: worktrees(used), [left]: worktrees(left) } }),
    getWorktrees: async (folder) => worktrees(folder),
    github: async () => null,
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  // The last run left a repository without tabs expanded.
  const { document, localStorage } = await loadSidebar({ host, localStorageValues: { expanded: [used, left] } });
  const expanded = () => JSON.parse(localStorage.getItem('expanded'));
  assert.deepEqual(expanded(), [used]);
  await new Promise((resolve) => setImmediate(resolve));
  const worktreeRows = (section) => document.querySelectorAll(`#${section}-tree .row.worktree`).length;
  assert.equal(worktreeRows('open'), 1);
  assert.equal(repoRows(document, 'other').length, 1);
  assert.equal(worktreeRows('other'), 0);

  update(snapshot([]));
  assert.deepEqual(expanded(), []);
  assert.equal(repoRows(document, 'other').length, 2);
  assert.equal(worktreeRows('other'), 0);

  // A click still shows a repository's worktrees, and they stay while it has no tab.
  repoRows(document, 'other')[0].click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(worktreeRows('other'), 1);
  update(snapshot([]));
  assert.equal(worktreeRows('other'), 1);

  update(snapshot([tab]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(worktreeRows('open'), 1);
});

test('both sections show their repositories under owner rows, which fold apart in each section', async (t) => {
  const tool = 'C:\\ghq\\github.com\\acme\\tool';
  const api = '\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\github.com\\acme\\api';
  const novel = 'C:\\project\\novel-writing';
  const mine = 'C:\\ghq\\github.com\\me\\dotfiles';
  const scratch = 'C:\\work\\scratch';
  const repo = (folder) => ({ path: folder, name: folder.split('\\').pop(), owner: folder.split('\\').at(-2), git: true, sources: ['ghq'] });
  const opened = (folder) => ({ id: folder, folder, repo: folder, branch: 'main', server: 'running', agent: null, conversations: [] });
  const snapshot = (tabs) => ({ tabs, removing: [], repoUsed: {}, usage: [] });
  let update;
  const host = new Proxy({
    getState: async () => snapshot([opened(tool)]),
    getRepos: async () => ({
      seq: 1, reading: false, repos: [tool, api, novel, mine, scratch].map(repo),
      // The remote of the folder outside ghq is read; the others' are not yet.
      owners: { [novel.toLowerCase()]: { host: 'github.com', owner: 'sunsetoftanahlot' } },
      ownerTypes: { 'github.com/me': 'user' },
    }),
    getWorktrees: async (folder) => [{ path: folder, branch: 'main', main: true }],
    github: async () => null,
    pullRequests: async () => ({ pulls: {}, heads: {} }),
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  // The last run folded one's own account among the other repositories.
  const { document, window } = await loadSidebar({ host, localStorageValues: { otherOwnersFolded: ['github.com/me'] } });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  await new Promise((resolve) => setImmediate(resolve));
  const owners = (section) => document.querySelectorAll(`#${section}-tree .row.owner`);
  const names = (rows) => rows.map((row) => row.querySelector('.name').textContent);
  const ownerRow = (section, name) => owners(section).find((row) => row.querySelector('.name').textContent === name);

  assert.deepEqual(names(owners('open')), ['acme']);
  assert.deepEqual(names(repoRows(document, 'open')), ['tool']);
  // One's own account first, then the others by name; the folder outside ghq under its remote's
  // owner, and the one with neither last.
  assert.deepEqual(names(owners('other')), ['me', 'acme', 'sunsetoftanahlot', 'Local']);
  assert.equal(ownerRow('other', 'me').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(names(repoRows(document, 'other')), ['api', 'novel-writing', 'scratch']);
  assert.equal(ownerRow('other', 'acme').querySelector('.owner-count').textContent, '1');
  assert.match(ownerRow('other', 'Local').title, /No owner found in the remote address or ghq folder/);
  assert.equal(document.getElementById('other-count').textContent, '4');
  // The owner is on the row above; the WSL tag stays on the repository's.
  for (const row of [...repoRows(document, 'open'), ...repoRows(document, 'other')]) assert.equal(row.querySelector('.detail'), null);
  assert.equal(repoRows(document, 'other')[0].querySelector('.tag').textContent, 'WSL');

  // Folding acme in the open section leaves it as it is in the other, and shows the state of its tabs.
  ownerRow('open', 'acme').click();
  assert.equal(ownerRow('open', 'acme').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(repoRows(document, 'open'), []);
  assert.ok(ownerRow('open', 'acme').querySelector('.dot.idle'));
  assert.deepEqual(names(repoRows(document, 'other')), ['api', 'novel-writing', 'scratch']);

  // A tab opening in WSL's acme/api brings it under the same owner, which unfolds to show it.
  update(snapshot([opened(tool), opened(api)]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(names(owners('open')), ['acme']);
  assert.equal(ownerRow('open', 'acme').getAttribute('aria-expanded'), 'true');
  assert.deepEqual(names(repoRows(document, 'open')), ['api', 'tool']);
  assert.deepEqual(names(owners('other')), ['me', 'sunsetoftanahlot', 'Local']);

  // The filter matches an owner's name, and shows all its repositories.
  const filter = document.getElementById('filter');
  filter.value = 'sunset';
  filter.dispatchEvent({ type: 'input' });
  assert.deepEqual(names(owners('other')), ['sunsetoftanahlot']);
  assert.deepEqual(names(repoRows(document, 'other')), ['novel-writing']);
  assert.equal(document.getElementById('open-section').hidden, true);
  filter.value = 'acme';
  filter.dispatchEvent({ type: 'input' });
  assert.deepEqual(names(repoRows(document, 'open')), ['api', 'tool']);
});

test('a click that goes to a tab clears the filter, and one that only expands a repository keeps it', async (t) => {
  const tool = 'C:\\ghq\\github.com\\acme\\tool';
  const dotfiles = 'C:\\ghq\\github.com\\me\\dotfiles';
  const repo = (folder) => ({ path: folder, name: folder.split('\\').pop(), owner: folder.split('\\').at(-2), git: true, sources: ['ghq'] });
  const main = (folder) => [{ path: folder, branch: 'main', main: true }];
  const opened = [];
  const host = new Proxy({
    getState: async () => ({ tabs: [], removing: [], repoUsed: {}, usage: [] }),
    getRepos: async () => ({ seq: 1, reading: false, repos: [tool, dotfiles].map(repo),
      worktrees: { [tool.toLowerCase()]: main(tool), [dotfiles.toLowerCase()]: main(dotfiles) } }),
    getWorktrees: async (folder) => main(folder),
    github: async () => null,
    pullRequests: async () => ({ pulls: {}, heads: {} }),
    open: (folder) => { opened.push(folder); },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document, window } = await loadSidebar({ host });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  await new Promise((resolve) => setImmediate(resolve));
  const names = () => repoRows(document, 'other').map((row) => row.querySelector('.name').textContent).sort();
  const filter = document.getElementById('filter');
  const search = (text) => {
    filter.value = text;
    filter.dispatchEvent({ type: 'input' });
  };
  assert.deepEqual(names(), ['dotfiles', 'tool']);

  // Expanding or collapsing a repository is still part of the search.
  search('tool');
  assert.deepEqual(names(), ['tool']);
  repoRows(document, 'other')[0].click();
  assert.equal(filter.value, 'tool');
  assert.deepEqual(names(), ['tool']);

  // Opening a worktree ends it: the whole tree shows again.
  search('dotfiles');
  assert.deepEqual(names(), ['dotfiles']);
  const worktree = document.querySelectorAll('.row.worktree').find((row) => row.dataset.folder === dotfiles);
  assert.ok(worktree, 'the matching repository opens up to show its worktree');
  worktree.click();
  assert.deepEqual(opened, [dotfiles]);
  assert.equal(filter.value, '');
  assert.deepEqual(names(), ['dotfiles', 'tool']);

  // Esc in the field still clears it.
  search('tool');
  filter.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(filter.value, '');
  assert.deepEqual(names(), ['dotfiles', 'tool']);
});

test('cloning and adding a worktree reveal only their own section and refresh expanded repositories', async (t) => {
  const folder = (name) => path.join(path.parse(process.cwd()).root, 'ghq', 'github.com', 'acme', name);
  const tool = folder('tool');
  const api = folder('api');
  const reads = [];
  let added, cloned;
  const host = new Proxy({
    getState: async () => ({
      tabs: [{ id: 'tab', folder: tool, repo: tool, branch: 'main', server: 'running', agent: null, conversations: [] }],
      removing: [], repoUsed: {}, usage: [],
    }),
    getRepos: async () => ({ seq: 1, reading: false, repos: [tool, api].map((file) => ({
      path: file, name: path.basename(file), owner: 'acme', git: true, sources: ['ghq'],
    })) }),
    getWorktrees: async (file) => {
      reads.push(file);
      return [{ path: file, branch: 'main', main: true }];
    },
    github: async () => null,
    pullRequests: async () => ({ pulls: {}, heads: {} }),
    onCloned: (callback) => { cloned = callback; },
    onWorktreeAdded: (callback) => { added = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document, window } = await loadSidebar({ host, localStorageValues: {
    foldedSections: ['open', 'other'], openOwnersFolded: ['github.com/acme'], otherOwnersFolded: ['github.com/acme'],
  } });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  const shown = (section) => document.querySelectorAll(`#${section}-tree .row.worktree`).map((row) => row.dataset.folder);
  assert.deepEqual(shown('open'), []);
  assert.deepEqual(shown('other'), []);
  reads.length = 0;
  await cloned(api);
  assert.deepEqual(shown('other'), [api]);
  assert.deepEqual(shown('open'), []);
  await added(tool);
  assert.deepEqual(shown('open'), [tool]);
  await cloned(api);
  assert.deepEqual(reads, [api, tool, api]);
});

test('a page that is being left draws no answer that arrives later', async () => {
  const tool = 'C:\\ghq\\github.com\\acme\\tool';
  for (const left of [false, true]) {
    let answer;
    const host = new Proxy({
      getState: async () => ({ tabs: [{ id: 'tab', folder: tool, repo: tool, branch: 'main', server: 'running', agent: null, conversations: [] }], removing: [], repoUsed: {}, usage: [] }),
      getRepos: async () => ({ seq: 1, reading: false, repos: [{ path: tool, name: 'tool', owner: 'acme', git: true, sources: ['ghq'] }] }),
      getWorktrees: () => new Promise((resolve) => { answer = resolve; }),
      github: async () => null,
    }, { get: (target, key) => target[key] || (() => {}) });
    const { document, window } = await loadSidebar({ host });
    await new Promise((resolve) => setImmediate(resolve));
    if (left) window.dispatchEvent({ type: 'beforeunload' });
    answer([{ path: tool, branch: 'main', main: true }, { path: `${tool}-topic`, branch: 'topic' }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(document.querySelectorAll('#open-tree .row.worktree').some((row) => row.dataset.folder === `${tool}-topic`), !left);
  }
});

test('ending a search on an open tab unfolds the rows above it, which the filter had opened up', async (t) => {
  const tool = 'C:\\ghq\\github.com\\acme\\tool';
  const tab = { id: 'tab', folder: tool, repo: tool, branch: 'main', server: 'running', agent: null, conversations: [] };
  const activated = [];
  const host = new Proxy({
    getState: async () => ({ tabs: [tab], removing: [], repoUsed: {}, usage: [] }),
    getRepos: async () => ({ seq: 1, reading: false, repos: [{ path: tool, name: 'tool', owner: 'acme', git: true, sources: ['ghq'] }],
      worktrees: { [tool.toLowerCase()]: [{ path: tool, branch: 'main', main: true }] } }),
    getWorktrees: async (folder) => [{ path: folder, branch: 'main', main: true }],
    github: async () => null,
    pullRequests: async () => ({ pulls: {}, heads: {} }),
    activate: (id) => { activated.push(id); },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document, window } = await loadSidebar({ host });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  await new Promise((resolve) => setImmediate(resolve));
  const owner = () => document.querySelectorAll('#open-tree .row.owner')[0];
  const worktree = () => document.querySelectorAll('#open-tree .row.worktree').find((row) => row.dataset.folder === tool);
  const toggle = document.getElementById('open-toggle');

  // The repository, its owner, and the section, each folded by hand.
  repoRows(document, 'open')[0].click();
  owner().click();
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(worktree(), undefined);

  // The filter opens them all up while it is on.
  const filter = document.getElementById('filter');
  filter.value = 'tool';
  filter.dispatchEvent({ type: 'input' });
  assert.ok(worktree());

  // Going to the tab clears it, and the row gone to stays in view.
  worktree().click();
  assert.deepEqual(activated, ['tab']);
  assert.equal(filter.value, '');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(owner().getAttribute('aria-expanded'), 'true');
  assert.equal(repoRows(document, 'open')[0].getAttribute('aria-expanded'), 'true');
  assert.ok(worktree());
});

test('a repository whose remote git failed to read keeps its GitHub icon, and is not read again on every render', async (t) => {
  const repo = path.join(path.parse(process.cwd()).root, 'repos', 'worktabs');
  const key = repo.toLowerCase();
  const folders = [{ path: repo, branch: 'topic', main: true }];
  const snapshot = { tabs: [{ id: 'tab', folder: repo, repo, branch: 'topic', server: 'running', conversations: [] }], removing: [], repoUsed: {}, usage: [] };
  let update;
  let reads = 0;
  let pullReads = 0;
  const host = new Proxy({
    getState: async () => snapshot,
    getRepos: async () => ({ seq: 1, reading: false, repos: [{ path: repo, name: 'worktabs', owner: 'owner', git: true, sources: ['ghq'] }],
      worktrees: { [key]: folders }, providers: { [key]: 'github' } }),
    getWorktrees: async () => folders,
    github: async () => { reads++; return { error: 'git timed out' }; },
    pullRequests: async () => { pullReads++; return null; },
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, property) => target[property] || (() => {}) });
  const { document, window } = await loadSidebar({ host });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.ok(document.querySelector('.row.repo .gh-mark'), 'the icon still brings up the GitHub buttons');
  assert.equal(pullReads, 0, 'the pull requests wait for the repository');
  update(snapshot);
  update(snapshot);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.ok(document.querySelector('.row.repo .gh-mark'));
});

test('new githubHosts make the expanded repositories read their remotes again', async (t) => {
  const repo = path.join(path.parse(process.cwd()).root, 'repos', 'tool');
  const key = repo.toLowerCase();
  const folders = [{ path: repo, branch: 'main', main: true }];
  const snapshot = { tabs: [{ id: 'tab', folder: repo, repo, branch: 'main', server: 'running', conversations: [] }], removing: [], repoUsed: {}, usage: [] };
  let forget;
  let onGithub = false;
  let reads = 0;
  const host = new Proxy({
    getState: async () => snapshot,
    getRepos: async () => ({ seq: 1, reading: false, repos: [{ path: repo, name: 'tool', owner: 'acme', git: true, sources: ['ghq'] }],
      worktrees: { [key]: folders } }),
    getWorktrees: async () => folders,
    github: async () => { reads++; return onGithub ? { url: 'https://git.example.co.jp/acme/tool', slug: 'acme/tool', remote: 'origin' } : null; },
    pullRequests: async () => ({ pulls: {}, heads: {} }),
    onForgetGithub: (callback) => { forget = callback; },
  }, { get: (target, property) => target[property] || (() => {}) });
  const { document, window } = await loadSidebar({ host });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(document.querySelector('.row.repo .gh-mark'), null, 'read as outside GitHub');
  // Settings saved the host: the answer kept from before is dropped and read again.
  onGithub = true;
  forget();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.ok(document.querySelector('.row.repo .gh-mark'), 'now on GitHub');
});

test('startup replies cannot replace newer open or closed tab state', async (t) => {
  for (const delayed of ['repos', 'tabs']) {
    for (const open of [true, false]) {
      await t.test(`${delayed} reply arrives after a tab ${open ? 'opens' : 'closes'}`, async () => {
        const repo = '/repos/worktabs';
        const tab = { id: 'tab', folder: repo, repo, branch: 'main', server: 'running', conversations: [] };
        const snapshot = (tabs) => ({ tabs, removing: [], repoUsed: {}, usage: [] });
        const initial = snapshot(open ? [] : [tab]);
        const latest = snapshot(open ? [tab] : []);
        const catalog = { seq: 1, repos: [{ path: repo, name: 'worktabs', owner: 'owner', git: true, sources: ['ghq'] }], reading: false,
          worktrees: { [repo]: [{ path: repo, branch: 'main', main: true }] } };
        let reply;
        const pending = new Promise((resolve) => { reply = resolve; });
        let update;
        const host = new Proxy({
          getState: () => delayed === 'tabs' ? pending : Promise.resolve(initial),
          getRepos: () => delayed === 'repos' ? pending : Promise.resolve(catalog),
          getWorktrees: async () => catalog.worktrees[repo],
          github: async () => null,
          onUpdate: (callback) => { update = callback; },
        }, { get: (target, key) => target[key] || (() => {}) });
        const { document } = await loadSidebar({ host });
        update(latest);
        reply(delayed === 'tabs' ? initial : catalog);
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(document.getElementById('open-section').hidden, !open);
        assert.equal(repoRows(document, 'open').length, open ? 1 : 0);
        assert.equal(repoRows(document, 'other').length, open ? 0 : 1);
        assert.equal(document.querySelectorAll('#open-tree .row.worktree').length, open ? 1 : 0);
      });
    }
  }
});

test('GitHub reads and pending CI preserve live badges and archive clicks', async (t) => {
  const repo = path.join(path.parse(process.cwd()).root, 'repos', 'worktabs');
  const key = repo.toLowerCase();
  const id = 'tab';
  const store = new ConversationStore();
  let server = 'starting';
  let update;
  const snapshot = () => ({ tabs: [{ id, folder: repo, repo, branch: 'main', server,
    agent: store.tabState(id), conversations: store.conversations(id) }], removing: [], repoUsed: {},
    counts: { working: store.inState('working', [id]).length, waiting: store.inState('waiting', [id]).length } });
  const event = (threadId, state) => store.handleCodex(id, { threadId, state, conversation: true,
    title: threadId, cwd: repo }, 'proc');
  event('one', 'idle');
  event('two', 'idle');
  store.on('change', () => update?.(snapshot()));
  const head = '1234567890abcdef';
  const folders = [{ path: repo, main: true, branch: 'main', head }];
  let finishGithub;
  let finishChecks;
  const github = new Promise((resolve) => { finishGithub = resolve; });
  const checks = new Promise((resolve) => { finishChecks = resolve; });
  let reads = 0;
  const archived = [];
  const host = new Proxy({
    getState: async () => snapshot(),
    getRepos: async () => ({ seq: 1, reading: false,
      repos: [{ path: repo, name: 'worktabs', owner: 'owner', git: true, sources: ['ghq'] }],
      worktrees: { [key]: folders }, providers: { [key]: 'github' } }),
    getWorktrees: async () => folders,
    github: () => github,
    pullRequests: () => { reads++; return checks; },
    onUpdate: (callback) => { update = callback; },
    archiveSession: (tabId, sessionId) => {
      archived.push([tabId, sessionId]);
      if (store.archive(tabId, sessionId)) update(snapshot());
    },
  }, { get: (target, property) => target[property] || (() => {}) });
  const { document, window } = await loadSidebar({ host });
  t.after(() => window.dispatchEvent({ type: 'beforeunload' }));
  const badge = () => document.querySelector('.row.worktree .dot').className;
  const rows = () => document.querySelectorAll('.row.conversation');
  const turnBadge = () => rows()[0].querySelector('.dot').className;
  assert.equal(badge(), 'dot starting');
  server = 'running';
  update(snapshot());
  assert.equal(badge(), 'dot idle');

  finishGithub({ slug: 'owner/worktabs', url: 'https://github.com/owner/worktabs', defaultBranch: 'main' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1, 'exercise GitHub PR reads rather than treating the repository as offline');
  event('one', 'working');
  assert.equal(badge(), 'dot working');
  assert.equal(turnBadge(), 'dot working');
  assert.equal(rows()[0].querySelector('button.gh'), null, 'a working conversation cannot be archived');
  finishChecks({ pulls: {}, heads: { [head]: { oid: head, state: 'pending', total: 1, at: Date.now(),
    runs: [{ name: 'CI', state: 'pending', ref: 'refs/heads/main', at: Date.now() }] } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(document.querySelector('.row.worktree .head-checks'));
  assert.equal(turnBadge(), 'dot working');

  event('one', 'waiting');
  assert.equal(badge(), 'dot waiting');
  assert.equal(turnBadge(), 'dot waiting');
  event('one', 'idle');
  assert.equal(badge(), 'dot idle');
  assert.equal(turnBadge(), 'dot idle');
  const button = rows()[0].querySelector('button.gh');
  window.dispatchEvent({ type: 'pointerdown', target: button });
  event('two', 'idle');
  assert.equal(rows()[0].querySelector('button.gh'), button, 'an update cannot replace the pressed archive button');
  window.dispatchEvent({ type: 'pointerup', target: button });
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(archived, [[id, `codex:${id}:one`]]);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].querySelector('.name').textContent, 'two');
  assert.equal(store.history(id).find((entry) => entry.threadId === 'one').archived, true);
  event('one', 'idle');
  assert.equal(rows().length, 1, 'idle events do not restore an archived row');
  document.getElementById('sessions-view').click();
  const list = document.getElementById('session-list');
  list.querySelector('.session-group').click();
  assert.equal(list.querySelectorAll('.session-card').length, 1);
  assert.equal(list.querySelector('.session-name').textContent, 'two');
  document.getElementById('explorer-view').click();
  event('one', 'working');
  assert.equal(rows().length, 2, 'a new turn restores the archived row');
  assert.equal(badge(), 'dot working');
  assert.equal(turnBadge(), 'dot working');

  document.getElementById('sessions-view').click();
  assert.equal(list.querySelectorAll('.session-card').length, 2);
  assert.equal(list.querySelectorAll('.archive-session').length, 1);
  list.querySelector('.archive-session').click();
  assert.deepEqual(archived.at(-1), [id, `codex:${id}:two`]);
  assert.equal(store.history(id).find((entry) => entry.threadId === 'two').archived, true);
  assert.equal(list.querySelectorAll('.session-card').length, 1);
  assert.equal(list.querySelector('.session-name').textContent, 'one');
  document.getElementById('explorer-view').click();
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].querySelector('.name').textContent, 'one');
});

test('the open repositories section renders worktree and agent rows when unfolded', async () => {
  const repo = 'C:\\repos\\worktabs';
  const folder = 'C:\\repos\\worktabs-codex';
  const repoKey = repo.toLowerCase();
  const revealed = [];
  const closed = [];
  let update;
  let extensionsOpened = 0;
  const host = {
    getState: async () => ({
      tabs: [
        {
          id: 'tab-1',
          name: 'worktabs-codex',
          branch: 'codex-support',
          repo,
          folder,
          server: 'running',
          error: null,
          agent: 'working',
          provider: 'codex',
          unread: false,
          active: false,
          conversations: [
            { id: 'claude-1', state: 'done', since: Date.now() - 1000, title: 'Claude pass', agent: 'claude', cwd: folder, unread: true },
            { id: 'codex-1', state: 'working', since: Date.now() - 120000, title: 'Codex pass', prompt: 'Latest Codex task', agent: 'codex', cwd: folder },
            { id: 'codex-2', state: 'idle', since: Date.now(), title: 'Saved Codex thread', agent: 'codex', cwd: folder },
          ],
        },
      ],
      update: null,
      removing: [],
      repoUsed: {},
      usage: [],
      theme: null,
      counts: { waiting: 0, working: 1 },
    }),
    getRepos: async () => ({
      seq: 1,
      repos: [{ path: repo, name: 'worktabs', owner: 'acme', git: true, sources: ['ghq'] }],
      reading: false,
      visibility: {},
      providers: { [repoKey]: 'github' },
      uncloned: [],
      approved: {},
      worktrees: { [repoKey]: [{ path: folder, branch: 'codex-support', main: false }] },
    }),
    getWorktrees: async () => [{ path: folder, branch: 'codex-support', main: false }],
    github: async () => null,
    pullRequests: async () => ({ pulls: {}, heads: {} }),
    revealSession: (tabId, sessionId) => revealed.push({ tabId, sessionId }),
    activate() {},
    addWorktree() {},
    archiveSession() {},
    close() {},
    closeTabs: async (...args) => { closed.push(args); return true; },
    open() {},
    openChecks() {},
    openGithub() {},
    openIssue() {},
    openPull() {},
    removeWorktree() {},
    resetWidth: async () => null,
    showAddMenu() {},
    showExtensions: () => extensionsOpened++,
    showRepoMenu() {},
    showTabMenu() {},
    showWorktreeMenu() {},
    startResize: async () => null,
    endResize: async () => null,
    resize() {},
    dismissUpdate() {},
    startUpdate() {},
    cancelUpdate() {},
    onCloned() {},
    onForgetGithub() {},
    onReloadWorktrees() {},
    onRepos() {},
    onUpdate(fn) { update = fn; },
    onWorktreeAdded() {},
  };
  const { document, window } = await loadSidebar({ localStorageValues: { foldedSections: ['open'] }, host });

  assert.equal(document.getElementById('extension-manager'), null, 'the gear is the one way into Settings');
  // An update that needs a look links to Settings > Extensions; one in progress does not.
  const tabState = await host.getState();
  const extensionsLink = () => document.querySelectorAll('#update button').find((button) => button.textContent === 'Extensions and updates');
  for (const status of ['available', 'failed', 'applying']) {
    update({ ...tabState, update: { status, items: [{ name: 'Codex', from: '1.0.0', to: '2.0.0' }] } });
    if (status === 'applying') assert.equal(extensionsLink(), undefined);
    else extensionsLink().click();
  }
  assert.equal(extensionsOpened, 2);
  update({ ...tabState, update: null });

  assert.equal(document.getElementById('open-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(document.querySelectorAll('#open-tree .row.worktree').length, 0);

  document.getElementById('open-toggle').click();

  const worktrees = document.querySelectorAll('#open-tree .row.worktree');
  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].querySelector('.name').textContent, 'codex');
  assert.equal(worktrees[0].querySelectorAll('.agent-icon').length, 0);

  const conversations = document.querySelectorAll('#open-tree .row.conversation');
  assert.equal(conversations.length, 3);
  assert.ok(conversations[0].querySelector('.agent-icon.claude'));
  assert.ok(conversations[1].querySelector('.agent-icon.codex'));
  assert.ok(conversations[2].querySelector('.agent-icon.codex'));
  assert.ok(conversations[1].title.includes('Last prompt: Latest Codex task'));
  assert.equal(conversations[1].querySelector('.elapsed').textContent, '2 min');

  conversations[1].click();
  conversations[2].click();
  assert.deepEqual(revealed, [{ tabId: 'tab-1', sessionId: 'codex-1' }, { tabId: 'tab-1', sessionId: 'codex-2' }]);
  const pressed = document.querySelector('.row.worktree');
  window.dispatchEvent({ type: 'pointerdown', target: pressed });
  const changed = await host.getState();
  changed.tabs[0].branch = 'changed-during-press';
  update(changed);
  assert.equal(document.querySelector('.row.worktree'), pressed);
  window.dispatchEvent({ type: 'pointerup', target: pressed });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.notEqual(document.querySelector('.row.worktree'), pressed);
  assert.ok(document.querySelector('.row.worktree').title.includes('changed-during-press'));
  document.querySelector('.close-all').click();
  await new Promise((resolve) => setImmediate(resolve));
  document.querySelector('.close-all').click();
  assert.deepEqual(closed.map(([path, ids]) => [path, [...ids]]), [[repo, ['tab-1']]]);

});

test('Sessions orders parent cards across checkouts by submitted prompts alone', () => {
  const { sessionCards } = require('../src/sidebar/model');
  const repo = path.win32.join('C:\\', 'src', 'demo');
  const wsl = path.win32.join('\\\\wsl.localhost\\Ubuntu', 'home', 'test', 'demo');
  const row = (id, state, lastPromptAt) => ({ id, threadId: id, state, lastPromptAt, since: 88, unread: state === 'done' });
  const dates = require('../src/sidebar/session-dates').createSessionDates('en');
  const rows = sessionCards([
    { id: 'a', folder: repo, repo, branch: 'main', conversations: [
      row('idle', 'idle', 3), row('parent', 'working', 1),
      { ...row('child', 'waiting', 10), subagent: true, parentThreadId: 'parent' },
      row('legacy', 'error'), row('older', 'working'),
    ] },
    { id: 'b', folder: wsl, repo: wsl, branch: 'main', conversations: [row('result', 'done', 2)] },
  ]);
  const cards = dates.groups(rows, dates.day(new Date())).flatMap((group) => group.rows);
  assert.deepEqual(cards.map((card) => card.conversation.id), ['idle', 'result', 'parent', 'legacy', 'older']);
  assert.equal(cards[2].state, 'waiting');
  assert.equal(cards[2].children.length, 1);
  assert.equal(cards[1].branch, cards[0].branch);
  assert.notEqual(cards[1].repo, cards[0].repo);
});

test('Sessions archives only the eligible card in the filtered worktree without opening it', async () => {
  const states = ['done', 'idle', 'error', 'working', 'waiting'];
  const tabs = states.map((state, index) => ({
    id: 'tab' + index, folder: path.join('src', 'demo' + index), branch: 'branch' + index, server: 'running',
    conversations: [{ id: 'same', agent: 'claude', title: 'Review', state, unread: state === 'done', lastPromptAt: Date.now() }],
  }));
  const archived = [];
  const opened = [];
  const snapshot = () => ({ tabs: structuredClone(tabs), repoUsed: {}, removing: [] });
  let update;
  const host = new Proxy({
    getState: async () => snapshot(), getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    getWorktrees: async () => [], github: async () => null, onUpdate: (callback) => { update = callback; },
    archiveSession: (...ids) => archived.push(ids), revealSession: (...ids) => opened.push(ids),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, localStorageValues: { showSessions: true } });
  const list = document.getElementById('session-list');
  const actions = () => list.querySelectorAll('.archive-session');
  assert.equal(actions().length, 3);
  assert.equal(list.querySelector('.session-card button'), null);
  assert.equal(list.querySelector('.session-shortcut .archive-session'), null);
  for (const row of list.querySelectorAll('.session-row')) {
    const branch = row.querySelector('.session-meta').textContent;
    assert.equal(!!row.querySelector('.archive-session'), /branch[012]/.test(branch));
  }

  const filter = document.getElementById('filter');
  filter.value = 'branch2';
  filter.dispatchEvent({ type: 'input' });
  assert.equal(actions().length, 1);
  const button = actions()[0];
  assert.equal(button.title, 'Archive (take off the list)');
  button.focus();
  tabs[2].conversations[0].title = 'Updated review';
  update(snapshot());
  assert.equal(actions()[0], button);
  assert.match(button.getAttribute('aria-label'), /Updated review/);
  assert.equal(document.activeElement, button);
  tabs[2].conversations[0].state = 'working';
  update(snapshot());
  assert.equal(actions().length, 0);
  assert.equal(document.activeElement, list.querySelector('.session-card'));
  tabs[2].conversations[0].state = 'idle';
  update(snapshot());
  actions()[0].focus();
  actions()[0].click();
  assert.deepEqual(archived, [['tab2', 'same']]);
  assert.deepEqual(opened, []);
  tabs[2].conversations = [];
  update(snapshot());
  assert.equal(list.querySelector('.session-group'), null);
  assert.equal(document.activeElement, filter);
});

test('Sessions updates repository visibility on cards and Needs attention shortcuts', async () => {
  const repo = path.join('Team', 'app');
  const loose = path.join('notes', 'app');
  const lastPromptAt = Date.now();
  const tabs = [
    { folder: path.join('Team', 'app-fix'), repo },
    { folder: loose, repo: null },
  ].map((tab, i) => ({
    ...tab, id: String(i), branch: 'fix', server: 'running',
    conversations: [{ id: 'thread', title: 'Review', state: 'waiting', lastPromptAt, since: 1, agent: 'codex' }],
  }));
  let publish;
  const host = new Proxy({
    getState: async () => ({ tabs, repoUsed: {}, removing: [] }),
    getRepos: async () => ({ seq: 1, repos: [] }),
    getWorktrees: async () => [], github: async () => null,
    onRepos: (callback) => { publish = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host, localStorageValues: { showSessions: true } });
  const list = document.getElementById('session-list');
  assert.equal(list.querySelector('.visibility'), null);

  publish({ seq: 2, repos: [], visibility: { [repo.toLowerCase()]: 'private', [loose]: 'private' } });
  for (const selector of ['.session-card', '.session-shortcut']) {
    const [card, folder] = list.querySelectorAll(selector);
    assert.equal(card.querySelector('.session-path').textContent, 'Team/app');
    assert.equal(card.querySelector('.visibility')?.getAttribute('aria-label'), 'Private');
    assert.equal(card.querySelector('.visibility path').getAttribute('d'), ICONS.lock[1][1].d);
    assert.match(card.getAttribute('aria-label'), /GitHub: Private/);
    assert.equal(folder.querySelector('.visibility'), null);
  }

  publish({ seq: 3, repos: [], visibility: { [repo.toLowerCase()]: 'internal' } });
  assert.equal(list.querySelector('.session-card .visibility path').getAttribute('d'), ICONS.building[0][1].d);

  publish({ seq: 4, repos: [], visibility: { [repo.toLowerCase()]: 'public' } });
  assert.equal(list.querySelector('.visibility'), null);
  assert.doesNotMatch(list.querySelector('.session-card').getAttribute('aria-label'), /Private/);
});

test('Sessions shows SSH aliases for duplicate and single repository names', async () => {
  // Equal prompt times keep the cards in tab order across clock ticks.
  const lastPromptAt = Date.now();
  const tabs = ['ssh://wsl-here/home/dev/app', 'ssh://lab/home/dev/app', 'ssh://build/home/dev/docs'].map((folder, i) => ({
    id: String(i), folder, repo: folder, branch: 'main', server: 'running',
    conversations: [{ id: 'thread', title: 'Review', state: 'working', lastPromptAt, since: 1, agent: 'codex' }],
  }));
  const host = new Proxy({
    getState: async () => ({ tabs, repoUsed: {}, removing: [] }),
    getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    getWorktrees: async () => [], github: async () => null,
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  document.getElementById('sessions-view').click();
  const list = document.getElementById('session-list');
  const paths = list.querySelectorAll('.session-path').map((node) => node.textContent);
  assert.deepEqual(paths, ['dev/app', 'dev/app', 'docs']);
  assert.deepEqual(list.querySelectorAll('.session-wsl').map((node) => node.textContent), ['SSH · wsl-here', 'SSH · lab', 'SSH · build']);
  for (const card of list.querySelectorAll('.session-card')) {
    assert.match(card.title, /SSH · /);
    assert.match(card.textContent, /SSH · .*main/);
  }
});

test('Sessions filters across repositories and preserves search, folds, scroll and the exact reveal target', async () => {
  const local = path.join('home', 'one', 'demo');
  const wsl = path.win32.join('\\\\wsl.localhost\\Ubuntu', 'home', 'two', 'demo');
  const tab = (id, folder, branch, title, state = 'waiting') => ({
    id, folder, branch, repo: folder, server: 'running',
    conversations: [{ id: 'same', title, state, since: 1, agent: 'codex' }],
  });
  const tabs = [tab('a', local, 'feature', 'First'), tab('b', wsl, 'main', 'Second', 'done'),
    tab('c', path.join('home', 'three'), 'main', 'Archive', 'idle')];
  const now = new Date().setHours(12, 0, 0, 0);
  for (const [index, tab] of tabs.entries()) tab.conversations[0].lastPromptAt = now - index;
  tabs[1].conversations[0].unread = true;
  for (let i = 0; i < 18; i++) tabs[0].conversations.push({ id: 'old' + i, agent: 'claude', title: 'Saved ' + i, state: 'idle' });
  const revealed = [];
  let update;
  const snapshot = () => ({ tabs: structuredClone(tabs), repoUsed: {}, removing: [] });
  const host = new Proxy({
    getState: async () => snapshot(), getRepos: async () => ({ seq: 1, repos: [], reading: false }),
    getWorktrees: async () => [], github: async () => null, revealSession: (...ids) => revealed.push(ids),
    onUpdate: (callback) => { update = callback; },
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document, localStorage } = await loadSidebar({ host });
  const byId = (id) => document.getElementById(id);
  const list = byId('session-list');
  const search = (value) => {
    byId('filter').value = value;
    byId('filter').dispatchEvent({ type: 'input' });
  };
  const cards = () => list.querySelectorAll('.session-card');
  const shortcuts = () => list.querySelectorAll('.session-shortcut');
  const firstThree = () => cards().slice(0, 3).map((card) => card.querySelector('.session-name').textContent);
  search('feature');
  assert.equal(byId('repo-actions').hidden, false);
  byId('sessions-view').click();
  assert.equal(byId('repos').hidden, true);
  assert.equal(byId('repo-actions').hidden, true);
  assert.equal(localStorage.getItem('showSessions'), 'true');
  assert.equal(byId('filter').value, '');
  assert.deepEqual(firstThree(), ['First', 'Second', 'Archive']);
  assert.equal(cards().length, 3);
  const unknown = () => list.querySelectorAll('.session-group').at(-1);
  assert.equal(unknown().textContent, '▸ Date unknown (18)');
  const state = (name) => byId('session-counts').querySelectorAll('button').find((button) => button.querySelector('.dot.' + name));
  const clear = byId('session-counts').querySelector('.session-clear');
  assert.equal(clear.disabled, true);
  const idle = state('idle');
  idle.click();
  assert.equal(cards().length, 19);
  assert.equal(clear.disabled, false);
  idle.click();
  assert.equal(cards().length, 3);
  assert.equal(clear.disabled, true);
  // States add up, and the clear button turns them all off at once.
  state('waiting').click();
  state('done').click();
  assert.deepEqual(firstThree(), ['First', 'Second']);
  assert.equal(state('waiting').getAttribute('aria-pressed'), 'true');
  assert.equal(state('done').getAttribute('aria-pressed'), 'true');
  clear.focus();
  clear.click();
  assert.equal(cards().length, 3);
  assert.equal(state('waiting').getAttribute('aria-pressed'), 'false');
  assert.equal(state('done').getAttribute('aria-pressed'), 'false');
  assert.equal(clear.disabled, true);
  assert.equal(document.activeElement, state('waiting'));
  assert.match(cards()[0].textContent, /one\/demo/);
  assert.match(cards()[1].textContent, /WSL · Ubuntu.*two\/demo.*main/);
  assert.equal(shortcuts().length, 1);
  const waiting = byId('session-counts').querySelector('button');
  assert.ok(waiting.querySelector('.dot.waiting'));
  assert.equal(waiting.querySelector('.session-count').classList.contains('empty'), false);
  assert.equal(waiting.textContent, '1');
  assert.ok(byId('session-counts').querySelector('.session-count.empty .dot.working'));
  assert.ok(cards()[0].querySelector('.dot.waiting'));
  shortcuts()[0].click();
  const result = cards()[1];
  list.scrollTop = 24;
  result.focus();
  result.dispatchEvent({ type: 'pointerover' });
  result.click();
  assert.deepEqual(revealed, [['a', 'same'], ['b', 'same']]);
  assert.match(result.textContent, /unread/);
  tabs[1].active = true;
  Object.assign(tabs[1].conversations[0], { unread: false, shown: true });
  update(snapshot());
  list.dispatchEvent({ type: 'pointerleave' });
  assert.equal(cards()[1], result);
  assert.equal(result.getAttribute('aria-current'), 'true');
  assert.match(result.textContent, /Idle/);
  assert.equal(document.activeElement, result);
  assert.equal(list.scrollTop, 24);
  tabs[0].conversations[0].state = 'working';
  tabs[2].conversations[0].state = 'error';
  update(snapshot());
  assert.equal(shortcuts().length, 0);
  assert.equal(waiting.textContent, '0');
  assert.deepEqual(firstThree(), ['First', 'Second', 'Archive']);
  tabs[2].conversations[0].lastPromptAt = now + 1;
  update(snapshot());
  assert.deepEqual(firstThree(), ['Archive', 'First', 'Second']);
  assert.equal(cards()[2], result);
  assert.equal(document.activeElement, result);
  assert.equal(list.scrollTop, 24);
  waiting.click();
  assert.equal(cards().length, 0);
  waiting.click();
  search('Saved 17');
  assert.equal(cards().length, 1);
  assert.match(cards()[0].textContent, /Saved 17/);
  search('');
  assert.equal(cards().length, 3);
  assert.deepEqual(firstThree(), ['Archive', 'First', 'Second']);
  unknown().click();
  assert.equal(cards().length, 21);
  byId('explorer-view').click();
  assert.equal(byId('filter').value, 'feature');
  assert.equal(byId('repo-actions').hidden, false);
  const restored = await loadSidebar({ host, localStorageValues: {
    showSessions: true, sessionFolds: JSON.parse(localStorage.getItem('sessionFolds')),
  } });
  assert.equal(restored.document.getElementById('repos').hidden, true);
  assert.equal(restored.document.querySelectorAll('.session-card').length, 21);
  for (const row of tabs[0].conversations) row.lastPromptAt = now;
  update(snapshot());
  assert.equal(restored.document.querySelectorAll('.session-card').length, 21);
  assert.equal(restored.document.querySelectorAll('.session-group').length, 1);
  const past = new Date().setDate(new Date().getDate() - 46);
  tabs[0].conversations = [{ id: 'need', agent: 'claude', title: 'Question', lastPromptAt: past, state: 'waiting' }];
  update(snapshot());
  const sidebar = restored.document;
  assert.equal(sidebar.querySelectorAll('.session-card').length, 2);
  assert.equal(sidebar.querySelectorAll('.session-shortcut').length, 1);
  assert.ok(sidebar.querySelector('.session-group .dot.waiting'));
  sidebar.querySelectorAll('.session-group').at(-1).click();
  assert.equal(sidebar.querySelectorAll('.session-card').length, 3);
});

test('the repository message shows the new distribution card, and its answer goes to the main process', async () => {
  const state = { tabs: [], removing: [], repoUsed: {}, usage: [] };
  const answers = [];
  let repos;
  const host = new Proxy({
    getState: async () => state,
    getRepos: async () => ({ seq: 1, repos: [], reading: false, newDistros: ['Debian', 'Kali'] }),
    onRepos: (callback) => { repos = callback; },
    answerDistro: (...args) => answers.push(args),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const card = document.getElementById('new-distro');
  assert.equal(card.hidden, false);
  assert.equal(card.querySelector('.distro-items .name').textContent, 'Debian');
  card.querySelector('.update-actions .primary').click();
  assert.deepEqual(answers, [['Debian', true]]);
  repos({ seq: 2, repos: [], reading: false, newDistros: [] });
  assert.equal(card.hidden, true);
});

test('the tab state shows the card of failed extension installs, and × goes to the main process', async () => {
  const state = { tabs: [], removing: [], repoUsed: {}, usage: [], installFailures: [{ id: 'golang.go', target: 'win32-x64', local: true }] };
  const calls = [];
  let update;
  const host = new Proxy({
    getState: async () => state,
    getRepos: async () => ({ seq: 1, repos: [] }),
    onUpdate: (callback) => { update = callback; },
    dismissInstallFailures: () => calls.push('dismiss'),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const card = document.getElementById('install-failures');
  assert.equal(card.hidden, false);
  assert.equal(card.querySelector('.update-items .name').textContent, 'golang.go');
  card.querySelector('.close').click();
  assert.deepEqual(calls, ['dismiss']);
  update({ ...state, installFailures: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(card.hidden, true);
});

test('a manual refresh replaces a worktree list read before the worktree was removed', async () => {
  const repo = '/src/demo';
  const task = repo + '-task';
  const tab = { id: 'main', folder: repo, repo, branch: 'main', server: 'running', active: true,
    conversations: [{ id: 'chat', agent: 'codex', title: 'Fix it', state: 'idle', cwd: task, workFolders: [task] }] };
  const repos = [{ name: 'demo', path: repo, git: true, sources: ['ghq'] }];
  const main = { path: repo, branch: 'main', main: true };
  const stale = [main, { path: task, branch: 'fix/task', main: false }];
  let finish;
  const first = new Promise((resolve) => { finish = () => resolve(stale); });
  let removed = false;
  const host = new Proxy({
    getState: async () => ({ tabs: [tab], repoUsed: {}, removing: [] }),
    getRepos: async () => ({ seq: 1, repos, worktrees: { [repo]: stale } }),
    refreshRepos: async () => ({ seq: 2, repos }),
    getWorktrees: async () => removed ? [main] : first,
    worktreeCounts: async () => null, github: async () => null,
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const names = () => document.querySelectorAll('#open-tree .row.worktree').map((row) => row.querySelector('.name').textContent);
  assert.deepEqual(names(), ['main', 'task']);
  removed = true;
  document.getElementById('refresh').click();
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(names(), ['main']);
  const chat = document.querySelector('#open-tree .row.conversation');
  assert.equal(chat.querySelector('.visiting-home'), null);
  assert.equal(chat.querySelector('.moved')?.textContent, undefined);
});

test('a conversation on main is listed, and named in Sessions, under the worktree it works in once that is read', async () => {
  const repo = path.win32.join('C:\\', 'src', 'demo');
  const task = `${repo}-task`;
  const tab = {
    id: 'main', folder: repo, repo, branch: 'main', server: 'running', agent: 'working', active: true,
    conversations: [{ id: 'chat', agent: 'claude', title: 'Fix it', state: 'working', since: 0, cwd: repo, shown: true, workFolders: [task], lastPromptAt: Date.now() }],
  };
  const worktrees = [{ path: repo, branch: 'main', main: true }];
  const revealed = [];
  let update;
  let reload;
  const host = new Proxy({
    getState: async () => ({ tabs: [tab], repoUsed: {}, removing: [] }),
    getRepos: async () => ({ seq: 1, repos: [{ name: 'demo', path: repo, git: true, sources: ['ghq'] }], reading: false }),
    refreshRepos: async () => ({ seq: 2, repos: [{ name: 'demo', path: repo, git: true, sources: ['ghq'] }], reading: false }),
    getWorktrees: async () => structuredClone(worktrees), github: async () => null,
    onUpdate: (callback) => { update = callback; }, onReloadWorktrees: (callback) => { reload = callback; },
    revealSession: (...ids) => revealed.push(ids),
  }, { get: (target, key) => target[key] || (() => {}) });
  const { document } = await loadSidebar({ host });
  const names = () => document.querySelectorAll('#open-tree .row').slice(1)
    .filter((row) => !row.classList.contains('owner') && !row.classList.contains('repo')).map((row) => row.querySelector('.name').textContent);
  const conversation = () => document.querySelector('#open-tree .row.conversation');
  const branch = () => document.querySelector('.session-card').querySelector('.session-meta').textContent;
  assert.deepEqual(names(), ['main', 'Fix it']);
  document.getElementById('sessions-view').click();
  assert.match(branch(), /main/);

  worktrees.push({ path: task, branch: 'fix/task', main: false });
  await reload([repo]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(branch(), /fix\/task/);
  document.getElementById('explorer-view').click();
  assert.deepEqual(names(), ['main', 'task', 'Fix it']);
  const [main, linked] = document.querySelectorAll('#open-tree .row.worktree');
  assert.ok(main.querySelector('.dot').classList.contains('idle'));
  assert.ok(main.classList.contains('holds-shown'));
  assert.ok(linked.querySelector('.dot').classList.contains('working'));
  assert.ok(conversation().classList.contains('active'));
  assert.ok(conversation().querySelector('.visiting-home'));
  assert.equal(conversation().querySelector('.moved'), null);
  assert.match(conversation().getAttribute('aria-label'), /Opens in the main worktree's tab/);
  conversation().click();
  assert.deepEqual(revealed, [['main', 'chat']]);

  // Removing the current worktree must not move the chat to an older one.
  worktrees.pop();
  worktrees.push({ path: `${repo}-older`, branch: 'older', main: false });
  tab.conversations[0].workFolders.push(`${repo}-older`);
  await reload([repo]);
  await new Promise((resolve) => setImmediate(resolve));
  update({ tabs: [structuredClone(tab)], repoUsed: {}, removing: [] });
  assert.deepEqual(names(), ['main', 'Fix it', 'older']);
  assert.equal(conversation().querySelector('.visiting-home'), null);

  // Sessions follows a folded repository too, also when the window comes back to the front.
  const group = () => document.querySelectorAll('#open-tree .row.repo').find((row) => !row.classList.contains('owner'));
  group().click();
  assert.equal(group().getAttribute('aria-expanded'), 'false');
  assert.deepEqual(names(), []);
  document.getElementById('sessions-view').click();
  const reloaded = async (paths) => {
    await reload(paths);
    await new Promise((resolve) => setImmediate(resolve));
  };
  worktrees.push({ path: task, branch: 'fix/task', main: false });
  await reloaded([repo]);
  assert.match(branch(), /fix\/task/);
  worktrees.pop();
  await reloaded(null);
  assert.match(branch(), /main/);

  // Manual refresh also updates the branch when the project is folded.
  worktrees.push({ path: task, branch: 'fix/task', main: false });
  await reloaded([repo]);
  assert.match(branch(), /fix\/task/);
  worktrees.pop();
  document.getElementById('explorer-view').click();
  document.getElementById('refresh').click();
  await new Promise((resolve) => setImmediate(resolve));
  document.getElementById('sessions-view').click();
  assert.match(branch(), /main/);
});
