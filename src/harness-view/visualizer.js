// The tools own their visualizations. Host their loopback pages.
const showAgents = (() => {
  const byId = (id) => document.getElementById(id);
  const button = (id) => /** @type {HTMLButtonElement} */ (byId(id));
  const graph = byId('graph');
  const status = byId('graph-status');
  const tabs = byId('tools').querySelectorAll('button');
  const overview = createSessionList((key) => window.host.graph({ type: 'reveal', key }),
    (key) => window.host.graph({ type: 'dismiss', key }));
  const usage = createUsagePanel(() => window.host.graph({ type: 'usage' }), (message) => window.host.graph(message));
  const stalled = createStalledCard(() => window.host.graph({ type: 'stalled' }), (message) => window.host.graph(message));
  // The Dashboard's two columns are live only while it is in view.
  const watch = (on) => {
    overview.watch(on);
    usage.watch(on);
    stalled.watch(on);
  };
  const viewer = document.createElement('iframe');
  viewer.id = 'viewer';
  viewer.sandbox.add('allow-scripts', 'allow-same-origin');
  viewer.referrerPolicy = 'no-referrer';
  const stop = button('stop');
  const download = byId('download');
  const attribution = byId('tool-credit');
  const star = button('tool-star');
  const sponsor = button('tool-sponsor');

  function credit(id) {
    const project = toolCredits[id];
    attribution.hidden = !project;
    if (!project) return;
    byId('tool-owner').textContent = t('by {owner}', { owner: project.repo.split('/')[0] });
    star.title = t('Open {repo} on GitHub to star it', { repo: project.repo });
    star.onclick = () => window.host.openTool(id, 'repo');
    sponsor.hidden = !project.sponsor;
    sponsor.onclick = () => window.host.openTool(id, 'sponsor');
  }

  // Team continues across worktrees. Stopping either viewer returns to the Dashboard.
  let tool = 'overview';
  let viewing = false;
  let reporting = false;
  let preferReport = false;
  let canView = false;
  let requested = '';

  function markTabs() {
    const current = reporting ? 'harness' : tool;
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.value === current));
  }

  let busy = false;
  /** @type {(() => void) | null} */
  let next = null;
  function clearViewer() {
    download.hidden = true;
    viewer.remove();
    viewer.removeAttribute('src');
    status.textContent = '';
  }

  // Wait for the previous stop before launching. Only the last selection
  // matters when several clicks arrive before the main process replies.
  function select(id, error = '') {
    if (busy) {
      if (!next) {
        clearViewer();
        window.host.graph({ type: 'stop' });
      }
      next = () => select(id);
      return;
    }
    tool = id;
    const listing = id === 'overview';
    markTabs();
    credit(id);
    watch(listing && viewing);
    overview.show(listing, error);
    byId('team-scope').hidden = id !== 'office';
    stop.textContent = t('Stop viewing');
    status.textContent = '';
    if (listing) {
      if (viewing && document.activeElement === document.body) tabs[0].focus();
      return;
    }
    busy = true;
    status.textContent = t('Opening visualizer…');
    window.host.graph({ type: 'web', tool, scopeId: byId('team-hosts').dataset.scopeId });
  }

  function showDownload(prompt) {
    const { project, version, commit, id } = prompt;
    const tab = [...tabs].find((item) => item.value === project);
    byId('download-icon').replaceChildren(tab.querySelector('svg').cloneNode(true));
    byId('download-name').textContent = toolCredits[project].name;
    byId('download-version').textContent = 'v' + version;
    const source = button('download-source');
    source.textContent = t('{repo} · {commit} ↗', { repo: toolCredits[project].repo, commit: commit.slice(0, 8) });
    source.title = t('View source for this version of {repo} ↗', { repo: toolCredits[project].repo });
    source.onclick = () => window.host.openTool(project, 'source');
    byId('download-scope').textContent = prompt.scope;
    byId('download-detail').textContent = prompt.detail;
    stop.textContent = t('Cancel');
    button('download-start').onclick = () => {
      stop.textContent = t('Stop viewing');
      download.hidden = true;
      status.textContent = t('Downloading visualizer…');
      window.host.graph({ type: 'download', id });
    };
    status.textContent = '';
    download.hidden = false;
  }

  button('home').onclick = () => {
    if (reporting || viewing) window.host.close();
    else if (preferReport || !canView) window.host.openCurrent();
    else window.host.graph({ type: 'show' });
  };
  for (const tab of tabs) {
    tab.dataset.title = tab.title;
    tab.onclick = () => {
      if (tab.value === 'harness') {
        if (!reporting) window.host.openCurrent();
      } else if (!viewing) {
        // The main process accepts viewer commands only after showing the graph.
        requested = tab.value;
        window.host.graph({ type: 'show' });
      } else if (tab.value !== tool || next) {
        select(tab.value);
      }
    };
  }
  stop.onclick = () => select('overview');
  const updateScope = createScopeControls((message) => window.host.graph(message));
  window.host.onGraph((type, data) => {
    if (type === 'dashboard-scope') {
      updateScope(data);
      if (data.reset) {
        overview.update([], true);
        usage.update({});
        stalled.update(null);
      }
      return;
    }
    if (type === 'team-scope') return showTeamScope(data);
    if (type === 'overview') return overview.update(data);
    if (type === 'usage') return usage.update(data);
    if (type === 'stalled') return stalled.update(data);
    if (type === 'stopped') {
      const resume = next;
      next = null;
      busy = false;
      clearViewer();
      if (resume && viewing) resume();
      else select('overview', data);
    } else if (next || !busy) {
      return;
    } else if (type === 'download') {
      showDownload(data);
    } else if (type === 'web') {
      viewer.title = toolCredits[tool].name;
      viewer.src = data;
      status.before(viewer);
      status.textContent = '';
    }
  });
  select('overview');
  return ({ visible, report, available }) => {
    const entering = (visible && !viewing) || (report && !reporting);
    viewing = visible;
    reporting = report;
    canView = available;
    graph.hidden = !visible;
    // A fallback report without a Git tab should not replace a chosen tab.
    if (available && (visible || report)) preferReport = report;
    for (const tab of tabs) {
      if (tab.value === 'harness') continue;
      tab.disabled = !available;
      tab.title = available ? tab.dataset.title : t('Open a Git worktree to use this tab.');
    }
    if (visible && requested && (requested !== tool || next)) select(requested);
    requested = '';
    if (!visible) next = null;
    markTabs();
    if (entering) [...tabs].find(tab => tab.getAttribute('aria-pressed') === 'true').focus();
    watch(visible && tool === 'overview');
  };
})();
