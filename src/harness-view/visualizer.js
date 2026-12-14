// The tools own their visualizations. Host either a loopback page or a terminal.
const showVisualizer = (() => {
  const byId = (id) => document.getElementById(id);
  const button = (id) => /** @type {HTMLButtonElement} */ (byId(id));
  const graph = byId('graph');
  const area = byId('terminal');
  const status = byId('graph-status');
  const tabs = byId('tools').querySelectorAll('button');
  const overview = createSessionList((key, title) => select('zoetrope', { target: key, title }));
  const viewer = document.createElement('iframe');
  viewer.id = 'viewer';
  viewer.title = t('Visualizer');
  viewer.sandbox.add('allow-scripts', 'allow-same-origin');
  viewer.referrerPolicy = 'no-referrer';
  const scope = byId('tool-scope');
  const picker = byId('session-list');
  const change = button('change-session');
  const privacy = /** @type {HTMLInputElement} */ (byId('office-private'));
  const replay = button('replay');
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

  let sessions = [];
  let tool = 'overview';
  let key = '';
  let detail = '';
  let live = true;
  let busy = false;
  /** @type {(() => void) | null} */
  let next = null;
  let terminal = null;
  let fit = null;
  const labels = {
    idle: t('Idle'), working: t('Working'), waiting: t('Waiting for approval'), done: t('Done'), error: t('Error'),
  };
  const keyOf = (row) => row.provider + ':' + row.id;
  function label(row) {
    const agent = row.provider === 'codex' ? 'Codex' : 'Claude Code';
    return t('{state} · {agent} · {title}', {
      state: labels[row.state] || labels.idle, agent, title: row.title || row.id.slice(0, 8),
    });
  }

  // Keep the live target stable as the sidebar reorders sessions.
  function updateConversation() {
    const row = sessions.find((item) => keyOf(item) === key);
    if (detail || row) scope.textContent = scope.title = detail || label(row);
    change.disabled = !sessions.length;
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !picker.matches(':popover-open')) return;
    event.preventDefault();
    picker.hidePopover();
    change.focus();
  });
  picker.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    picker.replaceChildren(...sessions.map((row) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.textContent = label(row);
      const target = keyOf(row);
      option.setAttribute('aria-pressed', String(target === key));
      option.onclick = () => {
        picker.hidePopover();
        if (target !== key) select('zoetrope', { target });
      };
      return option;
    }));
  });

  function resize() {
    if (graph.hidden || !terminal || !area.clientWidth || !area.clientHeight) return;
    fit.fit();
  }
  new ResizeObserver(resize).observe(area);

  function startTerminal() {
    area.hidden = false;
    const colors = getComputedStyle(document.body);
    terminal = new Terminal({
      fontSize: 14, fontFamily: 'Consolas, Menlo, monospace', scrollback: 0, minimumContrastRatio: 4.5,
      theme: { background: colors.backgroundColor, foreground: colors.color },
    });
    fit = new FitAddon.FitAddon();
    terminal.loadAddon(fit);
    terminal.open(area);
    resize();
    terminal.onData((data) => window.host.graph({ type: 'input', data }));
    terminal.onResize(({ cols, rows }) => window.host.graph({ type: 'resize', cols, rows }));
    window.host.graph({ type: detail ? 'inspect' : 'start', key, follow: live, cols: terminal.cols, rows: terminal.rows });
  }

  function clearViewer() {
    picker.hidePopover();
    download.hidden = area.hidden = true;
    viewer.remove();
    viewer.removeAttribute('src');
    terminal?.dispose();
    terminal = fit = null;
    status.textContent = '';
  }

  // Wait for the previous stop before launching. Only the last selection
  // matters when several clicks arrive before the main process replies.
  function select(id, { target = '', follow = true, title = '', error = '' } = {}) {
    if (busy) {
      if (!next) {
        clearViewer();
        window.host.graph({ type: 'stop' });
      }
      next = () => select(id, { target, follow, title });
      return;
    }
    tool = id;
    key = target;
    detail = title;
    live = follow;
    const listing = id === 'overview';
    const zoetrope = id === 'zoetrope';
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.value === id));
    credit(id);
    overview.watch(listing && !graph.hidden);
    overview.show(listing, error);
    byId('office-mode').hidden = id !== 'office';
    privacy.disabled = true;
    byId('conversation').hidden = !zoetrope;
    replay.disabled = true;
    change.hidden = Boolean(detail);
    stop.textContent = detail ? t('Back to overview') : t('Stop viewing');
    status.textContent = '';
    if (listing) {
      if (!graph.hidden && document.activeElement === document.body) tabs[0].focus();
      return;
    }
    if (zoetrope && !key) {
      if (!sessions.length) {
        byId('conversation').hidden = true;
        status.textContent = t('Start a Claude Code or Codex conversation in this worktree to see its graph here.');
        return;
      }
      key = keyOf(sessions[0]);
    }
    busy = true;
    status.textContent = t('Opening visualizer…');
    if (zoetrope) {
      updateConversation();
      replay.textContent = live ? t('Replay from start') : t('Return to live');
      startTerminal();
    } else {
      window.host.graph({ type: 'web', tool, privacy: id === 'office' && privacy.checked });
    }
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
      stop.textContent = detail ? t('Back to overview') : t('Stop viewing');
      download.hidden = true;
      privacy.disabled = true;
      status.textContent = t('Downloading visualizer…');
      window.host.graph({ type: 'download', id, privacy: privacy.checked });
    };
    status.textContent = '';
    privacy.disabled = false;
    area.hidden = true;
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
  replay.onclick = () => select(tool, { target: key, follow: !live, title: detail });
  stop.onclick = () => select('overview');
  window.host.onGraph((type, data) => {
    if (type === 'overview') return overview.update(data);
    if (type === 'sessions') {
      sessions = data;
      if (tool === 'zoetrope') {
        if (!busy && sessions.length && !graph.hidden) select(tool);
        else updateConversation();
      }
    } else if (type === 'stopped') {
      const resume = next;
      next = null;
      busy = false;
      clearViewer();
      if (resume && !graph.hidden) resume();
      else select('overview', { error: data });
    } else if (next || !busy) {
      return;
    } else if (type === 'download') {
      showDownload(data);
    } else if (type === 'web') {
      privacy.disabled = false;
      viewer.src = data;
      area.before(viewer);
      status.textContent = '';
    } else if (type === 'started') {
      area.hidden = false;
      replay.disabled = false;
      status.textContent = '';
      terminal.focus();
      resize();
      window.host.graph({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
    } else if (type === 'output') {
      terminal?.write(data);
    }
  });
  select('overview');
  return (visible) => {
    const entering = visible && graph.hidden;
    graph.hidden = !visible;
    if (!visible) {
      picker.hidePopover();
      next = null;
      if (!busy && tool !== 'overview') select('overview');
    } else if (entering) {
      resize();
      if (terminal && !area.hidden) terminal.focus();
      else [...tabs].find((tab) => tab.value === tool).focus();
    }
    overview.watch(visible && tool === 'overview');
  };
})();
