const { t } = require('../i18n');

// GitHub runs in a separate view. Only the local header can issue browser commands.
function githubURL(value) {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.host === 'github.com' && !url.username && !url.password ? url : null;
}

// A remote may name an arbitrary server starting with "github.". Never use that
// heuristic to decide where to show a sign-in page inside the app.
function githubHome(remote) {
  const url = remote?.url;
  return typeof url === 'string' && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(url)
    && !url.endsWith('/.') && !url.endsWith('/..') ? url : null;
}

/** @param {URL | null} url */
function signInPage(url) {
  return url && /^\/(login|sessions?)(\/|$)/.test(url.pathname);
}

function signInProvider(target) {
  const origin = URL.parse(target)?.origin;
  return origin === 'https://accounts.google.com' || origin === 'https://appleid.apple.com';
}

/** @param {{
 *   create: (preferences: Electron.WebPreferences) => Electron.WebContentsView,
 *   remove: (view: Electron.WebContentsView) => void,
 *   send: (state: { address: string, back: boolean, forward: boolean, loading: boolean, blocked: boolean, failed: boolean }) => void,
 *   openExternal: (url: string) => Promise<unknown>,
 *   messageBox: (options: Electron.MessageBoxOptions) => Promise<{ response: number }>
 * }} options */
function createGithubView({ create, remove, send, openExternal, messageBox }) {
  /** @type {Electron.WebContentsView | null} */
  let view = null;
  let home = null;
  let blocked = false;
  let failed = false;
  let showingHelp = false;

  function update() {
    if (!view?.getVisible()) return;
    const page = view.webContents;
    const history = page.navigationHistory;
    const url = page.getURL();
    send({
      address: githubURL(url) ? url : home,
      back: history.canGoBack(), forward: history.canGoForward(),
      loading: page.isLoadingMainFrame(), blocked, failed,
    });
  }

  function load(url) {
    // did-fail-load reports real errors. Superseded loads also reject.
    view.webContents.loadURL(url).catch(() => {});
  }

  function openInBrowser(url) {
    const current = view;
    openExternal(url).catch(() => {
      if (view !== current) return;
      failed = true;
      update();
    });
  }

  /** @param {Electron.WebContents} page */
  async function explainSignIn(page) {
    if (showingHelp || view?.webContents !== page || !view.getVisible()) return;
    showingHelp = true;
    try {
      const { response } = await messageBox({
        type: 'info',
        message: t('Sign in with a GitHub passkey or password'),
        detail: t('Worktabs can’t use Google or Apple sign-in or share your browser’s session. You can add a passkey or password to the same account in GitHub settings, then sign in here.'),
        buttons: [t('Back to sign-in'), t('Open GitHub settings in browser')],
        defaultId: 0, cancelId: 0,
      });
      if (view?.webContents !== page || !view.getVisible()) return;
      // GitHub leaves the provider button spinning after a canceled submission.
      if (githubURL(page.getURL())?.pathname === '/login') page.reload();
      if (response === 1) openInBrowser('https://github.com/settings/security');
    } finally {
      showingHelp = false;
    }
  }

  /** @param {Electron.WebContents} page */
  function attach(page) {
    const session = page.session;
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    // A new repository reuses this partition, so register the download guard only once.
    session.removeListener('will-download', preventDownload);
    session.on('will-download', preventDownload);

    function canOpen(target) {
      // Stop the form before GitHub replaces the login page with a redirect.
      // Also cover sign-in flows that open the provider in a new window.
      const url = githubURL(target);
      if (url?.pathname.startsWith('/sessions/social/') || (signInProvider(target) && signInPage(githubURL(page.getURL())))) {
        void explainSignIn(page);
        return false;
      }
      if (url) return true;
      blocked = true;
      update();
      return false;
    }
    function guard(event) {
      if (event.isMainFrame && !canOpen(event.url)) event.preventDefault();
    }
    page.on('will-navigate', guard);
    page.on('will-redirect', guard);
    page.setWindowOpenHandler(({ url }) => {
      if (view?.webContents === page && view.getVisible() && canOpen(url)) load(url);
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
      const url = githubURL(page.getURL());
      // Do not replay a sign-in attempt in a different browser session.
      openInBrowser(url && !signInPage(url) ? url.href : home);
    }
    page.focus();
  }

  return { sync, close, command, view: () => view };
}

module.exports = { createGithubView, githubHome };
