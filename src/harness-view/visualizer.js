// The tools own their visualizations. Host their loopback pages.
const showVisualizer = (() => {
  const byId = (id) => document.getElementById(id);
  const button = (id) => /** @type {HTMLButtonElement} */ (byId(id));
  const graph = byId('graph');
  const status = byId('graph-status');
  const tabs = byId('tools').querySelectorAll('button');
  const overview = createSessionList((key) => window.host.graph({ type: 'reveal', key }));
  const viewer = document.createElement('iframe');
  viewer.id = 'viewer';
  viewer.title = t('Visualizer');
  viewer.sandbox.add('allow-scripts', 'allow-same-origin');
  viewer.referrerPolicy = 'no-referrer';
  const privacy = /** @type {HTMLInputElement} */ (byId('office-private'));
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

  let tool = 'overview';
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
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.value === id));
    credit(id);
    overview.watch(listing && !graph.hidden);
    overview.show(listing, error);
    byId('office-mode').hidden = id !== 'office';
    privacy.disabled = true;
    stop.textContent = t('Stop viewing');
    status.textContent = '';
    if (listing) {
      if (!graph.hidden && document.activeElement === document.body) tabs[0].focus();
      return;
    }
    busy = true;
    status.textContent = t('Opening visualizer…');
    window.host.graph({ type: 'web', tool, privacy: id === 'office' && privacy.checked });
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
      privacy.disabled = true;
      status.textContent = t('Downloading visualizer…');
      window.host.graph({ type: 'download', id, privacy: privacy.checked });
    };
    status.textContent = '';
    privacy.disabled = false;
    download.hidden = false;
  }

  button('visualizer').addEventListener('click', () => window.host.graph({ type: 'show' }));
  for (const tab of tabs) {
    tab.onclick = () => {
      if (tab.value !== tool || next) select(tab.value);
    };
  }
  privacy.onchange = () => {
    if (download.hidden) select('office');
  };
  stop.onclick = () => select('overview');
  window.host.onGraph((type, data) => {
    if (type === 'overview') return overview.update(data);
    if (type === 'stopped') {
      const resume = next;
      next = null;
      busy = false;
      clearViewer();
      if (resume && !graph.hidden) resume();
      else select('overview', data);
    } else if (next || !busy) {
      return;
    } else if (type === 'download') {
      showDownload(data);
    } else if (type === 'web') {
      privacy.disabled = false;
      viewer.src = data;
      status.before(viewer);
      status.textContent = '';
    }
  });
  select('overview');
  return (visible) => {
    const entering = visible && graph.hidden;
    graph.hidden = !visible;
    if (!visible) {
      next = null;
      if (!busy && tool !== 'overview') select('overview');
    } else if (entering) {
      [...tabs].find((tab) => tab.value === tool).focus();
    }
    overview.watch(visible && tool === 'overview');
  };
})();
