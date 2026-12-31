// Side bar: one tree of the repositories and their worktrees. A worktree open in a tab shows
// the tab's code-server and Claude state, with a row for each Claude conversation under it. Its
// text is in the UI language: `t` and `listText` come from src/i18n/page.js.
const LABELS = {
  starting: t('Starting'),
  sleeping: t('Suspended'),
  stopped: t('Stopped'),
  error: t('Error'),
  waiting: t('Waiting for input'),
  working: t('Working'),
  done: t('Done'),
  idle: t('Idle'),
  closed: t('Not open'),
};
// What a row waiting for an answer says at its right end, short so that the name keeps its room;
// its title has the whole state.
const WAITING_SHORT = t('Waiting');
const SOURCE_LABELS = { ghq: 'ghq', config: t('Added by hand'), open: t('Open tab') };
// A folder in WSL: \\wsl.localhost\<distribution>\... (or \\wsl$\...).
const WSL_PATH = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]+([^\\/]+)/i;
const PRIMARY = 'primary';
// The group of open folders outside any git repository.
const OTHER_KEY = '<other>';
// Most urgent first: the dot of a collapsed group shows this among its open tabs.
// The buttons under an open repository. The pull request of a branch is on its worktree's row.
const GITHUB_BUTTONS = [
  { page: 'repo', icon: 'repo', title: t('Open the repository on GitHub') },
  { page: 'issues', icon: 'issues', title: 'Issues' },
  { page: 'pulls', icon: 'pulls', title: 'Pull requests' },
  { page: 'actions', icon: 'actions', title: 'Actions' },
];
// The pull request of a worktree's branch (see readPulls in github-queries.js): its state, in GitHub's
// icon and color for it, and what its checks came to (labels in checks.js).
const PULL_STATES = {
  draft: { icon: 'pullDraft', label: t('Draft') },
  open: { icon: 'pulls', label: t('Open') },
  merged: { icon: 'pullMerged', label: t('Merged') },
  closed: { icon: 'pullClosed', label: t('Closed') },
  // Not read yet, or gh cannot see it. Only a conversation's shows so.
  unknown: { icon: 'pulls', label: t('State unknown') },
};
const CHECK_ICONS = { success: 'checkPassed', failure: 'checkFailed', pending: 'checkPending' };
// Who can see a repository on GitHub (see readVisibilities in main.js). A private one and an
// internal one have a mark on their row, as GitHub marks a private one with a lock; a public one
// only says so in the row's title.
const VISIBILITIES = {
  public: { label: t('Public') },
  private: { icon: 'lock', label: t('Private') },
  internal: { icon: 'building', label: t('Internal (visible within the enterprise)') },
};
// Where a repository's remote is (see readRemotes in github.js), at the head of its row: the
// service's logo, or a repository for another remote or none. Until it is known, a repository
// too; a folder outside git has a folder.
const PROVIDERS = {
  github: { logo: 'github', label: 'GitHub' },
  gitlab: { logo: 'gitlab', label: 'GitLab' },
  bitbucket: { logo: 'bitbucket', label: 'Bitbucket' },
  other: { label: t('Remote: not GitHub, GitLab, or Bitbucket') },
  none: { label: t('No remote') },
};

