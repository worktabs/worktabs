// The header stays mounted across workbench, agent and browser switches.
/** @param {() => void} closeReport */
function attachHeader(closeReport) {
  const $ = (id) => document.getElementById(id);
  const applyTheme = createPageTheme({ document, window });
  // The same page spans the window even when the report is closed.
  document.body.dataset.platform = window.host.platform;
  window.host.onWidth((width) => document.body.style.setProperty('--side', width + 'px'));
  $('settings').addEventListener('click', () => window.host.openSettings());
  const states = /** @type {const} */ (['waiting', 'working']);
  for (const state of states) $(state).addEventListener('click', () => window.host.revealNext(state));
  window.host.onCounts((counts) => {
    for (const state of states) {
      const button = $(state);
      const count = counts[state];
      button.hidden = !count;
      if (!count) continue;
      const label = state === 'waiting' ? t('Waiting for approval {count}', { count }) : t('Working {count}', { count });
      button.setAttribute('aria-label', label);
      button.title = label + '\n' + (state === 'waiting'
        ? t('Click to go through the conversations waiting for approval')
        : t('Click to go through the working conversations'));
      button.querySelector('b').textContent = String(count);
    }
  });
  $('code').addEventListener('click', () => window.host.close());

  const icons = createIcons({ document });
  $('github').prepend(icons.logo('github'));
  $('github').addEventListener('click', () => window.githubBrowser.command('show'));
  const browserButtons = $('github-bar').querySelectorAll('button');
  for (const button of browserButtons) {
    if (button.value === 'reload') button.append(icons.icon('refresh'));
    if (button.value === 'home') button.append(icons.icon('repo'));
    button.addEventListener('click', () => window.githubBrowser.command(button.value));
  }
  window.githubBrowser.onState(({ address, back, forward, loading, blocked, failed }) => {
    const field = /** @type {HTMLInputElement} */ ($('github-address'));
    field.value = field.title = address;
    for (const button of browserButtons) {
      if (button.value === 'back') button.disabled = !back;
      if (button.value === 'forward') button.disabled = !forward;
    }
    const status = $('github-status');
    status.textContent = status.title = blocked ? t('Link or download blocked') : failed ? t('Could not open page') : loading ? t('Loading…') : '';
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) window.host.close();
  });
  window.host.onHeader(({ empty, visible, mode, canBrowse, graphEnabled, canGraph, distro }) => {
    const browsing = mode === 'github';
    const graph = mode === 'viewer';
    $('empty').hidden = !empty;
    if (empty) {
      $('empty-title').textContent = empty.title;
      $('empty-detail').textContent = empty.detail;
      const bar = /** @type {HTMLProgressElement} */ ($('empty-progress'));
      bar.hidden = !Number.isFinite(empty.progress);
      if (!bar.hidden) bar.value = empty.progress;
    }
    $('code').hidden = !visible && !canBrowse;
    $('agents').hidden = !visible;
    $('github').hidden = !canBrowse;
    $('github').setAttribute('aria-pressed', String(browsing));
    $('github-bar').hidden = !browsing;
    const showing = mode === 'harness';
    $('code').setAttribute('aria-pressed', String(mode === 'code'));
    $('agents').setAttribute('aria-pressed', String(showing || graph));
    const host = distro || (window.host.platform === 'win32' ? 'Windows' : t('This host'));
    $('office-scope').textContent = t('{host} · 24 hours', { host });
    $('office-scope').closest('button').title = t('All projects on {host} in the last 24 hours', { host });
    if (!showing) closeReport();
    showAgents({ visible: graph, report: showing, enabled: graphEnabled, available: canGraph });
  });
  window.host.onTheme((theme) => applyTheme(theme));
}
