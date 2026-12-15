const { t } = require('../i18n');

// Keep one graph while switching views in the same worktree. A new worktree must never
// inherit either the previous transcript or a pending launch.
function createVisualizer({ revealSession, prepareWeb, startWeb, send }) {
  let owner = null;
  let visible = false;
  let overview;
  let previousCards = '';
  let run = null;
  let request = 0;
  const preparing = new Map();

  // Bind consent to one pending launch. A delayed WSL probe or a click from
  // a previous card cannot authorize the next tool.
  function ask(current, prompt) {
    if (current !== run) return Promise.resolve({ response: 1 });
    return new Promise((resolve) => {
      const id = ++request;
      current.pending = { id, resolve };
      send('download', { ...prompt, id });
    });
  }

  // An approved installation may finish after switching away. Let a quick
  // return reuse its files instead of racing two installs into the same cache.
  async function prepareTool(current, target) {
    const { tool } = current;
    while (preparing.has(tool)) {
      await preparing.get(tool).catch(() => {});
      if (run !== current) return null;
    }
    const confirm = (prompt) => ask(current, prompt);
    const task = prepareWeb(target, tool, confirm);
    preparing.set(tool, task);
    try {
      return await task;
    } finally {
      preparing.delete(tool);
    }
  }

  function stop(error = '') {
    if (!run) return;
    const old = run;
    run = null;
    old.pending?.resolve({ response: 1 });
    old.viewer?.stop();
    send('stopped', error);
  }

  function sync(tab, showing, list = undefined) {
    if (tab !== owner || (!showing && !run?.viewer)) stop();
    overview = list;
    owner = tab;
    visible = Boolean(tab && showing);
    if (!visible || !overview) {
      previousCards = '';
      return;
    }
    const cards = overview(tab).map((entry) => entry.card);
    const serialized = JSON.stringify(cards);
    if (serialized !== previousCards) send('overview', cards);
    previousCards = serialized;
  }

  // Only the header has this in-memory partition. Keep the capability out of the
  // page, URLs and cookies (which would be shared across loopback ports).
  /** @param {import('electron').WebContents} page */
  function attach(page) {
    const id = page.id;
    const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
    const allowed = (details, access) => access && details.webContentsId === id && new URL(details.url).origin === access.origin;
    page.session.webRequest.onBeforeRequest(filter, (details, callback) =>
      callback({ cancel: !allowed(details, run?.access) }));
    page.session.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
      const access = run?.access;
      if (!allowed(details, access)) {
        return callback({ cancel: true });
      }
      return callback({ requestHeaders: { ...details.requestHeaders, 'X-Worktabs-Visualizer': access.token } });
    });
  }

  async function openWeb(tool, privacy = false) {
    if ((tool !== 'office' && tool !== 'rungraph') || typeof privacy !== 'boolean') return;
    // The office applies privacy at startup. Revoke the previous server's access first.
    if (tool === 'office' && run?.tool === 'office' && run.access && run.privacy !== privacy) stop();
    if (run) return;
    const current = run = { tool, privacy, viewer: null, access: null };
    send('opening');
    try {
      const prepared = await prepareTool(current, owner);
      if (current !== run) return;
      if (!prepared) return stop();
      current.viewer = startWeb(owner, { tool, ...prepared, privacy: current.privacy },
        (url, token) => {
          if (run !== current) return;
          current.access = { origin: new URL(url).origin, token };
          send('web', url);
        },
        (failed) => {
          if (run !== current) return;
          current.viewer = null;
          stop(failed ? t('The visualizer server stopped. Check that code-server is ready and supports the required permissions.') : '');
        });
    } catch (error) {
      if (run === current) stop(t('Could not open the visualizer. {error}', { error: error.message }));
    }
  }

  async function command(message) {
    if (!visible || !message) return;
    if (message.type === 'web') return openWeb(message.tool, message.privacy);
    if (message.type === 'stop') return stop();
    if (message.type === 'download') {
      if (!run?.pending || message.id !== run.pending.id || typeof message.privacy !== 'boolean') return;
      if (run.tool === 'office') run.privacy = message.privacy;
      run.pending.resolve({ response: 0 });
      run.pending = null;
      return;
    }
    if (message.type === 'reveal' && !run) {
      // Recheck against live rows. An archived conversation or a closed tab
      // must not activate a different chat after a stale card click.
      const entry = overview?.(owner).find(({ card }) => card.key === message.key);
      if (!entry?.card.available || !entry.card.saved) return send('stopped', t('This session is no longer available.'));
      return revealSession(entry.tabId, entry.sessionId);
    }
  }

  return { attach, command, sync, stop };
}

module.exports = { createVisualizer };