const state = {
  ...sidebarModel.tabSnapshot([]),
  tabsKnown: false,
  // The repository the Harness view shows (null while closed).
  harness: { open: null },
  // The worktree beside the chat of the active tab's conversation (null without one).
  pair: null,
  repos: [],
  // Whether the main process has sent the repository list once: until then it is empty because
  // it is being read, not because there are none.
  reposKnown: false,
  // repo key -> { status: 'loading' | 'ready' | 'error', items, error }
  worktrees: new Map(),
  // repo key -> the worktrees of the last run (repos.json), shown until they are read again.
  savedWorktrees: new Map(),
  // repo key -> the repository on GitHub ({ url, slug, defaultBranch, ... }), null outside
  // GitHub, or undefined while it is read (see loadGithub).
  github: new Map(),
  // repo key -> where its remote is ('github', 'gitlab', 'bitbucket', 'other', 'none'), from the
  // main process, which reads the remotes of all the repositories, collapsed or not
  // (readVisibilities in main.js); absent while not known.
  providers: {},
  // repo key -> the pull requests of its worktrees' branches (see loadPulls).
  pulls: new Map(),
  // repo key -> when the user last used a tab of the repository, and last prompted in it (ms),
  // from the main process.
  repoUsed: {},
  repoPrompted: {},
  // repo key -> whose the repository is on its remote's host ({ host, owner }), from the main
  // process (remoteOwner in repository-service.js); absent while its remote is not read, or when
  // the address gives no owner. The ghq folder is the fallback (ownerOf in model.js).
  remoteOwners: {},
  // host/owner (lowercase) -> 'user' for the accounts gh is signed in to, 'org' for their
  // organizations, from the main process: their rows come first.
  ownerTypes: {},
  // repo key -> who can see it on GitHub ('public' | 'private' | 'internal'), from the main
  // process; absent while not known.
  visibility: {},
  // repo key -> the pull requests of one's own approved and not merged ([{ number, title, url }]),
  // from the main process (readApproved in main.js); absent for a repository with none.
  approved: {},
  // The WSL distributions installed and not chosen yet, asked about one at a time (distro-card.js).
  newDistros: [],
  // The configured extensions that could not be installed (install-failures-card.js).
  installFailures: [],
  expanded: new Set(loadStored('expanded', [])),
  // The folded sections of the tree: 'open', 'other', 'uncloned'. The one of the repositories not
  // cloned is folded unless it was unfolded: there may be hundreds.
  folded: new Set([...loadStored('foldedSections', []), ...(loadStored('unclonedFolded', true) ? ['uncloned'] : [])]),
  // The repositories of the accounts gh is signed in to that are not cloned, by owner
  // (unclonedGroups in clone.js), from the main process.
  uncloned: [],
  // Owners (host/owner, lowercase) whose row was expanded or collapsed against the default: one's
  // own account is expanded, an organization collapsed (it may have hundreds).
  ownersToggled: new Set(loadStored('ownersToggled', [])),
  // The owners folded in the open and the other sections (their keys: ownerKeyOf in model.js).
  // Each section keeps its own; an owner there is expanded unless folded.
  ownersFolded: { open: new Set(loadStored('openOwnersFolded', [])), other: new Set(loadStored('otherOwnersFolded', [])) },
  // Repositories of the accounts being cloned (their keys).
  cloning: new Set(),
  // Groups (repositories, and OTHER_KEY) that held an open tab at the last update, or null until
  // the tabs are known. A group expands when a tab first opens in it and collapses when its last
  // tab closes (followOpenTabs in model.js).
  openRepos: /** @type {Set<string> | null} */ (null),
  filter: '',
  // Updates of code-server and the extensions: { status, items, detail, busy } (see main.js).
  update: null,
  // A new version of Worktabs itself: { status, version, from, detail, busy } (self-update.js).
  appUpdate: null,
  // Worktrees being removed (lowercase folder paths).
  removing: new Set(),
  // Each agent's subscription usage from the main process (AccountUsage.view). Percentages mean used.
  usage: [],
  // Whether the refresh button is reading the lists again.
  refreshing: false,
  // Whether the main process is reading the repository list again (at start, after adding a
  // repository), and the number of its last word on the list (see takeRepoMessage).
  readingRepos: false,
  repoSeq: 0,
};

const updateEl = document.getElementById('update');
const appUpdateEl = document.getElementById('app-update');
const newDistroEl = document.getElementById('new-distro');
const installFailuresEl = document.getElementById('install-failures');
const filterEl = /** @type {HTMLInputElement} */ (document.getElementById('filter'));
const usageEl = document.getElementById('usage');

// Paths compare case-insensitively, with either slash and without a trailing one (model.js).
const { keyOf, basename, dirname, pathKey, isInside } = sidebarModel;

// An unchanged tab snapshot can still arrive after a CI mark has expired.
let checksUntil = Infinity;
function visibleChecks(checks, now) {
  return recentChecks(checks, now, (at) => { checksUntil = Math.min(checksUntil, at); });
}

// Which pull requests and checks the rows show (pulls.js).
const { approvedOf, hasBranchPage, madeFrom, pullBranches, pullOf, pullChecks, headChecks, checksRunning } =
  createPullSelectors({ state, model: sidebarModel, checks: { recentChecks: visibleChecks, ownChecks } });

// What is expanded or folded is a per-viewer convenience; storage may be unavailable. A value
// missing or of another type than the fallback gives the fallback.
function loadStored(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return typeof value === typeof fallback && Array.isArray(value) === Array.isArray(fallback) ? value : fallback;
  } catch {
    return fallback;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not persisted; the tree still works for this session.
  }
}

function saveExpanded() {
  store('expanded', [...state.expanded]);
}

const el = textElementFor(document);

// The line icons and the logos (icons.js).
const { icon, logo, agentIcon } = createIcons({ document });

