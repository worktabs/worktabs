// The header stays above the workbench. GitHub has its own view above the expanded page.
const path = require('path');
const { githubHome } = require('./github-view');
const { parseSshPath } = require('../wsl/ssh');
const { parseWslPath, parseLinuxPath } = require('../wsl/wsl');

// Only paths from the design just read, never an arbitrary path supplied by the page.
function sourceFiles(design) {
  const files = new Set();
  for (const node of design?.nodes || []) {
    if (node.scope !== 'repo' && node.scope !== 'local') continue;
    const file = node.file || node.key;
    if (!file || file.startsWith('~/') || /[:\\]/.test(file) || file.split('/').some((part) => !part || part === '.' || part === '..')) continue;
    files.add(file);
  }
  return files;
}

/** @param {{ mode?: string }} state */
function isHomePage(state) {
  return state.mode === 'viewer' || state.mode === 'harness';
}

/**
 * @param {{ views: () => { win: any, sidebar: any, harnessView: any }, activeTab: () => any,
 *   load: (repo: string, folder: string) => Promise<any>, theme: () => any,
 *   fallbackRepo?: () => string | null, layout?: (force: boolean) => void, callHelper?: (id: string, route: string, body: any) => Promise<unknown>,
 *   overview?: (tab: any) => ReturnType<typeof import('./session-overview').sessionOverview>,
 *   visualizer: Pick<ReturnType<typeof import('./visualizer').createVisualizer>, 'sync' | 'command'>,
 *   github?: ReturnType<typeof import('./github-view').createGithubView>,
 *   remote?: (repo: string) => { url: string | null } | undefined,
 *   canChat?: (tab: any) => boolean,
 *   view?: () => string,
 *   unreviewed?: (tab: any) => number,
 *   security?: boolean, securityPending?: () => number,
 *   showTabs?: () => void, pair?: { shown: () => unknown, code: () => any },
 *   changed: () => void }} options
 * `load`: the data for a repository (harness-view-data.js).
 * `showTabs`: shows the tabs in front, or hides them while isOpen().
 * `pair`: whether two tabs share the window, and the tab whose code shows (tab-pair.js).
 * `changed`: the side bar is to show which repository is open.
 * `security`: the Security view (outbound connections) can open.
 * `securityPending`: the approval cards waiting (src/network/prompts.js), for the count on its button.
 */
