// The tools own their visualizations. Host either a loopback page or a terminal.
const showVisualizer = (() => {
  const graph = document.getElementById('graph');
  const area = document.getElementById('terminal');
  const status = document.getElementById('graph-status');
  const picker = /** @type {HTMLSelectElement} */ (document.getElementById('session'));
  const button = (id) => /** @type {HTMLButtonElement} */ (document.getElementById(id));
  const tool = /** @type {HTMLSelectElement} */ (document.getElementById('tool'));
  const overview = createSessionList((key, title) => {
    if (busy) return;
    overview.show(false);
    scope.hidden = false;
    scope.textContent = title;
    stop.textContent = t('Back to overview');
    credit('zoetrope');
    start(true, key);
  });
  const viewer = document.createElement('iframe');
  viewer.id = 'viewer';
  viewer.title = t('Visualizer');
  viewer.sandbox.add('allow-scripts', 'allow-same-origin');
  viewer.referrerPolicy = 'no-referrer';
  const scope = document.getElementById('tool-scope');
  const launch = button('launch');
  const follow = button('follow');
  const replay = button('replay');
  const stop = button('stop');
  const attribution = document.getElementById('tool-credit');
  const star = button('tool-star');
  const sponsor = button('tool-sponsor');
  function credit(id) {
    const project = toolCredits[id];
    attribution.hidden = !project;
    if (!project) return;
    document.getElementById('tool-owner').textContent = t('by {owner}', { owner: project.repo.split('/')[0] });
    star.title = t('Open {repo} on GitHub to star it', { repo: project.repo });
    star.onclick = () => window.host.openTool(id, 'repo');
    sponsor.hidden = !project.sponsor;
    sponsor.onclick = () => window.host.openTool(id, 'sponsor');
  }
  let sessions = [];
  let pinned = '';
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
  picker.addEventListener('change', () => { pinned = picker.value; });
  let busy = false;
  let terminal = null;
  let fit = null;

  function fill(error = '') {
    credit(tool.value);
    const listing = tool.value === 'overview';
    overview.show(listing, error);
    stop.textContent = t('Stop viewing');
    if (listing) {
      launch.hidden = scope.hidden = picker.hidden = follow.hidden = replay.hidden = stop.hidden = true;
      status.textContent = '';
      return;
    }
    const office = tool.value === 'office';
    const web = tool.value !== 'zoetrope';
    launch.hidden = scope.hidden = !web;
    picker.hidden = follow.hidden = replay.hidden = web;
    scope.textContent = office ? t('All projects · Last 24 hours · Private mode') : t('Current worktree');
    stop.hidden = true;
    if (web) {
      status.textContent = error || (office
        ? t('Open the 3D office to see recent agent activity across projects on this host. Prompts and replies are hidden.')
        : t('Open Rungraph to explore Claude Code and Codex runs in this worktree.'));
      return;
    }
    picker.replaceChildren();
    for (const row of sessions) picker.add(new Option(label(row), keyOf(row)));
    if (pinned) picker.value = pinned;
    if (!sessions.length) picker.add(new Option(t('No saved conversations')));
    picker.disabled = follow.disabled = replay.disabled = !sessions.length;
    status.textContent = error || (sessions.length
      ? t('Choose Follow live to see the latest activity or Replay to start at the beginning.')
      : t('Start a Claude Code or Codex conversation in this worktree to see its graph here.'));
  }

  function resize() {
    if (graph.hidden || !terminal || !area.clientWidth || !area.clientHeight) return;
    fit.fit();
  }
  new ResizeObserver(resize).observe(area);

  function start(live, detail = '') {
    if (busy || (!detail && !sessions.length)) return;
    area.hidden = false;
    const colors = getComputedStyle(document.body);
    busy = true;
    terminal?.dispose();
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
    window.host.graph({ type: detail ? 'inspect' : 'start', key: detail || picker.value,
      follow: live, cols: terminal.cols, rows: terminal.rows });
  }

  button('visualizer').addEventListener('click', () => window.host.graph({ type: 'show' }));
  tool.addEventListener('change', () => {
    overview.watch(tool.value === 'overview' && !graph.hidden);
    if (busy) window.host.graph({ type: 'stop' });
    else fill();
  });
  launch.addEventListener('click', () => {
    if (!busy) window.host.graph({ type: 'web', tool: tool.value });
  });
  follow.addEventListener('click', () => start(true));
  replay.addEventListener('click', () => start(false));
  stop.addEventListener('click', () => window.host.graph({ type: 'stop' }));
  window.host.onGraph((type, data) => {
    if (type === 'overview') return overview.update(data);
    if (type === 'sessions') {
      sessions = data;
      if (!sessions.some((row) => keyOf(row) === pinned)) pinned = '';
      if (!busy) fill();
      else if (terminal) {
        // Update the Worktabs label without changing the live or replay target.
        const active = sessions.find((row) => keyOf(row) === picker.value);
        if (active) picker.selectedOptions[0].text = label(active);
      }
    } else if (type === 'opening') {
      busy = true;
      launch.hidden = picker.disabled = follow.hidden = replay.hidden = true;
      stop.hidden = false;
      status.textContent = t('Opening visualizer…');
    } else if (type === 'web') {
      viewer.src = data;
      area.before(viewer);
      status.textContent = '';
    } else if (type === 'started') {
      status.textContent = '';
      terminal.focus();
      resize();
      window.host.graph({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
    } else if (type === 'output') {
      terminal?.write(data);
    } else if (type === 'stopped') {
      busy = false;
      area.hidden = true;
      viewer.remove();
      viewer.removeAttribute('src');
      terminal?.dispose();
      terminal = null;
      fit = null;
      fill(data);
    }
  });
  fill();
  return (visible) => {
    if (!visible && !busy) pinned = '';
    graph.hidden = !visible;
    if (visible) {
      resize();
      if (busy) terminal?.focus();
      else tool.focus();
    }
    overview.watch(visible && tool.value === 'overview');
  };
})();