// A button on a row, shown while the mouse is over it.
function rowButton(name, title, onClick) {
  const button = el('button', 'gh');
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.append(icon(name));
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

// What a badge shows: the server state until it runs, then the Claude state. "Done" stays
// green only until the tab has been looked at.
function badgeOf(tab) {
  return sidebarModel.badgeOf(tab);
}

function conversationBadge(conversation) {
  return sidebarModel.conversationBadge(conversation);
}

// The name a conversation row shows: the title on its Claude tab, else its last prompt.
function conversationName(conversation) {
  return sidebarModel.conversationName(conversation, conversation.subagent ? t('Subagent') : t('New conversation'));
}

function matches(...texts) {
  return sidebarModel.matches(state, ...texts);
}

// ---- Groups: repositories, and open folders outside git ---------------------------------

// The key of the group a tab shows in: its repository's; outside git, the listed folder of
// another version control system (a ghq checkout of svn, say) it is in, else the group of other
// folders. Undefined while its repository is still being looked up.
function groupKeyOf(tab) {
  return sidebarModel.groupKeyOf(state, tab);
}

// The catalog plus the repositories of open tabs that are not in it, and a group for open
// folders outside git. `tabs` are the group's open tabs; `git` is false for a folder of another
// version control system, which has no worktrees and opens as it is. A tab whose repository is
// still being looked up waits outside every group.
function groups() {
  return sidebarModel.groups(state, t('Other folders'));
}

// The two sections of the tree, each under its owners' rows: `open`, the groups with open tabs,
// and `other`, the repositories without one. Under an owner, the repositories go by name
// (switching tabs does not reorder them), and the folders outside git last, under the row of
// those without an owner.
function sections() {
  const remote = state.repos.some((repo) => repo.path.startsWith('ssh://')) || state.tabs.some((tab) => tab.folder?.startsWith('ssh://'));
  return sidebarModel.sections(state, t('Other folders'), remote ? t('No owner') : t('Local'));
}

// Reads a repository's worktrees. The rows it had (at start, those of the last run) stay until
// the new list arrives. Resolves once it has; a read already under way is not started again.
function loadWorktrees(repo, changed = false) {
  return data.worktrees(repo, changed);
}

// The expanded repositories, or those of them among `paths`.
function expandedRepos(paths = null) {
  return sidebarModel.expandedRepos(state, paths);
}

// Reads the worktrees of the expanded repositories again, or of those among `paths`. Resolves
// once they are read.
function loadExpandedWorktrees(paths = null) {
  return Promise.all(expandedRepos(paths).map((group) => loadWorktrees(group, Boolean(paths))));
}

function toggle(group) {
  if (state.expanded.has(group.key)) state.expanded.delete(group.key);
  else {
    state.expanded.add(group.key);
    // Read on every expand, for worktrees made or removed outside the app, and pull requests
    // made or merged meanwhile.
    if (group.git) loadWorktrees(group).then(() => loadPulls(group, 'stale'));
  }
  saveExpanded();
  render();
}

// The folders under a group: a repository's worktrees ({ path, branch, main }), or a folder of
// another version control system itself, then its open tabs that the list lacks (a folder inside
// a worktree, or a worktree made since the list was read). `tab` is the tab open on the folder,
// if any; `repo` the group's repository (null outside git).
function foldersOf(group) {
  return sidebarModel.foldersOf(state, group);
}

// A worktree next to its repository and named <repository>-<name>, as the side bar makes them,
// shows as <name>: the repository's name is on the row above.
function shortName(folderPath, repoPath) {
  return sidebarModel.shortName(folderPath, repoPath);
}

function folderName(folder) {
  return sidebarModel.folderName(folder);
}

// The open tab's branch is read again when it may have changed; the list's only on a reload.
function branchOf(folder) {
  return sidebarModel.branchOf(folder);
}

function mostUrgent(tabs) {
  return sidebarModel.mostUrgent(tabs);
}

// ---- Rows -------------------------------------------------------------------------------


// Where a repository in the list came from: "wsl:<distribution>" is ghq in that distribution.
function sourceLabel(source) {
  const wsl = /^wsl:(.+)$/i.exec(source);
  return wsl ? t('ghq (WSL: {distro})', { distro: wsl[1] }) : SOURCE_LABELS[source] || source;
}

// Where a repository's remote is (PROVIDERS), as the main process read it, or as loadGithub did
// once it expanded; undefined until either knows, and for a folder outside git.
function providerOf(group) {
  if (!group.git) return undefined;
  const github = state.github.get(group.key);
  return PROVIDERS[state.providers[group.key] || (github ? 'github' : '')];
}


// The lines of a title that name the pull requests approved and not merged.
function approvedLines(pulls) {
  return [t('PRs approved but not merged:'), ...pulls.map((pull) => `#${pull.number} ${pull.title}`)];
}


// How long the tree takes no clicks once a group's tabs have closed (closeAll).
const CLOSE_ALL_PAUSE = 600;
// Whether a group's tabs are being closed, and when they last were.
let closingAll = false;
let closedAllAt = 0;


// With its tabs gone, the group leaves the open section, and the rows below move up under the
// mouse: the one that comes to its place has buttons of its own there, this one too if it has
// open tabs. So the tree takes no clicks while the tabs close and for a moment after, and the
// second click of a double click does nothing.
async function closeAll(group) {
  if (closingAll) return;
  closingAll = true;
  try {
    if (await window.host.closeTabs(group.path, group.tabs.map((tab) => tab.id))) closedAllAt = Date.now();
  } catch {
    // Nothing closed.
  } finally {
    closingAll = false;
  }
}

function pausedAfterClose() {
  return closingAll || Date.now() - closedAllAt < CLOSE_ALL_PAUSE;
}


// The worktree a conversation works in when Claude has moved on from its tab's folder to
// another one (its panel stays in the tab's VS Code): that worktree's row name, else null.
function movedTo(tab, conversation, listedUnder = null) {
  if (!conversation.cwd) return null;
  const listed = (tab.repo && state.worktrees.get(keyOf(tab.repo))?.items) || [];
  const open = state.tabs.map((t) => ({ path: t.folder, main: Boolean(t.repo) && keyOf(t.folder) === keyOf(t.repo) }));
  const here = [...listed, ...open]
    .filter((folder) => isInside(conversation.cwd, folder.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!here) return isInside(conversation.cwd, tab.folder) ? null : basename(conversation.cwd);
  if (pathKey(here.path) === pathKey(tab.folder) || (listedUnder && pathKey(here.path) === pathKey(listedUnder.path))) return null;
  // "primary" names the main worktree of the tab's own repository only.
  return here.main && tab.repo && pathKey(here.path) === pathKey(tab.repo) ? PRIMARY : shortName(here.path, tab.repo);
}


// The clock updates these labels in place. A detached row must not keep
// its activity or a timer alive.
const activityClocks = new WeakMap();
function activityLine(display, now) {
  const line = el('span', 'activity-readout');
  const { label, detail, elapsed } = activityText(display, now);
  line.append(el('span', 'dot ' + display.state + (display.state === 'working' && display.possibleStall ? ' stalled' : '')));
  const name = el('span', 'activity-name', label);
  const time = el('span', 'activity-time', elapsed);
  const more = el('span', 'activity-detail', detail);
  more.hidden = !detail;
  line.append(name, time, more);
  activityClocks.set(line, (at) => {
    const next = activityText(display, at);
    if (next.elapsed !== time.textContent) time.textContent = next.elapsed;
    if (next.detail !== more.textContent) more.textContent = next.detail;
  });
  return line;
}

function tickElapsed() {
  const now = Date.now();
  sidebarSessions.checkDay(now);
  for (const line of document.querySelectorAll('.activity-readout, .row.conversation')) activityClocks.get(line)?.(now);
}


// ---- Tree -------------------------------------------------------------------------------

// A group's rows. Each top-level conversation gets a row under its worktree, even when it is the only
// one, so the rows look the same however many there are, and one that finished is not hidden
// behind another that works. A repository's icon brings up its GitHub buttons, unless it is known
// to be outside GitHub: by loadGithub once expanded, else by the main process (also while a read
// that git failed waits to be tried again). Folders outside git have none.
function groupRows({ group, entries, expanded }) {
  const github = group.git ? state.github.get(group.key) : null;
  const provider = state.providers[group.key];
  const outside = github === null || (github === undefined && provider !== undefined && provider !== 'github');
  const rows = [renderGroup(group, expanded, !outside)];
  if (!expanded) return rows;
  // The worktree rows need it too, for their pull requests.
  if (group.git) {
    visibleRepos.add(group.key);
    loadGithub(group);
    loadPulls(group);
  }
  for (const { folder, conversations, badge } of entries) {
    rows.push(renderFolder(folder, group.other, badge));
    for (const { tab, conversation, childCount, visiting } of conversations) {
      rows.push(renderConversation(tab, conversation, childCount, visiting ? folder : null));
    }
  }
  if (!group.git) return rows;
  const loaded = state.worktrees.get(group.key);
  if (loaded && loaded.status === 'error') rows.push(el('div', 'row empty', t('Cannot read: {error}', { error: loaded.error })));
  else if (!entries.length) rows.push(el('div', 'row empty', !loaded || loaded.status === 'loading' ? t('Loading…') : t('No worktrees')));
  return rows;
}

// The owners of a section that the filter leaves, with the groups to show under each.
/** @param {'open' | 'other'} section */
function shownOwnerGroups(section, owners) {
  return sidebarModel.shownOwnerGroups(state, owners, state.ownersFolded[section], t('New conversation'));
}

// An owner's row, and unless it is folded, the rows of its repositories. Folded, it shows the most
// urgent state among their open tabs, as a folded repository does.
/** @param {'open' | 'other'} section */
function ownerRows(section, { owner, groups: shown, expanded }) {
  const count = shown.length;
  const tabs = shown.flatMap(({ group }) => group.tabs);
  const row = renderOwner(owner, {
    count,
    expanded,
    lines: [
      owner.none ? t('No owner found in the remote address or ghq folder') : '',
      t('Repositories: {count}', { count }),
    ].filter(Boolean),
    badge: !expanded && tabs.length ? mostUrgent(tabs) : null,
    toggle: () => toggleSectionOwner(section, owner),
  });
  return [row, ...(expanded ? shown.flatMap(groupRows) : [])];
}

const visibleRepos = new Set();
function renderTree() {
  const focused = /** @type {HTMLElement} */ (document.activeElement);
  const row = /** @type {HTMLElement} */ (focused?.closest('.row'));
  visibleRepos.clear();
  checksUntil = Infinity;
  const { open, other } = sections();
  renderSection('open', shownOwnerGroups('open', open));
  renderSection('other', shownOwnerGroups('other', other));
  unclonedSection.render();
  // Match the same action on the same row. A closed worktree can have a
  // remove button where the open worktree had its close button.
  if (row && focused.tagName === 'BUTTON') {
    const { folder, repo, focusId } = row.dataset;
    if (!folder && !repo && !focusId) return;
    const rows = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#repos .row'));
    const target = [...rows].find(({ dataset }) => dataset.folder === folder && dataset.repo === repo && dataset.focusId === focusId);
    const button = [...(target?.querySelectorAll('button') || [])].find((candidate) =>
      candidate.className === focused.className && candidate.title === focused.title);
    if (button) {
      // A hover action needs to be visible before Chromium will give it focus.
      button.classList.add('restoring-focus');
      button.focus({ preventScroll: true });
      button.classList.remove('restoring-focus');
    }
  }
}

// A section: the groups with open tabs ('open'), or the other repositories ('other'), under their
// owners' rows. It folds from its heading, and opens up while filtering. Folded, the open
// one's heading shows the most urgent state of its tabs. The open one is hidden while nothing is
// open, the other one only when the filter leaves nothing in it (empty otherwise, it says so).
/** @param {'open' | 'other'} name */
function renderSection(name, shown) {
  const open = name === 'open';
  const expanded = !state.folded.has(name) || Boolean(state.filter);
  const groupsShown = shown.flatMap((owner) => owner.groups);
  const rows = expanded ? shown.flatMap((owner) => ownerRows(name, owner)) : [];
  if (!open && expanded && !state.reposKnown && state.readingRepos) {
    rows.push(el('div', 'row empty note', t('Loading…')));
  }
  if (!open && expanded && nothingYet()) {
    rows.push(el('div', 'row empty note', t('No repositories yet. Add one with "Add repository…" under "＋" at the top, or open a folder with "Open folder…".')));
  }
  document.getElementById(`${name}-tree`).replaceChildren(...rows);
  document.getElementById(`${name}-toggle`).setAttribute('aria-expanded', String(expanded));
  document.getElementById(`${name}-count`).textContent = String(groupsShown.length);
  document.getElementById(`${name}-section`).hidden = open ? !groupsShown.length : Boolean(state.filter) && !groupsShown.length;
  if (!open) return;
  const dot = document.getElementById('open-dot');
  const badge = !expanded && mostUrgent(groupsShown.flatMap((s) => s.group.tabs));
  dot.hidden = !badge;
  if (badge) {
    dot.className = `dot ${badge}`;
    dot.title = LABELS[badge];
  }
}

// Whether the list has nothing at all to show, once it has been read: no repository and no tab.
// The other repositories' section then says how to add one, for someone who starts without ghq.
function nothingYet() {
  return state.reposKnown && !state.readingRepos && !state.filter && !state.repos.length && !state.tabs.length;
}

function toggleSection(name) {
  if (!state.folded.delete(name)) state.folded.add(name);
  saveFolded();
  render();
}

// The section of the repositories not cloned is kept apart, as it is folded by default.
function saveFolded() {
  store('foldedSections', [...state.folded].filter((name) => name !== 'uncloned'));
  store('unclonedFolded', state.folded.has('uncloned'));
}

// A tab opened from the side bar goes to the open section, which is unfolded to show it.
function unfoldOpenSection() {
  if (state.folded.delete('open')) saveFolded();
}

// Folds or unfolds an owner's row in the open or the other section; each keeps its own.
/** @param {'open' | 'other'} section */
function toggleSectionOwner(section, owner) {
  const folded = state.ownersFolded[section];
  if (!folded.delete(owner.key)) folded.add(owner.key);
  store(`${section}OwnersFolded`, [...folded]);
  render();
}

// Unfolds the owner of a group in a section, so that what just came to the group there shows: a
// tab that opened, a repository just cloned.
/** @param {'open' | 'other'} section */
function unfoldOwner(section, group) {
  const folded = state.ownersFolded[section];
  if (folded.delete(sidebarModel.ownerKeyOf(state, group))) store(`${section}OwnersFolded`, [...folded]);
}

// ---- Repositories not cloned ------------------------------------------------------------

// The section's rows are in uncloned.js; which owners are expanded is stored with the rest here.

function toggleOwner(group) {
  if (!state.ownersToggled.delete(group.key)) state.ownersToggled.add(group.key);
  store('ownersToggled', [...state.ownersToggled]);
  render();
}

// The owners the filter leaves, with the repositories to show under each: all of those of an
// owner whose name (or host) matches, else those whose name or description does. An owner opens
// up while filtering when repositories of its own matched.
function shownOwners() {
  return sidebarModel.shownOwners(state);
}


// ---- GitHub -----------------------------------------------------------------------------

// Reads once whether a repository is on GitHub, when it is first expanded: its pages do not
// depend on the branch, and the remote seldom changes (it is read again on "Refresh list"). A read
// that git failed is tried again later (SidebarData.github).
function loadGithub(group) {
  return data.github(group);
}

// The bar of a repository's GitHub pages, under its icon (github-bar.js).
const githubBar = createGithubBar({
  barEl: document.getElementById('gh-bar'), reposEl: document.getElementById('repos'), state, host: window.host,
  dom: { el, icon }, t, buttons: GITHUB_BUTTONS, groups, load: loadGithub, approvedOf, hoverIntent, document, window,
});

// ---- Pull requests ----------------------------------------------------------------------

// Reads the pull requests of a repository's branches, once it is known to be on GitHub, if
// its branches or HEADs changed since the last read, or by `when`: 'stale', also when the last
// read is 15 seconds old; 'now', also when it is not. A read under way for the same ones is not
// started again.
function loadPulls(group, when = 'changed') {
  return data.pulls(group, when);
}

function forgetPulls() {
  return data.forgetPulls();
}

// ---- Updates and subscription usage ----------------------------------------------------

showKeyPresses(document);
const updateCard = createUpdateCard({ element: updateEl, host: window.host, dom: { el }, t, listText });
const appUpdateCard = createAppUpdateCard({ element: appUpdateEl, host: window.host, dom: { el }, t, listText });
const distroCard = createDistroCard({ element: newDistroEl, host: window.host, dom: { el }, t });
const installFailuresCard = createInstallFailuresCard({ element: installFailuresEl, host: window.host, dom: { el }, t });
const usageFooter = createUsageFooter({ element: usageEl, dom: { el, agentIcon }, t });

// The cards float over the bottom of the tree (sidebar.css, "Notices"). The tree and the session
// list leave their height free under their last rows, so those rows can still be scrolled out
// from under the cards. Only the scroll range changes, so the rows in view stay put (unless the
// list is scrolled to its end when the cards shrink).
const noticesEl = document.getElementById('notices');
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => document.body.style.setProperty('--notices-height', `${noticesEl.offsetHeight}px`)).observe(noticesEl);
}

