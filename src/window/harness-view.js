// The header stays above the workbench. Its page expands for Harness or Visualizer.
const path = require('path');
const { parseWslPath } = require('../wsl/wsl');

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

/**
 * @param {{ views: () => { win: any, sidebar: any, harnessView: any }, activeTab: () => any,
 *   load: (repo: string, folder: string) => Promise<any>, theme: () => any,
 *   enabled?: boolean, fallbackRepo?: () => string | null, layout?: (force: boolean) => void, callHelper?: (id: string, route: string, body: any) => Promise<unknown>,
 *   overview?: (tab: any) => ReturnType<typeof import('./session-overview').sessionOverview>,
 *   visualizer?: ReturnType<typeof import('./visualizer').createVisualizer>,
 *   changed: () => void }} options
 * `load`: the data for a repository (harness-view-data.js).
 * `changed`: the side bar is to show which repository is open.
 */
function createHarnessView({ views, activeTab, load, theme, changed, enabled = true, fallbackRepo = () => null, layout = () => {}, callHelper, visualizer, overview }) {
  // The repository shown, or null while the view is closed.
  let repo = null;
  let previous = null;
  let revision = 0;
  let snapshot = null;
  let graph = false;
  let empty = null;

  // Keep the latest startup message while a tab or a report covers it.
  function showEmpty(title, detail = '', progress = null) {
    empty = { title, detail, progress };
    sync();
  }

  const isOpen = () => graph || repo !== null;

  function header() {
    const tab = activeTab();
    const target = repo || tab?.repo || null;
    return { visible: enabled && Boolean(target || fallbackRepo()), open: isOpen(), graph, graphEnabled: Boolean(visualizer), canGraph: Boolean(tab?.repo && visualizer),
      empty: !tab && !isOpen() ? empty : null, repo: target, distro: parseWslPath(tab?.folder)?.distro || '' };
  }

  // Host and repository lookups can finish after activation. Only a change in the space the
  // page occupies needs a layout pass over all the workbenches.
  function sync(force = false) {
    const { win, harnessView } = views();
    if (!win || !harnessView || harnessView.webContents.isDestroyed()) return;
    if (graph && !activeTab()?.repo) graph = false;
    const next = header();
    const expanded = (state) => Boolean(state?.open || state?.empty);
    if (force || !previous || expanded(previous) !== expanded(next)) layout(force);
    if (force || previous?.empty !== next.empty || previous?.visible !== next.visible || next.repo !== previous?.repo || next.distro !== previous?.distro || next.open !== previous?.open ||
        next.graph !== previous?.graph || next.canGraph !== previous?.canGraph) {
      harnessView.webContents.send('harness:header', next);
    }
    previous = next;
    visualizer?.sync(activeTab(), graph, overview);
    if (force) {
      sendTheme(theme());
      if (repo) harnessView.webContents.send('harness:show', repo);
    }
  }

  // With no Git tab, start with a listed repository and let the picker switch from there.
  function openCurrent() {
    open(header().repo || fallbackRepo());
  }

  function show(next, showGraph) {
    const { win, harnessView } = views();
    if (!enabled || !win || !harnessView || typeof next !== 'string' || !next) return;
    const wasOpen = isOpen();
    graph = showGraph;
    repo = graph ? null : next;
    revision++;
    snapshot = null;
    if (!wasOpen) {
      // The tab under it is hidden, so it does not count as in view (seen-conversations.js).
      activeTab()?.view.setVisible(false);
    }
    sync();
    if (!graph) harnessView.webContents.send('harness:show', repo);
    harnessView.webContents.focus();
    changed();
  }

  function open(next) {
    show(next, false);
  }

  function graphCommand(message) {
    if (!visualizer) return;
    if (message?.type === 'show') return show(activeTab()?.repo, true);
    if (graph) return visualizer.command(message);
  }

  // Closed by Code or Esc: the tab in front comes back, with the focus.
  function close() {
    const { win, sidebar } = views();
    if (!win) return;
    if (!isOpen()) {
      activeTab()?.view.webContents.focus();
      return;
    }
    tabActivated();
    const tab = activeTab();
    if (tab) {
      tab.view.setVisible(true);
      tab.view.webContents.focus();
    } else {
      sidebar.webContents.focus();
    }
  }

  // A tab chosen while the view is open takes its place: the lifecycle shows the tab itself.
  function tabActivated() {
    if (!isOpen()) return;
    graph = false;
    repo = null;
    revision++;
    snapshot = null;
    sync();
    changed();
  }

  // What the page draws: the repository shown, its data, and the theme. null while closed.
  async function get() {
    if (repo === null) return null;
    const shown = repo;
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
    const root = parseWslPath(tab.folder)?.path || tab.folder;
    if (!await callHelper(tab.id, '/harness-file', { root, file })) return false;
    // The user may already have switched back, or picked a different repository.
    if (request !== revision || tab !== activeTab()) return false;
    close();
    return true;
  }

  function sendTheme(colors) {
    const view = views().harnessView;
    if (view && !view.webContents.isDestroyed()) view.webContents.send('harness:theme', colors);
  }

  return { open, openCurrent, showEmpty, close, tabActivated, get, openFile, graphCommand, header, sync, sendTheme, current: () => repo, isOpen };
}

module.exports = { createHarnessView };
