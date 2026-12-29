const { providerOf } = require('../agents/providers');
const { t } = require('../i18n');
const { parseSshPath } = require('../wsl/ssh');
const { requestHooks, withAllowlist } = require('../network/request-hooks');
const { repoKey } = require('./session-overview');

/** @typedef {'all' | 'repo' | 'worktree'} DashboardMode */
/** @typedef {{ id: string, folder: string, repo?: string | null, branch?: string | null, name?: string }} DashboardTab */

const folderName = (folder) => folder.split(/[\\/]/).filter(Boolean).pop() || folder;

/** @param {DashboardTab[]} tabs @param {'repo' | 'worktree'} mode */
function scopeOptions(tabs, mode) {
  const options = new Map();
  const counts = new Map();
  for (const tab of tabs) {
    const key = mode === 'repo' ? repoKey(tab.repo) : tab.id;
    if (options.has(key)) continue;
    const repo = folderName(tab.repo);
    const name = mode === 'repo' ? repo : t('{repo} / {branch}', { repo, branch: tab.branch || tab.name || folderName(tab.folder) });
    options.set(key, { id: tab.id, name, path: mode === 'repo' ? tab.repo : tab.folder });
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  for (const option of options.values()) {
    if (counts.get(option.name) > 1) option.name = t('{name} ({path})', option);
  }
  return options;
}

/**
 * @typedef {{ refresh: () => Promise<boolean>, data: (tab: any) => Promise<any>,
 *   refreshPulls?: () => Promise<boolean>, openPull?: (key: string) => void, openSettings?: () => void }} UsageFeed
 * The Dashboard's token usage (src/usage/): `data` for a tab, and `refresh`, which reads the
 * agents' logs again unless they were just read (and asks GitHub about merged pull requests
 * unless it was just asked) and resolves whether anything changed. `refreshPulls` asks GitHub
 * again now (the PR view's Refresh), and `openPull` opens a pull request the PR view shows.
 */

// Team belongs to the window. Rungraph and pending launches still belong
// to one worktree, including the download confirmation.
/**
 * @typedef {{ data: (active: any, target: any, isCurrent: () => boolean) => Promise<any>,
 *   command: (message: any, active: any, target: any, mode: DashboardMode) => Promise<void> }} StalledFeed
 * The Dashboard's stalled conversations and worktrees (createStalledFeed in src/repos/stalled.js).
 */

/**
 * dismissSubagent hides one Activity row of a Claude subagent not confirmed to end (#504).
 * @param {{ revealSession: any, dismissSubagent?: (tabId: any, sessionId: any, seq: number) => void, prepareWeb: any, startWeb: any, send: (type: string, data?: any) => void, teamSources?: () => string[], usage?: UsageFeed, stalled?: StalledFeed, tabs?: () => DashboardTab[] }} options
 */
function createVisualizer({ revealSession, dismissSubagent, prepareWeb, startWeb, send, teamSources = () => [], usage, stalled, tabs = () => [] }) {
  let lastScope = '';
  function scope() {
    const sources = run?.sources || teamSources();
    const unavailable = run?.unavailable || [];
    const key = JSON.stringify([sources, unavailable]);
    if (sources.length && lastScope !== key) send('team-scope', { sources, unavailable });
    lastScope = key;
    return sources;
  }

  let owner = null;
  let visible = false;
  let overview;
  let previousCards = '';
  let previousControls = '';
  /** @type {DashboardMode} */
  let mode = 'all';
  /** @type {{ repo?: { id: string, key: string }, worktree?: string }} */
  const selection = {};
  let dashboard = null;
  let usageRequest = 0;
  let stalledRequest = 0;
  let run = null;
  let request = 0;
  // Whether the page showed the Dashboard's usage (and its stalled list) since the view was last shown.
  let usageShown = false;
  let stalledShown = false;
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
    if (old.sources) scope();
    send('stopped', error);
  }

  const gitTabs = () => tabs().filter((tab) => tab?.repo);
  const inRepository = (tab, key) => repoKey(tab.repo) === key;
  function scopeTarget(open) {
    if (mode === 'repo' && selection.repo) {
      const { id, key } = selection.repo;
      open ||= gitTabs();
      return open.find((tab) => tab.id === id && inRepository(tab, key)) ||
        open.find((tab) => inRepository(tab, key)) || owner;
    }
    if (mode === 'worktree' && selection.worktree) {
      return (open || gitTabs()).find((tab) => tab.id === selection.worktree) || owner;
    }
    return owner;
  }
  const isCurrentDashboard = (snapshot) => dashboard === snapshot && scopeTarget() === snapshot.target && snapshot.target.repo === snapshot.repo;

  async function sendUsage() {
    const snapshot = dashboard;
    if (!usage || !snapshot) return;
    usageShown = true;
    const id = ++usageRequest;
    const current = () => isCurrentDashboard(snapshot) && id === usageRequest;
    const push = async () => {
      const data = await usage.data(snapshot.target);
      if (current()) send('usage', data);
      return data;
    };
    try {
      const first = await push();
      if (!current()) return;
      const refreshed = await usage.refresh();
      if (current() && (refreshed || first.reading)) await push();
    } catch (error) {
      if (current()) send('usage', { error: error.message });
    }
  }

  async function sendStalled() {
    const snapshot = dashboard;
    if (!stalled || !snapshot) return;
    stalledShown = true;
    const id = ++stalledRequest;
    const current = () => isCurrentDashboard(snapshot) && id === stalledRequest;
    try {
      const data = await stalled.data(snapshot.owner, snapshot.target, current);
      if (current()) send('stalled', data);
    } catch (error) {
      if (current()) send('stalled', { error: error.message });
    }
  }

  function syncDashboard(force = false) {
    if (!visible) {
      dashboard = null;
      previousCards = previousControls = '';
      usageShown = stalledShown = false;
      return;
    }
    const open = gitTabs();
    if (selection.repo && !open.some((tab) => inRepository(tab, selection.repo.key))) delete selection.repo;
    if (selection.worktree && !open.some((tab) => tab.id === selection.worktree)) delete selection.worktree;
    const target = scopeTarget(open);
    const changed = !dashboard || dashboard.mode !== mode || dashboard.owner !== owner ||
      dashboard.target !== target || dashboard.repo !== target.repo;
    if (changed) dashboard = { mode, owner, target, repo: target.repo };
    const options = mode === 'all' ? new Map() : scopeOptions(open, mode);
    const selectedId = options.get(mode === 'repo' && target.repo ? repoKey(target.repo) : target.id)?.id || '';
    const controls = { mode, options: [...options.values()].map(({ id, name }) => ({ id, name })), selectedId };
    const serialized = JSON.stringify(controls);
    if (owner.repo && (force || changed || serialized !== previousControls)) {
      send('dashboard-scope', { ...controls, reset: force || changed });
    }
    previousControls = serialized;
    if (overview) {
      const cards = overview(target).map((entry) => entry.card);
      const serialized = JSON.stringify(cards);
      if (force || changed || serialized !== previousCards) send('overview', cards);
      previousCards = serialized;
    }
    if (force || changed) {
      if (usageShown) void sendUsage();
      if (stalledShown) void sendStalled();
    }
  }

  function sync(tab, showing, list = undefined, force = false) {
    if (force) lastScope = '';
    const team = run?.tool === 'office' && run.viewer && tab?.repo && !parseSshPath(tab.folder);
    if ((tab !== owner && !team) || (!showing && !run?.viewer)) stop();
    scope();
    overview = list;
    owner = tab;
    visible = Boolean(tab && showing);
    syncDashboard(force);
  }

  // Only the header has this in-memory partition. Keep the capability out of the
  // page, URLs and cookies (which would be shared across loopback ports).
  /** @param {import('electron').WebContents} page */
  function attach(page) {
    const id = page.id;
    const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
    const allowed = (details, access) => access && details.webContentsId === id && new URL(details.url).origin === access.origin;
    // Shared with the outbound check, which runs first (request-hooks.js).
    const hooks = requestHooks(page.session);
    hooks.add('beforeRequest', filter, (details) => (allowed(details, run?.access) ? undefined : { cancel: true }));
    hooks.add('beforeSendHeaders', filter, (details) => {
      const access = run?.access;
      if (!allowed(details, access)) return { cancel: true };
      return { requestHeaders: { ...details.requestHeaders, 'X-Worktabs-Visualizer': access.token } };
    });
    // WebRTC and WebTransport pass neither handler above. The preload removes both, but it does
    // not run in a frame that a script leaves empty, nor in a worker. Chromium holds those to this
    // header as well. Every response has it, since a worker takes it from its own script.
    hooks.add('headersReceived', filter, (details) => {
      const access = run?.access;
      if (!allowed(details, access)) return { cancel: true };
      return { responseHeaders: withAllowlist(details.responseHeaders, `("${access.origin}/*"); redirects=block; webrtc=block`) };
    });
  }

  async function openWeb(tool, scopeId) {
    if (run || (tool !== 'office' && tool !== 'rungraph')) return;
    if (parseSshPath(owner.folder)) return send('stopped', t('Visualizers are unavailable over SSH.'));
    const sources = tool === 'office' ? scope() : null;
    // A new WSL connection can arrive between displaying the list and clicking Team.
    if (sources?.length && scopeId !== JSON.stringify(sources)) {
      return send('stopped', t('The environment list changed. Open Team again to use the updated list.'));
    }
    const current = run = { tool, viewer: null, access: null, sources, unavailable: [] };
    send('opening');
    try {
      const prepared = await prepareTool(current, owner);
      if (current !== run) return;
      if (!prepared) return stop();
      current.viewer = startWeb(owner, { tool, ...prepared, ...(sources?.length ? { sources } : {}) },
        (url, token) => {
          if (run !== current) return;
          current.access = { origin: new URL(url).origin, token };
          send('web', url);
        },
        (failed) => {
          if (run !== current) return;
          current.viewer = null;
          stop(failed ? t('The visualizer server stopped. Check that code-server is ready and supports the required permissions.') : '');
        },
        (unavailable) => {
          if (current !== run) return;
          current.unavailable = unavailable;
          scope();
        });
    } catch (error) {
      if (run === current) stop(t('Could not open the visualizer. {error}', { error: error.message }));
    }
  }

  async function command(message) {
    if (!visible || !message) return;
    if (message.type === 'web') return openWeb(message.tool, message.scopeId);
    if (message.type === 'stop') return stop();
    if (message.type === 'dashboard-scope') {
      const next = message.mode;
      if (!owner.repo || (next !== 'all' && next !== 'repo' && next !== 'worktree')) return;
      if (next !== 'all' && typeof message.tabId === 'string') {
        const tab = gitTabs().find((tab) => tab.id === message.tabId);
        if (!tab) return syncDashboard();
        if (next === 'repo') selection.repo = { id: tab.id, key: repoKey(tab.repo) };
        else selection.worktree = tab.id;
      }
      mode = next;
      return syncDashboard();
    }
    if (message.type === 'usage') return sendUsage();
    if (message.type === 'usage-settings') return usage?.openSettings?.();
    if (message.type === 'usage-pulls' && usage?.refreshPulls) {
      await usage.refreshPulls();
      return sendUsage();
    }
    if (message.type === 'usage-pull' && typeof message.key === 'string') return usage?.openPull?.(message.key);
    if (message.type === 'stalled') return sendStalled();
    // The card's actions, then the list again: an archived conversation or a removed worktree goes.
    if (stalled && typeof message.type === 'string' && message.type.startsWith('stalled-')) {
      await stalled.command(message, owner, scopeTarget(), mode);
      return sendStalled();
    }
    if (message.type === 'download') {
      if (!run?.pending || message.id !== run.pending.id) return;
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
    if (message.type === 'dismiss') {
      const target = quietSubagent(message.key);
      if (target) dismissSubagent?.(target.tabId, target.sessionId, target.seq);
    }
  }

  // The subagent row a dismissal names, resolved against live rows as `reveal` does. The
  // key is page input: it must have the shape sessionOverview gives a subagent's row,
  // [tabId, sessionId, 'agent', seq], name one shown now, and that row must still offer the
  // action (not confirmed to end). Anything else is ignored.
  /** @param {unknown} key */
  function quietSubagent(key) {
    if (typeof key !== 'string' || key.length > 2048) return null;
    let parts;
    try {
      parts = JSON.parse(key);
    } catch {
      return null;
    }
    if (!Array.isArray(parts) || parts.length !== 4 || parts[2] !== 'agent' || !Number.isSafeInteger(parts[3]) || parts[3] < 1) return null;
    const [tabId, sessionId, , seq] = parts;
    const entry = overview?.(owner).find((item) => item.tabId === tabId && item.sessionId === sessionId);
    // Of an agent whose subagents have rows of their own: another's children are conversations.
    if (!entry || !providerOf(entry.card.provider)?.conversations.subagents) return null;
    const child = entry.card.children?.find((item) => item.key === key);
    if (child?.display?.state !== 'quiet' || !child.display.subagent) return null;
    return { tabId, sessionId, seq };
  }

  // The open viewer's address, the one local service of the header's session for the outbound
  // rules (docs/outbound.md#local-services), or null when no viewer is open.
  function localService() {
    const origin = run?.access ? new URL(run.access.origin) : null;
    return origin ? { protocol: origin.protocol.slice(0, -1), host: origin.hostname, port: Number(origin.port) || (origin.protocol === 'https:' ? 443 : 80) } : null;
  }

  return { attach, command, sync, stop, localService,
    refreshStalled: () => (stalledShown ? sendStalled() : undefined),
    refreshUsage: () => (usageShown ? sendUsage() : undefined) };
}

module.exports = { createVisualizer };
