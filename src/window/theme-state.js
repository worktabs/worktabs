// The colors of the VS Code theme in the tab in front (theme.js), which the window, the side bar,
// the dialogs and the placeholder pages take. The last one is kept in theme.json for the next
// start. The window and its views are injected, so fakes test it.
const fs = require('fs');
const { THEME_SCRIPT, savedTheme, sidebarTheme, windowBackground } = require('./theme');

// `views()`: { win, dialogView, harnessView, githubView }. `tabs`: the open tabs by id;
// `activeId()`: the tab in front. `changed()`: the side bar is to be sent the new colors.
// `sent(colors)`: the other pages that take them (the Harness view) are to be sent them.
function createThemeState({ file, views, tabs, activeId, changed, remoteTheme = (_tab) => null, systemDark = () => false, sent = (_colors) => {} }) {
  // null until a tab's theme has been read, when the pages are light or dark as the system is.
  let theme = load();

  function load() {
    try {
      return savedTheme(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      return null;
    }
  }

  function background() {
    const dark = theme ? theme.scheme === 'dark' : systemDark();
    return windowBackground(theme) || (dark ? '#1e1e1e' : '#ffffff');
  }

  // Each WebContentsView paints its own blank frame during navigation. The
  // sidebar and dialogs must stay transparent so the views below show through.
  function refreshBackground() {
    const { win, harnessView, githubView } = views();
    const color = background();
    win?.setBackgroundColor(color);
    harnessView?.setBackgroundColor(color);
    githubView?.setBackgroundColor(color);
    for (const tab of tabs.values()) tab.view?.setBackgroundColor(color);
  }

  function set(next) {
    if (JSON.stringify(next) === JSON.stringify(theme)) return;
    theme = next;
    refreshBackground();
    const { dialogView } = views();
    if (dialogView && !dialogView.webContents.isDestroyed()) dialogView.webContents.send('dialog:theme', theme);
    sent(theme);
    fs.writeFileSync(file, `${JSON.stringify(theme, null, 2)}\n`);
  }

  // Reads the colors of the VS Code theme in a tab: once its VS Code is up (its helper extension
  // has said where it listens) and whenever its theme changes (the helper tells that too), in
  // front or not, so switching to it shows its theme at once.
  async function read(tab) {
    if (tab.server !== 'running') return;
    const result = await (remoteTheme(tab) ?? tab.view.webContents.executeJavaScript(THEME_SCRIPT)).catch(() => null);
    const colors = sidebarTheme(result);
    if (!colors || tabs.get(tab.id) !== tab) return;
    tab.theme = colors;
    if (tab.id === activeId()) {
      set(colors);
      changed();
    }
  }

  return { current: () => theme, set, read, background, refreshBackground };
}

module.exports = { createThemeState };
