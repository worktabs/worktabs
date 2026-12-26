// Scope belongs to the Team reader set, independent of the active tab.
function showTeamScope({ sources, unavailable }) {
  const host = document.getElementById('office-scope');
  const label = sources.join(', ');
  const status = document.getElementById('team-unavailable');
  status.hidden = !unavailable.length;
  status.textContent = status.hidden ? '' : t('Unavailable: {hosts}', { hosts: unavailable.join(', ') });
  const list = document.getElementById('team-hosts');
  list.dataset.scopeId = JSON.stringify(sources);
  list.textContent = label;
  const single = window.host.platform === 'win32' ? 'Windows' : t('This host');
  host.textContent = sources.length === 1 ? t('{host} · 24 hours', { host: single })
    : t('{count} environments · 24 hours', { count: sources.length });
  const team = /** @type {HTMLButtonElement} */ (document.getElementById('office'));
  team.dataset.title = [t('All projects on {host} in the last 24 hours', { host: label }),
    status.textContent].filter(Boolean).join('\n');
  if (!team.disabled) team.title = team.dataset.title;
}

// The header stays mounted across workbench, agent and browser switches.
/** @param {() => void} closeReport */
function attachHeader(closeReport) {
  const $ = (id) => document.getElementById(id);
  showTeamScope({ sources: [window.host.platform === 'win32' ? 'Windows' : t('This host')], unavailable: [] });
  const applyTheme = createPageTheme({ document, window });
  // The same page spans the window even when the report is closed.
  document.body.dataset.platform = window.host.platform;
  window.host.onWidth((width) => document.body.style.setProperty('--side', width + 'px'));
  showKeyPresses(document);
  // Stays pressed until Settings shows; the main process opens only one.
  const settings = /** @type {HTMLButtonElement} */ ($('settings'));
  settings.addEventListener('click', () => runPending(settings, null, () => window.host.openSettings()));
  const states = /** @type {const} */ (['waiting', 'working']);
  for (const state of states) $(state).addEventListener('click', () => window.host.revealNext(state));
  window.host.onCounts((counts) => {
    for (const state of states) {
      const button = $(state);
      const count = counts[state];
      button.hidden = !count;
      if (!count) continue;
      const label = state === 'waiting' ? t('Waiting for input {count}', { count }) : t('Working {count}', { count });
      button.setAttribute('aria-label', label);
      button.title = label + '\n' + (state === 'waiting'
        ? t('Click to go through the conversations waiting for input')
        : t('Click to go through the working conversations'));
      button.querySelector('b').textContent = String(count);
    }
  });
  for (const id of /** @type {const} */ (['chat', 'review', 'code'])) {
    const button = /** @type {HTMLButtonElement} */ ($(id));
    button.addEventListener('click', () => runPending(button, null, () => window.host.showView(id)));
  }
  // The Security view lives in this page; only the main frame's bridge has its calls.
  const security = typeof createSecurityView === 'function' && window.host.securityGet ? createSecurityView({ host: window.host }) : null;
  if (security) $('security').addEventListener('click', () => window.host.securityOpen?.());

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
  const showStartup = attachStartup();
  window.host.onHeader((header) => {
    showStartup(header);
    const account = $('active-account');
    account.hidden = !header.accountLabel;
    account.title = account.textContent = header.accountLabel || '';
    const { empty, visible, mode, canBrowse, canGraph, chat, canChat, view, unreviewed } = header;
    const browsing = mode === 'github';
    const graph = mode === 'viewer';
    const showing = mode === 'harness';
    const home = graph || showing;
    const homeButton = $('home');
    const label = home ? t('Back') : t('Home');
    homeButton.hidden = !home && !visible;
    homeButton.dataset.back = String(home);
    homeButton.setAttribute('aria-label', label);
    homeButton.title = home ? label : t('Agent activity and Harness reports');
    $('home-label').textContent = label;
    $('tools').hidden = !home;
    $('empty').hidden = !empty;
    if (empty) {
      $('empty-title').textContent = empty.title;
      $('empty-detail').textContent = empty.detail;
      const bar = /** @type {HTMLProgressElement} */ ($('empty-progress'));
      bar.hidden = !Number.isFinite(empty.progress);
      if (!bar.hidden) bar.value = empty.progress;
    }
    $('chat').hidden = home || !chat;
    /** @type {HTMLButtonElement} */ ($('chat')).disabled = !canChat;
    $('chat').title = canChat ? t('Chat') : t('Chat is available once VS Code has started and the folder is trusted');
    $('chat').setAttribute('aria-pressed', String(mode === 'code' && view === 'chat'));
    const review = /** @type {HTMLButtonElement} */ ($('review'));
    review.hidden = home || !chat;
    review.disabled = !canChat;
    const reviewLabel = !unreviewed ? t('Review')
      : unreviewed === 1 ? t('Review, 1 changed file') : t('Review, {count} changed files', { count: unreviewed });
    review.setAttribute('aria-label', reviewLabel);
    review.title = canChat ? reviewLabel : t('Review is available once VS Code has started and the folder is trusted');
    review.setAttribute('aria-pressed', String(mode === 'code' && view === 'review'));
    const number = review.querySelector('b');
    number.hidden = !unreviewed;
    number.textContent = String(unreviewed || '');
    $('code').hidden = home || (!visible && !canBrowse && !chat && !(security && header.canSecurity));
    $('github').hidden = home || !canBrowse;
    $('github').setAttribute('aria-pressed', String(browsing));
    $('github-bar').hidden = !browsing;
    $('code').setAttribute('aria-pressed', String(mode === 'code' && view === 'code'));
    // The approvals waiting (src/network/prompts.js): one count per card, the answers needed.
    const pending = security && header.canSecurity ? header.securityPending || 0 : 0;
    // Home keeps the button only while an answer is needed, so that one is not missed there.
    $('security').hidden = !security || !header.canSecurity || (home && !pending);
    $('security').setAttribute('aria-pressed', String(mode === 'security'));
    const count = $('security-pending');
    count.hidden = !pending;
    count.textContent = String(pending);
    $('security').setAttribute('aria-label', pending ? t('Security, {count} waiting for approval', { count: pending }) : t('Security'));
    security?.show(mode === 'security');
    if (!showing) closeReport();
    showAgents({ visible: graph, report: showing, available: canGraph });
  });
  window.host.onTheme((theme) => applyTheme(theme));
}