// ---- Top --------------------------------------------------------------------------------

const refreshEl = document.getElementById('refresh');

// Reads the repositories again (ghq, ghq in WSL and the configured ones), and with them the
// worktrees, GitHub remotes and pull requests of the expanded ones. The button turns until they are read, for a
// moment at least, so a quick read still shows.
async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  renderRefresh();
  const moment = new Promise((resolve) => setTimeout(resolve, 600));
  try {
    takeRepoMessage(await window.host.refreshRepos());
    // Remotes are read again as the repositories expand (see loadGithub), and with them the
    // pull requests.
    data.forgetGithub();
    forgetPulls();
    render();
    await loadExpandedWorktrees();
  } catch {
    // The list stays as it was.
  }
  await moment;
  state.refreshing = false;
  renderRefresh();
}

// The button also turns while the main process reads the list on its own.
function renderRefresh() {
  const busy = state.refreshing || state.readingRepos;
  refreshEl.classList.toggle('spinning', busy);
  refreshEl.setAttribute('aria-busy', String(busy));
  refreshEl.title = busy ? t('Refreshing the repository list…') : t('Refresh the repository list');
}

// ---- Page -------------------------------------------------------------------------------

// A tree render replaces the rows and buttons. A click on one replaced between its press
// and its release would be lost: while a pointer is pressed on the page, renders wait until it is
// let go (pressHold in press.js). The asks come in bursts, so they render once a frame.
const renders = pressHold(renderNow);
// Row actions stay in the page; renderers do not start reads or own interaction timers.
const { renderOwner, renderGroup, renderFolder, renderConversation, updateArchive, visibilityMark, backgroundChip, quietChip, cardPulls, pullLines } = createSidebarRows({
  state, host: window.host, dom: { el, icon, logo, agentIcon, rowButton, activityClocks },
  select: { sourceLabel, providerOf, approvedOf, approvedLines, mostUrgent, folderName, branchOf,
    badgeOf, pullOf, madeFrom, headChecks, hasBranchPage, conversationBadge, conversationName,
    movedTo, pullChecks, checkLabel, checksLines, activityText, sinceText, elapsedText, keyOf,
    orderedPulls: sidebarModel.orderedPulls, pullLabel: sidebarModel.pullLabel },
  actions: { closeAll, toggle, unfoldOpenSection, endSearch },
  text: { LABELS, WAITING_SHORT, WSL_PATH, VISIBILITIES, PULL_STATES, CHECK_ICONS, AGENT_NAMES }, t,
});

