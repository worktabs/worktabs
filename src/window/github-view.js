// GitHub runs in a separate view. Only the local header can issue browser commands.
function githubPage(value) {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.host === 'github.com' && !url.username && !url.password;
}

// A remote may name an arbitrary server starting with "github.". Never use that
// heuristic to decide where to show a sign-in page inside the app.
function githubHome(remote) {
  const url = remote?.url;
  return typeof url === 'string' && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(url)
    && !url.endsWith('/.') && !url.endsWith('/..') ? url : null;
}

/** @param {{
 *   create: (preferences: Electron.WebPreferences) => Electron.WebContentsView,
 *   remove: (view: Electron.WebContentsView) => void,
 *   send: (state: { address: string, back: boolean, forward: boolean, loading: boolean, blocked: boolean, failed: boolean }) => void,
 *   openExternal: (url: string) => Promise<void>
 * }} options */
function createGithubView({ create, remove, send, openExternal }) {
  /** @type {Electron.WebContentsView | null} */
  let view = null;
  let home = null;
  let blocked = false;
  let failed = false;

  function update() {
    if (!view?.getVisible()) return;
    const page = view.webContents;
    const history = page.navigationHistory;
    const url = page.getURL();
    send({
      address: githubPage(url) ? url : home,
      back: history.canGoBack(), forward: history.canGoForward(),
      loading: page.isLoadingMainFrame(), blocked, failed,
    });
  }

  function load(url) {
    // did-fail-load reports real errors. Superseded loads also reject.
    view.webContents.loadURL(url).catch(() => {});
  }

  /** @param {Electron.WebContents} page */
  function attach(page) {
    const session = page.session;
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    // A new repository reuses this partition, so register the download guard only once.
    session.removeListener('will-download', preventDownload);
    session.on('will-download', preventDownload);

    function guard(event) {
      if (!event.isMainFrame || githubPage(event.url)) return;
      event.preventDefault();
      blocked = true;
      update();
    }
    page.on('will-navigate', guard);
    page.on('will-redirect', guard);
    page.setWindowOpenHandler(({ url }) => {
      if (view?.webContents === page && view.getVisible()) {
        if (githubPage(url)) load(url);
        else {
          blocked = true;
          update();
        }
      }
      return { action: 'deny' };
    });
    page.on('did-start-navigation', (event) => {
      if (!event.isMainFrame) return;
      blocked = failed = false;
      update();
    });
    page.on('did-fail-load', (_event, code, _description, _url, main) => {
      if (main && code !== -3) {
        failed = true;
        update();
      }
    });
    page.on('render-process-gone', () => {
      failed = true;
      update();
    });
    page.on('did-navigate', update);
    page.on('did-navigate-in-page', update);
    page.on('did-stop-loading', update);
  }

  function preventDownload(event) {
    event.preventDefault();
    blocked = true;
    update();
  }

  function close() {
    if (!view) return;
    const old = view;
    view = null;
    remove(old);
    old.webContents.close();
  }

  // Keep the page (including scroll position and history) across view switches,
  // but never show the previous repository's page in a new repository.
  function sync(url, visible, force = false) {
    if (url !== home) {
      close();
      home = url;
    }
    if (!visible || !home) {
      if (view?.getVisible()) view.setVisible(false);
      return;
    }
    if (!view) {
      view = create({ partition: 'persist:worktabs-github', disableDialogs: true });
      attach(view.webContents);
      blocked = failed = false;
      load(home);
    } else if (view.getVisible() && !force) return;
    view.setVisible(true);
    update();
  }

  function command(action) {
    if (!view?.getVisible()) return;
    const page = view.webContents;
    const history = page.navigationHistory;
    if (action === 'back' && history.canGoBack()) history.goBack();
    if (action === 'forward' && history.canGoForward()) history.goForward();
    if (action === 'reload') page.reload();
    if (action === 'home') load(home);
    if (action === 'external') {
      const url = page.getURL();
      openExternal(githubPage(url) ? url : home).catch(() => {
        failed = true;
        update();
      });
    }
    page.focus();
  }

  return { sync, close, command, view: () => view };
}

module.exports = { createGithubView, githubHome };
