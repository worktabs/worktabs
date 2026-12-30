const assert = require('node:assert/strict');
const test = require('node:test');
const { AGENT_NAMES } = require('../src/agents/agent-names');
const { createSidebarRows } = require('../src/sidebar/rows');
const model = require('../src/sidebar/model');
const { activityText, elapsedText, sinceText } = require('../src/sidebar/time');
const { Document } = require('./support/sidebar-dom');
const { textElementFor } = require('../src/text-element');

function setup({ select = {}, state = {} } = {}) {
  const document = new Document();
  const activityClocks = new WeakMap();
  const calls = [];
  const el = textElementFor(document);
  const icon = (name) => el('span', `icon ${name}`);
  const rowButton = (name, title, click) => {
    const button = el('button', name);
    button.title = title;
    button.addEventListener('click', (event) => { event.stopPropagation(); click(); });
    return button;
  };
  const action = (name) => (...args) => calls.push([name, ...args]);
  const rows = createSidebarRows({
    state: { visibility: {}, approved: {}, removing: new Set(), ...state },
    host: Object.fromEntries(['addWorktree', 'showRepoMenu', 'open', 'activate', 'close',
      'showWorktreeMenu', 'showTabMenu', 'openIssue', 'openPull', 'openChecks', 'openGithub',
      'removeWorktree', 'reviewMessage', 'archiveSession', 'dismissQuietChildren', 'revealSession',
      'openConversationPull', 'showPullsMenu'].map((name) => [name, action(name)])),
    dom: { el, icon, logo: icon, agentIcon: (agent) => icon(agent), rowButton, activityClocks },
    select: {
      keyOf: (value) => value.toLowerCase(), sourceLabel: (value) => value,
      providerOf: () => undefined, approvedOf: () => [], approvedLines: () => [],
      mostUrgent: model.mostUrgent, folderName: (folder) => folder.name,
      branchOf: (folder) => folder.branch, badgeOf: model.badgeOf,
      pullOf: () => null, madeFrom: () => null, headChecks: () => null,
      hasBranchPage: () => false, conversationBadge: model.conversationBadge,
      conversationName: (conversation) => model.conversationName(conversation, 'New conversation'),
      movedTo: () => null, pullChecks: (pull) => pull.checks,
      checkLabel: (value) => value, checksLines: () => [], sinceText, elapsedText, activityText,
      orderedPulls: model.orderedPulls, pullLabel: model.pullLabel, ...select,
    },
    actions: { closeAll: action('closeAll'), toggle: action('toggle'), unfoldOpenSection: action('unfold'), endSearch: action('endSearch') },
    text: {
      LABELS: { waiting: 'Waiting for approval', done: 'Done', closed: 'Not open', idle: 'Idle' },
      WAITING_SHORT: 'Waiting', WSL_PATH: /^\\\\wsl\.localhost\\([^\\]+)/i,
      VISIBILITIES: { private: { icon: 'lock', label: 'Private' } },
      PULL_STATES: { merged: { icon: 'pullMerged', label: 'Merged' }, open: { icon: 'pulls', label: 'Open' },
        unknown: { icon: 'pulls', label: 'State unknown' } },
      CHECK_ICONS: { success: 'checkPassed' }, AGENT_NAMES,
    },
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_match, key) => values[key]),
    clock: () => 1000,
  });
  return { rows, calls, activityClocks };
}

test('Projects marks the main worktree with a house and shows the current branch once', () => {
  const { rows } = setup({ select: { branchOf: model.branchOf } });
  const folder = { path: '/repo', name: 'primary', main: true, branch: 'main' };
  const row = rows.renderFolder({ ...folder, tab: { server: 'running', branch: 'feature/editor' } });
  assert.equal(row.querySelector('.worktree-home').getAttribute('aria-label'), 'Main worktree');
  assert.equal(row.querySelector('.name').textContent, 'feature/editor');
  assert.equal(row.querySelector('.branch'), null);
  assert.match(row.title, /Main worktree\nBranch: feature\/editor/);
  assert.equal(rows.renderFolder({ ...folder, branch: null }).querySelector('.name').textContent, 'HEAD');
  const linked = rows.renderFolder({ ...folder, main: false, name: 'editor' });
  assert.equal(linked.querySelector('.worktree-home'), null);
  assert.equal(linked.querySelector('.name').textContent, 'editor');
  assert.equal(linked.querySelector('.branch').textContent, 'main');
});