// The section of the repositories not cloned (uncloned.js).
const unclonedSection = createUnclonedSection({
  state, host: window.host, document, dom: { el, logo, rowButton, ownerRow: renderOwner },
  select: { shownOwners, visibilityMark }, actions: { toggleOwner }, visibilities: VISIBILITIES, t,
});

const data = new SidebarData({ state, host: window.host, changed: render, groups, pullBranches, checksRunning });
window.addEventListener('beforeunload', () => data.dispose());

// Keep changes queued together through a press or a burst of IPC messages.
// A tree read can request another frame while this one is rendering.
let pending = new Set();
const sidebarSessions = createSidebarSessions({
  state, filterEl, githubBar, render, el, icon, logo, agentIcon, activityLine, updateArchive, backgroundChip, quietChip, cardPulls, pullLines, loadStored, store, conversationName,
  repoLogo: (key) => providerOf({ key, git: true })?.logo,
  text: { LABELS, WSL_PATH, AGENT_NAMES },
});

function render() {
  pending.add('tree');
  renders.request();
}

function renderNow() {
  const parts = pending;
  pending = new Set();
  if (parts.has('appUpdate')) appUpdateCard.render(state.appUpdate);
  if (parts.has('update')) updateCard.render(state.update);
  if (parts.has('distros')) distroCard.render(state.newDistros);
  if (parts.has('installFailures')) installFailuresCard.render(state.installFailures);
  if (parts.has('usage')) usageFooter.render(state);
  if (parts.has('tree')) {
    if (sidebarSessions.visible()) {
      checksUntil = Infinity;
      visibleRepos.clear();
      sidebarSessions.update();
    } else renderTree();
  }
  githubBar.place();
}

