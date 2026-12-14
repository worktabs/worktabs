const { graphSessions } = require('../harness/zoetrope');
const { t } = require('../i18n');

function sizeOf({ cols, rows }) {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && cols <= 1000 && rows >= 1 && rows <= 500;
}

// Keep one graph while switching views in the same worktree. A new worktree must never
// inherit either the previous transcript or a pending launch.
function createVisualizer({ shown = (_tab) => [], conversations, prepare, start, prepareWeb, startWeb, send }) {
  let owner = null;
  let visible = false;
  let previous = '';
  let overview;
  let previousCards = '';
  let run = null;

  function stop(error = '') {
    if (!run) return;
    const old = run;
    run = null;
    old.viewer?.stop();
    send('stopped', error);
  }

  function sessions() {
    return graphSessions(conversations(owner.id), shown(owner));
  }

  function sync(tab, showing, list = undefined) {
    if (tab !== owner || (!showing && (!run?.viewer || run.detail))) stop();
    overview = list;
    owner = tab;
    visible = Boolean(tab && showing);
    if (!visible) {
      previous = previousCards = '';
      return;
    }
    if (overview) {
      const entries = overview(tab);
      const detail = run?.detail;
      if (detail && !entries.some((entry) => matches(entry, detail))) stop();
      const cards = entries.map((entry) => entry.card);
      const serialized = JSON.stringify(cards);
      if (serialized !== previousCards) send('overview', cards);
      previousCards = serialized;
    }
    const choices = sessions();
    const key = JSON.stringify(choices);
    if (key !== previous) {
      previous = key;
      send('sessions', choices);
    }
  }

  // Only the header has this in-memory partition. Keep the capability out of the
  // page, URLs and cookies (which would be shared across loopback ports).
  /** @param {import('electron').WebContents} page */
  function attach(page) {
    const id = page.id;
    page.session.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const access = run?.access;
      if (!access || details.webContentsId !== id || new URL(details.url).origin !== access.origin) {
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
      const dir = await prepareWeb(owner, tool);
      if (current !== run) return;
      if (!dir) return stop();
      current.viewer = startWeb(owner, { tool, dir, privacy },
        (url, token) => {
          if (run !== current) return;
          current.access = { origin: new URL(url).origin, token };
          send('web', url);
        },
        (failed) => {
          if (run !== current) return;
          current.viewer = null;
          stop(failed ? t('The visualizer server stopped. Check that code-server is ready.') : '');
        });
    } catch (error) {
      if (run === current) stop(t('Could not open the visualizer. {error}', { error: error.message }));
    }
  }

  function matches(entry, detail) {
    return entry.tab === detail.tab && entry.card.key === detail.card.key &&
      entry.session?.id === detail.session.id && entry.session.provider === detail.session.provider;
  }

  async function command(message) {
    if (!visible || !message) return;
    if (message.type === 'web') return openWeb(message.tool, message.privacy);
    if (message.type === 'stop') return stop();
    if (message.type === 'input') {
      if (typeof message.data === 'string' && message.data.length <= 8192) run?.viewer?.send?.({ type: 'input', data: message.data });
      return;
    }
    if (!sizeOf(message)) return;
    const { cols, rows } = message;
    if (message.type === 'resize') {
      run?.viewer?.send?.({ type: 'resize', cols, rows });
      return;
    }
    const inspect = message.type === 'inspect';
    if ((!inspect && message.type !== 'start') || run || typeof message.follow !== 'boolean') return;
    const { key, follow } = message;
    const detail = inspect && overview?.(owner).find((entry) => entry.card.key === key);
    const find = () => sessions().find((s) => `${s.provider}:${s.id}` === key);
    const session = inspect ? detail?.session : find();
    const missing = () => inspect ? t('This session is no longer available.') : t('Choose a conversation from this worktree.');
    if (!session) return send('stopped', missing());
    const target = inspect ? detail.tab : owner;
    const current = run = { viewer: null, detail };
    send('opening');
    try {
      const exe = await prepare(target);
      if (current !== run) return;
      if (!exe) return stop();
      if (inspect ? !overview(owner).some((entry) => matches(entry, detail)) : !find()) return stop(missing());
      const { provider, id } = session;
      current.viewer = start(target, exe, { provider, id, follow, cols, rows },
        (text) => { if (run === current) send('output', text); },
        (failed) => {
          if (run !== current) return;
          current.viewer = null;
          stop(failed ? t('Zoetrope exited with an error. Check that the transcript is still available and code-server is ready.') : '');
        });
      send('started');
    } catch (error) {
      if (run === current) stop(t('Could not open Zoetrope. {error}', { error: error.message }));
    }
  }

  return { attach, command, sync, stop };
}

module.exports = { createVisualizer };