test('Projects shows just the positive Git counts, with exact totals on hover and for screen readers', () => {
  const { rows } = setup();
  const folder = { path: '/repo', name: 'primary', main: true, branch: 'main' };
  const render = (uncommitted, unpushed) => rows.renderFolder({ ...folder, counts: { uncommitted, unpushed } });
  assert.equal(render(0, 0).querySelector('.git-counts'), null);
  assert.equal(render(1, null).querySelector('.unpushed'), null);
  assert.equal(render(0, 2).querySelector('.uncommitted'), null);
  const row = render(104, 1);
  assert.equal(row.querySelector('.uncommitted').textContent, '99+');
  assert.equal(row.querySelector('.uncommitted').getAttribute('aria-label'), '104 uncommitted files');
  assert.equal(row.querySelector('.unpushed').textContent, '1');
  assert.equal(row.querySelector('.unpushed').title, '1 unpushed commit');
  assert.match(row.title, /104 uncommitted files\n1 unpushed commit/);
});

test('Projects updates the inline time and keeps progress in the tooltip and accessible label', () => {
  const { rows, activityClocks } = setup({ select: { movedTo: () => 'feature' } });
  const row = rows.renderConversation({ id: 'tab' }, {
    id: 'thread', agent: 'codex', title: 'Review', state: 'working', cwd: '/repo-feature',
    display: { state: 'working', kind: 'edit', since: 0, progress: 500, children: 2 },
  });
  assert.equal(row.textContent, 'Review→ feature<1 min');
  assert.ok(row.querySelector('.dot.working'));
  assert.match(row.title, /Editing \(since /);
  assert.match(row.title, /<1 min/);
  assert.match(row.title, /Active subagents: 2/);
  assert.match(row.title, /Recent progress/);
  assert.match(row.title, /Working in: \/repo-feature/);
  activityClocks.get(row)(121000);
  assert.match(row.title, /Last progress 2 min ago/);
  assert.equal(row.getAttribute('aria-label'), row.title);
  assert.equal(row.textContent, 'Review→ feature2 min');
});

test('idle Projects rows use the last result, then the saved prompt, never the restore time', () => {
  const { rows, activityClocks } = setup();
  const render = (lastPromptAt, outcome) => rows.renderConversation({ id: 'tab' }, {
    id: 'thread', agent: 'claude', state: 'idle', title: 'Saved', since: 1000, lastPromptAt,
    display: { state: 'idle', since: 1000, ...outcome },
  });
  const restored = render(500);
  assert.equal(restored.querySelector('.elapsed').textContent, '');
  activityClocks.get(restored)(3601000);
  assert.equal(restored.querySelector('.elapsed').textContent, '1 h ago');
  assert.match(restored.title, /Last prompt sent 1 h ago/);
  assert.equal(restored.getAttribute('aria-label'), restored.title);
  const read = render(500, { outcome: 'completed', outcomeAt: 3481000 });
  activityClocks.get(read)(3601000);
  assert.equal(read.querySelector('.elapsed').textContent, '2 min ago');
  assert.doesNotMatch(read.title, /Last prompt sent/);
  const unknown = render(0);
  assert.equal(unknown.querySelector('.elapsed').textContent, '');
  assert.equal(activityClocks.has(unknown), false);
});

test('conversation rows keep provider labels and prevent archive clicks from revealing the thread', () => {
  const { rows, calls } = setup();
  const tab = { id: 'tab', folder: 'C:\\repo' };
  const conversation = { id: 'thread', agent: 'codex', title: 'Review', state: 'waiting', since: 0 };
  const waiting = rows.renderConversation(tab, conversation);
  assert.match(waiting.getAttribute('aria-label'), /Agent: Codex/);
  assert.equal(waiting.classList.contains('attention'), true);
  assert.equal(waiting.querySelector('button.archive'), null);
  assert.equal(waiting.children[0], waiting.querySelector('.codex'));
  assert.equal(waiting.children.at(-1), waiting.querySelector('.dot.waiting'));
  waiting.dispatchEvent({ type: 'contextmenu', preventDefault() {} });
  assert.deepEqual(calls.splice(0), [['showTabMenu', 'tab']]);
  waiting.click();
  assert.deepEqual(calls, [['endSearch', tab.folder], ['revealSession', 'tab', 'thread']]);
  calls.length = 0;
  const done = rows.renderConversation(tab, { ...conversation, state: 'done' });
  done.querySelector('button.archive').click();
  assert.deepEqual(calls, [['archiveSession', 'tab', 'thread']]);
});

test('an agent message can be reviewed without activating the tab or opening a chat', () => {
  const { rows, calls } = setup();
  const conversation = { id: 'one', agent: 'claude', state: 'done', since: 0 };
  const render = delivery => rows.renderConversation({ id: 'tab' }, { ...conversation, delivery }).querySelector('button.handoff');
  assert.equal(render(null), null);
  assert.equal(render('uncertain'), null);
  assert.equal(render('awaiting_prompt').textContent, 'Attached');
  const review = render('review_required');
  assert.equal(review.textContent, 'Review');
  review.click();
  assert.deepEqual(calls.splice(0), [['reviewMessage', 'tab', 'one']]);
  // A message Claude took through its inbox, which its panel hides, opens the same way.
  assert.equal(render('pending'), null);
  const delivered = render('delivered');
  assert.equal(delivered.textContent, 'Message');
  delivered.click();
  assert.deepEqual(calls, [['reviewMessage', 'tab', 'one']]);
});

test('the conversation a chat in view shows is the row marked, and its worktree row keeps only its line', () => {
  const { rows } = setup();
  const conversation = { id: 'one', agent: 'claude', title: 'Review', state: 'idle', since: 0 };
  const shown = rows.renderConversation({ id: 'tab' }, { ...conversation, shown: true });
  assert.equal(shown.classList.contains('active'), true);
  assert.equal(shown.getAttribute('aria-selected'), 'true');
  const other = rows.renderConversation({ id: 'tab' }, { ...conversation, id: 'two' });
  assert.equal(other.classList.contains('active'), false);
  assert.equal(other.getAttribute('aria-selected'), 'false');
  const folder = { path: 'C:\\repo-task', repo: 'C:\\repo', name: 'task', branch: 'task' };
  const tab = { id: 'tab', active: true, agent: 'idle', conversations: [{ ...conversation, shown: true }] };
  const holding = rows.renderFolder({ ...folder, tab });
  assert.equal(holding.classList.contains('active'), true);
  assert.equal(holding.classList.contains('holds-shown'), true);
  assert.equal(holding.getAttribute('aria-selected'), 'true');
  // Nothing identified in view: the worktree row is marked as before.
  const alone = rows.renderFolder({ ...folder, tab: { ...tab, conversations: [conversation] } });
  assert.equal(alone.classList.contains('holds-shown'), false);
  assert.equal(alone.classList.contains('active'), true);
  const behind = rows.renderFolder({ ...folder, tab: { ...tab, active: false } });
  assert.equal(behind.classList.contains('holds-shown'), false);
});

test('a chat beside the worktree it works in marks the row of the worktree, open or not, and not the one of its tab', () => {
  const { rows } = setup({ state: { pair: 'C:\\repo-task' } });
  const main = { path: 'C:\\repo', repo: 'C:\\repo', name: 'primary', main: true, branch: 'main' };
  const task = { path: 'C:\\repo-task', repo: 'C:\\repo', name: 'task', branch: 'task' };
  const row = rows.renderFolder({ ...main, tab: { id: 'main', active: true, agent: 'idle', conversations: [{ id: 'one', shown: true }] } });
  assert.deepEqual([row.classList.contains('active'), row.getAttribute('aria-selected')], [false, 'false']);
  for (const tab of [undefined, { id: 'task', active: false, agent: 'idle', conversations: [] }]) {
    const marked = rows.renderFolder({ ...task, tab });
    assert.deepEqual([marked.classList.contains('active'), marked.classList.contains('holds-shown')], [true, true]);
  }
});

test('closed worktree actions use the represented folder and retain exact merged-head removal readiness', () => {
  const pull = { state: 'merged', number: 12, title: 'Change', head: 'same' };
  const { rows, calls } = setup({ select: { pullOf: () => pull } });
  const folder = { path: 'C:\\repo-task', repo: 'C:\\repo', name: 'task', branch: 'task', head: 'same' };
  const row = rows.renderFolder(folder);
  assert.equal(row.querySelector('button.trash').classList.contains('ready'), true);
  row.querySelector('button.pull').click();
  row.querySelector('button.trash').click();
  assert.deepEqual(calls, [['openPull', folder.path, 12], ['removeWorktree', folder.path, folder.repo]]);
  assert.equal(rows.renderFolder({ ...folder, head: 'other' }).querySelector('button.trash').classList.contains('ready'), false);
  calls.length = 0;
  row.click();
  assert.deepEqual(calls, [['unfold'], ['endSearch', folder.path], ['open', folder.path]]);
});

test('a removing worktree offers no open or removal actions while other rows remain interactive', () => {
  const folder = { path: 'C:\\repo-task', repo: 'C:\\repo', name: 'task', branch: 'task' };
  const { rows, calls } = setup({ state: { removing: new Set([folder.path.toLowerCase()]) } });
  const row = rows.renderFolder(folder);
  assert.equal(row.classList.contains('removing'), true);
  assert.equal(row.querySelector('button.trash'), null);
  row.click();
  assert.deepEqual(calls, []);
  rows.renderFolder({ ...folder, path: 'C:\\other-task' }).click();
  assert.deepEqual(calls, [['unfold'], ['endSearch', 'C:\\other-task'], ['open', 'C:\\other-task']]);
});

test('an open worktree row ends the search as it switches to its tab, but its × and middle click do not', () => {
  const { rows, calls } = setup();
  const folder = { path: 'C:\\repo-task', repo: 'C:\\repo', name: 'task', branch: 'task',
    tab: { id: 'tab', server: 'running', active: false } };
  const row = rows.renderFolder(folder);
  row.click();
  assert.deepEqual(calls, [['endSearch', folder.path], ['activate', 'tab']]);
  calls.length = 0;
  row.querySelector('button.close').click();
  const middle = { type: 'mousedown', button: 1, preventDefault() {} };
  row.dispatchEvent(middle);
  assert.deepEqual(calls, [['close', 'tab'], ['close', 'tab']]);
});

test('collapsed repositories preserve urgency, visibility accessibility, and distinct row actions', () => {
  const { rows, calls } = setup({ state: { visibility: { repo: 'private' } } });
  const group = { key: 'repo', path: 'C:\\repo', name: 'repo', git: true, sources: ['config'],
    tabs: [{ id: 'tab', server: 'running', agent: 'waiting' }] };
  const row = rows.renderGroup(group, false, true);
  assert.equal(row.getAttribute('aria-expanded'), 'false');
  assert.equal(row.classList.contains('attention'), true);
  assert.ok(row.querySelector('.dot.waiting'));
  assert.equal(row.querySelector('.visibility').getAttribute('aria-label'), 'Private');
  assert.equal(row.querySelector('.gh-mark').dataset.key, 'repo');
  row.querySelector('button.close-all').click();
  row.querySelector('button.add').click();
  row.click();
  assert.deepEqual(calls, [['closeAll', group], ['addWorktree', group.path], ['toggle', group]]);
});

test('an owner row says whose the repositories under it are, and folded, the most urgent state of their tabs', () => {
  const { rows, calls } = setup();
  const lines = ['Repositories: 2'];
  const toggle = () => calls.push(['toggle owner']);
  const mine = rows.renderOwner({ key: 'github.com/me', host: 'github.com', owner: 'me', type: 'user' }, { count: 2, expanded: true, lines, toggle });
  assert.equal(mine.className, 'row repo owner');
  assert.equal(mine.getAttribute('aria-expanded'), 'true');
  assert.ok(mine.querySelector('.icon.person'));
  assert.equal(mine.querySelector('.detail'), null, 'github.com goes without saying');
  assert.equal(mine.querySelector('.owner-count').textContent, '2');
  assert.equal(mine.querySelector('.dot'), null);
  assert.equal(mine.title, 'me (your account)\ngithub.com\nRepositories: 2');
  // Another owner, known to be no account of one's own, on another host; folded with a tab waiting.
  const other = rows.renderOwner({ key: 'gitlab.com/team', host: 'gitlab.com', owner: 'team' }, { count: 1, expanded: false, lines, toggle, badge: 'waiting' });
  assert.ok(other.querySelector('.icon.organization'));
  assert.equal(other.querySelector('.detail').textContent, 'gitlab.com');
  assert.ok(other.querySelector('.dot.waiting'));
  assert.equal(other.classList.contains('attention'), true);
  assert.equal(other.title, 'team\ngitlab.com\nRepositories: 2\nWaiting for approval');
  // Those without an owner, and without a menu: a right click does nothing of its own.
  const none = rows.renderOwner({ key: '<none>', host: '', owner: 'Local', none: true }, { count: 3, expanded: true, lines: ['No remote', 'Repositories: 3'], toggle });
  assert.ok(none.querySelector('.icon.folder'));
  assert.equal(none.title, 'No remote\nRepositories: 3');
  const menu = { type: 'contextmenu' };
  none.dispatchEvent(menu);
  assert.equal(menu.defaultPrevented, undefined);
  none.click();
  assert.deepEqual(calls, [['toggle owner']]);
});

test("the repository row stays marked in Harness without a separate button", () => {
  const group = { key: 'c:\\repo', path: 'C:\\repo', name: 'repo', git: true, sources: ['config'], tabs: [] };
  const off = setup();
  assert.equal(off.rows.renderGroup(group, true, true).querySelector('button.harness'), null, 'not while the record is off');
  const { rows } = setup({ state: { harness: { open: null } } });
  const row = rows.renderGroup(group, true, true);
  assert.equal(row.classList.contains('active'), false);
  assert.equal(row.querySelector('button.harness'), null);
  const open = setup({ state: { harness: { open: 'c:\\REPO' } } });
  const shown = open.rows.renderGroup(group, true, true);
  assert.equal(shown.classList.contains('active'), true);
  assert.equal(shown.querySelector('button.harness'), null);
  // The worktree of the tab under the view is not marked meanwhile.
  const tab = { id: 'tab', active: true, agent: 'idle', conversations: [] };
  const folder = open.rows.renderFolder({ path: 'C:\\repo', repo: 'C:\\repo', name: 'repo', branch: 'main', tab });
  assert.equal(folder.classList.contains('active'), false);
  // The folders outside git have no harness of their own.
  assert.equal(rows.renderGroup({ ...group, other: true, git: false }, true, true).querySelector('button.harness'), null);
});

test('a repository row leaves its owner to the owner row above it', () => {
  const { rows } = setup();
  const group = { key: 'repo', path: 'C:\\ghq\\github.com\\acme\\repo', name: 'repo', owner: 'acme', git: true, sources: ['ghq'], tabs: [] };
  const row = rows.renderGroup(group, true, true);
  assert.equal(row.querySelector('.detail'), null);
  assert.doesNotMatch(row.textContent, /acme/);
  const wsl = rows.renderGroup({ ...group, path: '\\\\wsl.localhost\\Ubuntu\\home\\me\\ghq\\github.com\\acme\\repo' }, true, true);
  assert.equal(wsl.querySelector('.tag').textContent, 'WSL', 'the WSL tag stays on the repository row');
  assert.equal(wsl.querySelector('.detail'), null);
  const ssh = rows.renderGroup({ ...group, path: 'ssh://dev/home/me/repo' }, true, true);
  assert.equal(ssh.querySelector('.tag').textContent, 'SSH · dev');
  assert.equal(ssh.querySelector('.tag').title, 'SSH: dev');
});

test('a finished row with background commands keeps its outcome and shows a chip with their count', () => {
  const { rows } = setup();
  const row = rows.renderConversation({ id: 'tab' }, {
    id: 'thread', agent: 'claude', title: 'Wait for CI', state: 'done', since: 1000, background: 2,
    display: { state: 'idle', since: 1000, outcome: 'completed', outcomeAt: 1000, background: 2 },
  });
  const chip = row.querySelector('.background-chip');
  assert.equal(chip.textContent, '2');
  assert.equal(chip.getAttribute('aria-hidden'), 'true');
  assert.ok(row.querySelector('.dot.idle'));
  assert.match(row.title, /Background commands: 2/);
  assert.equal(row.getAttribute('aria-label'), row.title);
  assert.equal(row.querySelector('.archive-session'), null);
  const plain = rows.renderConversation({ id: 'tab' }, { id: 'other', agent: 'claude', title: 'Plain', state: 'done', display: { state: 'idle', since: 1000 } });
  assert.equal(plain.querySelector('.background-chip'), null);
  assert.ok(plain.querySelector('.archive-session'));
});

test('a possible stall stops the spinner, and a settled row offers × for its silent children', () => {
  const { rows, calls } = setup();
  const stalled = rows.renderConversation({ id: 'tab' }, {
    id: 'stalled', agent: 'claude', title: 'Refactor', state: 'working',
    display: { state: 'working', since: 0, progress: 0, possibleStall: true, children: 0, quietChildren: 2 },
  });
  assert.ok(stalled.querySelector('.dot.working.stalled'));
  assert.equal(stalled.querySelector('.quiet-chip'), null);
  assert.equal(stalled.querySelector('.dismiss-children'), null);
  assert.match(stalled.title, /Possible stall/);
  assert.match(stalled.title, /Subagents not responding: 2/);

  const settled = rows.renderConversation({ id: 'tab' }, {
    id: 'settled', agent: 'claude', title: 'Refactor', state: 'working',
    display: { state: 'done', since: 0, progress: 0, settled: true, children: 0, quietChildren: 6 },
  });
  assert.ok(settled.querySelector('.dot.done'));
  assert.equal(settled.querySelector('.dot.stalled'), null);
  assert.equal(settled.querySelector('.quiet-chip').textContent, '?6');
  assert.equal(settled.querySelector('.archive-session'), null);
  assert.match(settled.title, /Subagents not confirmed to end: 6/);
  settled.querySelector('.dismiss-children').click();
  assert.deepEqual(calls.at(-1), ['dismissQuietChildren', 'tab', 'settled']);

  // Once dismissed, the chip and × go and the tooltip says what was hidden.
  const dismissed = rows.renderConversation({ id: 'tab' }, {
    id: 'settled', agent: 'claude', title: 'Refactor', state: 'working',
    display: { state: 'done', since: 0, progress: 0, settled: true, children: 0, quietChildren: 0, hiddenChildren: 6 },
  });
  assert.equal(dismissed.querySelector('.quiet-chip'), null);
  assert.equal(dismissed.querySelector('.dismiss-children'), null);
  assert.match(dismissed.title, /Dismissed subagents: 6/);
});

test('a row listed under the worktree it works in marks that it opens in the main worktree\'s tab', () => {
  const asked = [];
  const { rows, calls } = setup({ select: { movedTo: (...args) => { asked.push(args); return null; } } });
  const tab = { id: 'main', folder: '/repo' };
  const under = { path: '/repo-task' };
  const row = rows.renderConversation(tab, { id: 'c', state: 'idle', agent: 'claude' }, 0, under);
  assert.equal(row.querySelector('.visiting-home').getAttribute('aria-hidden'), 'true');
  assert.match(row.title, /Opens in the main worktree's tab/);
  assert.equal(asked[0][2], under);
  row.click();
  assert.deepEqual(calls.filter(([name]) => name === 'revealSession'), [['revealSession', 'main', 'c']]);
  assert.equal(rows.renderConversation(tab, { id: 'c', state: 'idle', agent: 'claude' }).querySelector('.visiting-home'), null);
});

const linkedPull = (number, state, name = null, checks = null) => ({ url: `https://github.com/octo/${name || 'site'}/pull/${number}`, number,
  repo: `octo/${name || 'site'}`, name, state, title: `Change ${number}`, checks });
const linkedTab = { id: 'tab', folder: '/site', repo: '/site', branch: 'main' };
const linkedChat = (...pulls) => ({ id: 'chat', agent: 'claude', state: 'idle', title: 'Work', pulls });

test('a conversation with one pull request shows it with its checks, and opens that address', () => {
  const { rows, calls } = setup();
  assert.equal(rows.renderConversation(linkedTab, linkedChat()).querySelector('.pull'), null);
  const pull = linkedPull(12, 'open', 'tools', { state: 'success' });
  const button = rows.renderConversation(linkedTab, linkedChat(pull)).querySelector('.pull');
  assert.equal(button.querySelector('.pull-name').textContent, 'tools#12');
  assert.ok(button.classList.contains('open') && button.querySelector('.checks.success'));
  assert.equal(button.title, 'PR tools#12 Open, CI: success\nChange 12\nClick to open the PR on GitHub');
  button.click();
  assert.deepEqual(calls, [['openConversationPull', 'tab', 'chat', pull.url]]);
});

test('the pull request of the worktree row above is not repeated, unlike the same number of another repository', () => {
  const pullOf = (_repo, branch) => (branch === 'fix' ? linkedPull(12, 'open') : null);
  const { rows } = setup({ select: { pullOf } });
  const under = (pulls, folder) => rows.renderConversation(linkedTab, linkedChat(...pulls), 0, folder).querySelector('.pull')?.textContent;
  const fix = { path: '/site-fix', branch: 'fix' };
  assert.equal(under([linkedPull(12, 'open')], fix), undefined);
  assert.equal(under([linkedPull(12, 'open', 'tools')], fix), 'tools#12');
  assert.equal(under([linkedPull(12, 'open')], null), '#12');
  assert.equal(under([linkedPull(12, 'open'), linkedPull(11, 'merged')], fix), '1/2');
});

test('several pull requests show how many are merged, in the color of the one to act on first', () => {
  const { rows, calls } = setup();
  const pulls = [linkedPull(41, 'merged'), linkedPull(10, 'merged', 'tools'), linkedPull(47, 'merged'), linkedPull(48, 'open'), linkedPull(12, 'open', 'tools')];
  const row = rows.renderConversation(linkedTab, linkedChat(...pulls));
  const button = row.querySelector('.pull');
  assert.equal(button.textContent, '3/5');
  assert.ok(button.classList.contains('open'));
  const lines = 'PRs: 3 of 5 merged\ntools: #12 Open, #10 Merged\nsite: #48 Open, #47 #41 Merged';
  assert.equal(button.title, `${lines}\nClick to list the PRs`);
  assert.ok(row.title.includes(lines));
  button.click();
  assert.deepEqual(calls, [['showPullsMenu', 'tab', 'chat']]);
  const leading = (...states) => rows.renderConversation(linkedTab, linkedChat(...states.map((state, i) => linkedPull(i + 1, state)))).querySelector('.pull').className;
  assert.deepEqual([leading('merged', 'unknown'), leading('merged', 'merged')], ['pull unknown', 'pull merged']);
});

test('a card names the first pull requests and counts the rest, for both widths', () => {
  const { rows, calls } = setup();
  assert.equal(rows.cardPulls(linkedTab, linkedChat()), null);
  const pulls = [1, 2, 3, 4].map((number) => linkedPull(number, number === 1 ? 'open' : 'merged'));
  const box = rows.cardPulls(linkedTab, linkedChat(...pulls));
  assert.deepEqual([...box.children].map((node) => [node.tagName, node.className, node.textContent]), [
    ['SPAN', 'pull open', '#1'], ['SPAN', 'pull merged', '#4'], ['SPAN', 'pull merged', '#3'],
    ['SPAN', 'session-pulls-more wide', '+1 more'], ['SPAN', 'session-pulls-more narrow', '+3 more']]);
  assert.equal(box.children[3].title, 'PRs: 3 of 4 merged\nsite: #1 Open, #4 #3 #2 Merged\nClick to list the PRs');
  box.children[1].click();
  box.children[3].click();
  assert.deepEqual(calls, [['openConversationPull', 'tab', 'chat', pulls[3].url], ['showPullsMenu', 'tab', 'chat']]);
  assert.equal(rows.cardPulls(linkedTab, linkedChat(pulls[0])).children.length, 1);
});