function createHarnessView({ views, activeTab, load, theme, changed, fallbackRepo = () => null, layout = () => {}, callHelper, visualizer, overview, github, remote, canChat = (_tab) => false, view = () => 'code', unreviewed = (_tab) => 0, security = false, securityPending = () => 0, showTabs = () => {},
  pair = { shown: () => null, code: activeTab } }) {
  /**
   * @typedef {{ mode: 'code' | 'github' | 'security', repo: null } |
   *   (({ mode: 'viewer', repo: null } | { mode: 'harness', repo: string }) &
   *   { returnTo: Electron.WebContentsView | null })} Page
   */
  /** @type {Page} */
  let page = { mode: 'code', repo: null };
  let previous = null;
  let revision = 0;
  let snapshot = null;
  let empty = null;

  /** @param {Page} next */
  function select(next) {
    page = next;
    revision++;
    snapshot = null;
  }

  // Keep the latest startup message while a tab or a report covers it.
  function showEmpty(title, detail = '', progress = null) {
    empty = { title, detail, progress };
    sync();
  }

  const isOpen = () => page.mode !== 'code';
  const githubRepoURL = () => {
    const folder = activeTab()?.repo;
    return folder && github ? githubHome(remote?.(folder)) : null;
  };

  const shownView = (tab) => {
    if (pair.shown()) return view();
    if (tab?.immersive || (tab?.startup && view() === 'chat')) return 'chat';
    return view() === 'review' ? 'review' : 'code';
  };

  function header(url = githubRepoURL()) {
    const tab = activeTab();
    const target = page.repo || tab?.repo || null;
    const code = pair.code();
    const status = !isOpen() && (tab?.startup || tab?.revealStatus)
      ? { startup: tab.startup || null, reveal: tab.revealStatus || null, workspace: tab.name, environment: parseLinuxPath(tab.folder)?.distro || '' }
      : { startup: null, reveal: null };
    const accountLabel = page.mode === 'code' ? tab?.accountLabel : undefined;
    return { ...status, ...(accountLabel ? { accountLabel } : {}), visible: Boolean(target || fallbackRepo()), mode: page.mode, canBrowse: Boolean(url),
      canSecurity: security, securityPending: security ? securityPending() : 0,
      canGraph: Boolean(tab?.repo && !parseSshPath(tab.folder)),
      // Chat shows as pressed while a tab starting in Chat is still covered, and Code while a tab
      // is in the workbench although Chat is chosen.
      chat: Boolean(tab), canChat: canChat(tab), view: shownView(tab), unreviewed: code ? unreviewed(code) : 0,
      empty: !tab && !isOpen() ? empty : null, repo: target, distro: parseWslPath(tab?.folder)?.distro || '' };
  }

  // Host and repository lookups can finish after activation. Only a change in the space the
  // page occupies needs a layout pass over all the workbenches.
  function sync(force = false) {
    const { win, harnessView } = views();
    if (!win || !harnessView || harnessView.webContents.isDestroyed()) return;
    const url = githubRepoURL();
    if ((page.mode === 'viewer' && !activeTab()?.repo) || (page.mode === 'github' && !url)) {
      select({ mode: 'code', repo: null });
      showTabs();
    }
    const oldView = github?.view();
    github?.sync(url, page.mode === 'github', force);
    const next = header(url);
    const expanded = (state) => {
      if (isHomePage(state)) return 'home';
      if (state.mode !== 'code' || state.empty || state.startup) return 'full';
      return state.reveal ? 'strip' : 'header';
    };
    if (force || !previous || oldView !== github?.view() || expanded(previous) !== expanded(next)) layout(force);
    if (force || !previous || next.accountLabel !== previous.accountLabel || Object.keys(next).some((key) => next[key] !== previous[key])) {
      harnessView.webContents.send('harness:header', next);
    }
    previous = next;
    visualizer.sync(activeTab(), page.mode === 'viewer', overview, force);
    if (force) {
      sendTheme(theme());
      if (page.repo) harnessView.webContents.send('harness:show', page.repo);
    }
  }

  // With no Git tab, start with a listed repository and let the picker switch from there.
  function openCurrent() {
    open(header().repo || fallbackRepo());
  }

  /** @param {string | null | undefined} next @param {'github' | 'viewer' | 'harness' | 'security'} mode */
  function show(next, mode) {
    const { win, harnessView } = views();
    if (!win || !harnessView) return;
    // The Security view follows no repository: it covers the whole app.
    if (mode === 'security' ? !security : typeof next !== 'string' || !next) return;
    if (mode === 'github' && !githubRepoURL()) return;
    const wasOpen = isOpen();
    const returnTo = 'returnTo' in page ? page.returnTo : page.mode === 'github' ? github.view() : null;
    if (mode === 'github' || mode === 'security') select({ mode, repo: null });
    else if (mode === 'viewer') select({ mode, repo: null, returnTo });
    else select({ mode, repo: next, returnTo });
    if (!wasOpen) {
      // The tabs under it are hidden, so they do not count as in view (seen-conversations.js).
      showTabs();
    }
    sync();
    if (page.repo) harnessView.webContents.send('harness:show', page.repo);
    if (page.mode === 'github') github.view().webContents.focus();
    else harnessView.webContents.focus();
    changed();
  }

  function open(next) {
    show(next, 'harness');
  }

  function openSecurity() {
    show(null, 'security');
  }

  function githubCommand(action) {
    if (action === 'show') return show(activeTab()?.repo, 'github');
    if (page.mode === 'github') github.command(action);
  }

  function graphCommand(message) {
    if (message?.type === 'show') return show(activeTab()?.repo, 'viewer');
    if (page.mode === 'viewer') return visualizer.command(message);
  }

  function canRestoreGitHubView() {
    if (!('returnTo' in page) || !page.returnTo) return false;
    github.sync(githubRepoURL(), false);
    return page.returnTo === github.view();
  }

  function close() {
    if (canRestoreGitHubView()) return show(activeTab()?.repo, 'github');
    showCode();
  }

  function showCode() {
    const { win, sidebar } = views();
    if (!win) return;
    if (!isOpen()) {
      activeTab()?.view.webContents.focus();
      return;
    }
    tabActivated();
    showTabs();
    const tab = activeTab();
    if (tab) {
      tab.view.webContents.focus();
    } else {
      sidebar.webContents.focus();
    }
  }

  // A tab chosen while the view is open takes its place: the lifecycle shows the tab itself.
  function tabActivated() {
    if (!isOpen()) return;
    select({ mode: 'code', repo: null });
    sync();
    changed();
  }

  // What the page draws: the repository shown, its data, and the theme. null while closed.
  async function get() {
    if (page.mode !== 'harness') return null;
    const shown = page.repo;
    const request = ++revision;
    const tab = activeTab();
    // The record is shared, but an edit must land in the checkout whose files were read.
    const matches = tab?.repo && path.resolve(tab.repo) === path.resolve(shown);
    const folder = matches ? tab.root || shown : shown;
    const data = await load(shown, folder);
    if (request !== revision) return null;
    const editable = matches && tab === activeTab() && path.resolve(tab.folder) === path.resolve(folder);
    const files = editable ? sourceFiles(data.design) : new Set();
    snapshot = { tab, files };
    return { ...data, revision, files: [...files], folder, theme: theme(), now: Date.now() };
  }

  async function openFile(request, file) {
    if (!callHelper || request !== revision || !snapshot?.files.has(file) || snapshot.tab !== activeTab()) return false;
    const { tab } = snapshot;
    const root = parseLinuxPath(tab.folder)?.path || tab.folder;
    if (!await callHelper(tab.id, '/harness-file', { root, file })) return false;
    // The user may already have switched back, or picked a different repository.
    if (request !== revision || tab !== activeTab()) return false;
    showCode();
    return true;
  }

  function sendTheme(colors) {
    const view = views().harnessView;
    if (view && !view.webContents.isDestroyed()) view.webContents.send('harness:theme', colors);
  }

  return { open, openCurrent, showEmpty, close, showCode, tabActivated, get, openFile, graphCommand, githubCommand, openSecurity, header, sync, sendTheme,
    current: () => page.repo, isOpen, isHome: () => isHomePage(page) };
}

module.exports = { createHarnessView, isHomePage };