function sameKeys(a, b) {
  return a && a.size === b.size && [...a].every((key) => b.has(key));
}

// Expands (and reads) a group when a tab first opens in it, and collapses it when its last tab
// closes. Before the tabs are known every group would look closed, so it waits for them. Its
// owner in the open section unfolds too, except at start, where the owners stay as they were.
function followOpenTabs() {
  if (!state.tabsKnown) return;
  const open = new Set(state.tabs.map(groupKeyOf).filter((key) => key !== undefined));
  if (sameKeys(state.openRepos, open)) return;
  const previous = state.expanded;
  state.expanded = sidebarModel.followOpenTabs(previous, state.openRepos, open);
  // A restore may open many repositories at once. Ordinary updates need no lookup.
  let byKey;
  for (const key of open) {
    if (state.openRepos && state.openRepos.has(key)) continue;
    byKey ??= new Map(groups().map((group) => [group.key, group]));
    const group = byKey.get(key);
    if (group && group.git) loadWorktrees(group);
    if (group && state.openRepos) unfoldOwner('open', group);
  }
  state.openRepos = open;
  if (!sameKeys(previous, state.expanded)) saveExpanded();
}

// Each IPC message contains fresh copies of plain data. Compare complete inputs
// for each part so new tab or conversation fields also invalidate the rows.
const lastInputs = new Map();
function changedInputs(part, inputs) {
  const key = JSON.stringify(inputs);
  if (lastInputs.has(part) && lastInputs.get(part) === key) return false;
  lastInputs.set(part, key);
  pending.add(part);
  return true;
}

