// The Harness view (src/harness-view/): one repository's harness, shown in the tab area in place
// of the tab in front, until it is closed or a tab is chosen. The window, its views and the data
// are injected, so fakes test it.

/**
 * @param {{ views: () => { win: any, sidebar: any, harnessView: any }, activeTab: () => any,
 *   raise: (view: any) => void, load: (repo: string) => Promise<any>, theme: () => any,
 *   changed: () => void }} options
 * `raise`: puts the view over the tabs (a tab opened since is above it). `load`: the data for a
 * repository (harness-view-data.js). `changed`: the side bar is to show which repository is open.
 */
function createHarnessView({ views, activeTab, raise, load, theme, changed }) {
  // The repository shown, or null while the view is closed.
  let repo = null;

  function open(next) {
    const { win, harnessView } = views();
    if (!win || !harnessView || typeof next !== 'string' || !next) return;
    const wasOpen = repo !== null;
    repo = next;
    if (!wasOpen) {
      raise(harnessView);
      harnessView.setVisible(true);
      // The tab under it is hidden, so it does not count as in view (seen-conversations.js).
      activeTab()?.view.setVisible(false);
    }
    harnessView.webContents.send('harness:show', repo);
    harnessView.webContents.focus();
    changed();
  }

  // Closed by its button or Esc: the tab in front comes back, with the focus.
  function close() {
    const { win, sidebar, harnessView } = views();
    if (repo === null || !win) return;
    repo = null;
    harnessView.setVisible(false);
    const tab = activeTab();
    if (tab) {
      tab.view.setVisible(true);
      tab.view.webContents.focus();
    } else {
      sidebar.webContents.focus();
    }
    changed();
  }

  // A tab chosen while the view is open takes its place: the lifecycle shows the tab itself.
  function tabActivated() {
    if (repo === null) return;
    repo = null;
    views().harnessView?.setVisible(false);
    changed();
  }

  // What the page draws: the repository shown, its data, and the theme. null while closed.
  async function get() {
    if (repo === null) return null;
    const shown = repo;
    const data = await load(shown);
    // Switched or closed while it was read.
    if (repo !== shown) return null;
    return { ...data, theme: theme(), now: Date.now() };
  }

  function sendTheme(colors) {
    const view = views().harnessView;
    if (view && !view.webContents.isDestroyed()) view.webContents.send('harness:theme', colors);
  }

  return { open, close, tabActivated, get, sendTheme, current: () => repo, isOpen: () => repo !== null };
}

module.exports = { createHarnessView };