function takeTabState(tabState) {
  const { tabs, removing, cloning, repoUsed, repoPrompted, harness, pair, usage, update, appUpdate, installFailures, theme } = tabState;
  if (changedInputs('layout', [theme])) {
    applyTheme(theme || null);
  }
  if (changedInputs('update', update)) state.update = update;
  if (changedInputs('appUpdate', appUpdate)) state.appUpdate = appUpdate || null;
  if (changedInputs('installFailures', installFailures || [])) state.installFailures = installFailures || [];
  if (changedInputs('usage', usage || [])) state.usage = usage || [];
  if (changedInputs('tree', [tabs, removing, cloning, repoUsed, repoPrompted, harness, pair])) {
    state.tabsKnown = true;
    Object.assign(state, sidebarModel.tabSnapshot(tabs));
    state.removing = new Set(removing);
    state.cloning = new Set(cloning || []);
    state.repoUsed = repoUsed;
    state.repoPrompted = repoPrompted || {};
    state.harness = harness || { open: null };
    state.pair = pair || null;
    followOpenTabs();
  }
  // Time alone can expire CI marks or make a failed remote lookup eligible for a retry.
  const now = Date.now();
  if (now > checksUntil || data.retryDue(now, visibleRepos)) pending.add('tree');
  if (pending.size) renders.request();
}

// Takes the list of repositories. Collapsed ones read their worktrees when they open; the
// expanded ones that have not read them yet read them now.
function takeRepos(repos) {
  state.repos = repos;
  state.reposKnown = true;
  // A tab outside Git may now belong to a different listed folder.
  followOpenTabs();
  // Sessions names the worktrees of the repositories with open tabs, folded ones too.
  for (const key of [...state.worktrees.keys()]) if (!state.expanded.has(key) && !state.openRepos?.has(key)) state.worktrees.delete(key);
  for (const group of groups()) {
    if (group.git && state.expanded.has(group.key) && !state.worktrees.has(group.key)) loadWorktrees(group);
  }
  render();
}

// Takes what the main process says of the repository list ({ seq, repos, reading, visibility,
// providers, owners, ownerTypes, uncloned, approved, newDistros }), unless a later word has come
// first: its replies and its messages may cross. newDistros: the WSL distributions to ask about.
function takeRepoMessage({ seq, repos, reading, visibility, providers, owners, ownerTypes, uncloned, approved, newDistros }) {
  if (seq <= state.repoSeq) return;
  state.repoSeq = seq;
  state.readingRepos = reading;
  state.visibility = visibility || {};
  state.providers = providers || {};
  state.remoteOwners = owners || {};
  state.ownerTypes = ownerTypes || {};
  state.uncloned = uncloned || [];
  state.approved = approved || {};
  if (changedInputs('distros', newDistros || [])) state.newDistros = newDistros || [];
  renderRefresh();
  // null while the first start reads it.
  if (repos) takeRepos(repos);
  else render();
}

// ---- Width and theme -------------------------------------------------------------------

// The right edge drags to change the side bar's width (resize.js).
attachSidebarResize({ edge: document.getElementById('edge'), host: window.host, window, document });
// The colors of the VS Code theme in the tab in front (page-theme.js).
const applyTheme = createPageTheme({ document, window });

// A tab opened on a folder the list lacks shows under its repository anyway (see foldersOf),
// and the list is read again when the window comes to the front or a Claude turn ends.
window.host.onUpdate(takeTabState);

window.host.onRepos((message) => takeRepoMessage(message));
// A press anywhere on the page, so the update's buttons and the badges at the top keep their
// clicks too. Only the window's own blur: an element's does not bubble. A right click makes no
// click, and on macOS its menu comes up on the press and takes the release.
window.addEventListener('pointerdown', () => renders.press());
for (const name of ['pointerup', 'pointercancel', 'contextmenu', 'blur']) window.addEventListener(name, () => renders.release());
// The rows move under the mouse as a group's tabs close (see closeAll): before the buttons and
// the rows hear of the click.
document.getElementById('repos').addEventListener(
  'click',
  (event) => {
    if (!pausedAfterClose()) return;
    event.stopPropagation();
    event.preventDefault();
  },
  true,
);
// Often enough that a row shows the next minute soon after it has begun.
setInterval(tickElapsed, 10 * 1000);

// A reload for some repositories follows something done in them (a Claude turn ended, a worktree
// was added or removed), so their pull requests are read at once too; one for all of them follows
// the window coming to the front (see loadPulls).
window.host.onReloadWorktrees(async (paths) => {
  // Sessions also names the worktrees of folded repositories with open tabs.
  const folded = groups().filter((g) => g.git && g.tabs.length && !state.expanded.has(g.key) && (!paths || paths.some((p) => keyOf(p) === g.key)));
  await Promise.all([loadExpandedWorktrees(paths), ...folded.map((group) => loadWorktrees(group, Boolean(paths)))]);
  for (const group of expandedRepos(paths)) loadPulls(group, paths ? 'now' : 'stale');
});
// The event may arrive before the catalog. Remember the key even in that case.
/** @param {'open' | 'other'} section */
function expandRepository(section, key, group) {
  if (state.folded.delete(section)) saveFolded();
  if (group) unfoldOwner(section, group);
  if (state.expanded.has(key)) return false;
  state.expanded.add(key);
  saveExpanded();
  return true;
}

// A clone or a new worktree needs a fresh read even if the repository was already open.
/** @param {'open' | 'other'} section */
function revealRepository(section, repo) {
  const key = keyOf(repo);
  const group = groups().find((g) => g.key === key);
  expandRepository(section, key, group);
  if (group && group.git) return loadWorktrees(group);
  render();
}

window.host.onWorktreeAdded((repo) => revealRepository('open', repo));
// githubHosts changed in Settings: a repository read as outside GitHub may be on it now (and the
// other way round), so the expanded ones read their remotes and pull requests again, as Refresh
// does.
window.host.onForgetGithub(() => {
  data.forgetGithub();
  forgetPulls();
  render();
});

window.host.onCloned(async (repo) => {
  await revealRepository('other', repo);
  renders.flush();
  const row = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.row.repo[data-repo]'))].find((r) => keyOf(r.dataset.repo) === keyOf(repo));
  if (row) row.scrollIntoView({ block: 'nearest' });
});

// Empties the filter (Esc in it, and endSearch).
function clearFilter() {
  if (!filterEl.value && !state.filter) return;
  filterEl.value = '';
  state.filter = '';
  render();
}

// A click that goes to a tab on `folderPath` ends the search: a worktree it opens, an open tab, or
// a conversation. The filter clears, and the whole tree shows again. While filtering, the rows
// above a match are open whether or not they were folded; once it clears, folded ones would hide
// the row gone to. So "Open repositories", the repository's owner there, and the repository
// unfold first, which also keeps the repository's other worktrees at hand.
function endSearch(folderPath) {
  if (!filterEl.value && !state.filter) return;
  const group = groups().find((g) => foldersOf(g).some((folder) => keyOf(folder.path) === keyOf(folderPath)));
  if (group) {
    if (expandRepository('open', group.key, group) && group.git) loadWorktrees(group);
  } else unfoldOpenSection();
  clearFilter();
}

filterEl.addEventListener('input', () => {
  if (sidebarSessions.visible()) return sidebarSessions.search(filterEl.value);
  state.filter = filterEl.value.trim();
  render();
});
filterEl.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (sidebarSessions.visible()) {
    event.preventDefault();
    filterEl.value = '';
    sidebarSessions.search('');
  } else clearFilter();
});
for (const [id, name, onClick] of /** @type {Array<[string, string, () => void]>} */ ([
  ['refresh', 'refresh', () => refresh()],
  ['add', 'add', () => window.host.showAddMenu()],
])) {
  const button = document.getElementById(id);
  button.append(icon(name));
  button.addEventListener('click', onClick);
}
for (const name of ['open', 'other', 'uncloned']) document.getElementById(`${name}-toggle`).addEventListener('click', () => toggleSection(name));

// A startup reply may arrive after a live update restored or closed tabs. Keep that newer
// state, and do not wait for the repository catalog before showing open tabs.
window.host.getState().then((tabState) => {
  if (!state.tabsKnown) takeTabState(tabState);
});
// The list of the last run comes at once; the main process reads it again meanwhile.
window.host.getRepos().then((saved) => {
  state.savedWorktrees = new Map(Object.entries(saved.worktrees || {}));
  takeRepoMessage(saved);
  render();
});
