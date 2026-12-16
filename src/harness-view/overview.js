// One card per parent conversation. Keep the same button while the row changes
// so a new session cannot steal focus or reset the position in a long list.
function createSessionList(reveal) {
  const byId = (id) => document.getElementById(id);
  const panel = byId('overview');
  const list = byId('overview-list');
  const summary = byId('overview-summary');
  const error = byId('overview-error');
  const empty = byId('overview-empty');
  const scopes = byId('overview-scope').querySelectorAll('button');
  let scope = scopes[0];
  const history = /** @type {HTMLInputElement} */ (byId('overview-inactive'));
  const labels = {
    idle: t('Idle'), working: t('Working'), waiting: t('Waiting for approval'), done: t('Done'), error: t('Error'),
  };
  const { agentIcon } = createIcons({ document });
  const cards = new Map();
  let rows = [];
  let clock;

  function tick() {
    if (panel.hidden) return;
    const now = Date.now();
    for (const { row, elapsed, state, detail } of cards.values()) {
      if (row.display) {
        const text = activityText(row.display, now);
        state.textContent = text.label;
        elapsed.textContent = text.elapsed;
        detail.textContent = text.detail;
        detail.hidden = !text.detail;
        continue;
      }
      const seconds = Math.floor((Date.now() - row.since) / 1000);
      elapsed.textContent = !Number.isFinite(seconds) || seconds < 0 ? ''
        : seconds < 60 ? t('{s}s', { s: seconds }) : t('{m}m', { m: Math.floor(seconds / 60) });
    }
  }

  function makeCard(key) {
    const button = document.createElement('button');
    button.type = 'button';
    const field = (name) => {
      const span = document.createElement('span');
      span.className = name;
      button.append(span);
      return span;
    };
    const card = {
      button, row: null, state: field('activity'), elapsed: field('elapsed'), detail: field('progress'), title: field('subject'),
      location: field('location'), agent: field('agent'), action: field('action'),
    };
    button.addEventListener('click', () => reveal(key));
    list.append(button);
    cards.set(key, card);
    return card;
  }

  // Do not slide a different open button under the pointer when a turn
  // ends. Refresh its label immediately, then apply the filter on exit.
  let hovering = false;
  list.addEventListener('pointerover', (event) => {
    hovering = !!(/** @type {HTMLElement} */ (event.target)).closest('button');
  });
  list.addEventListener('pointerleave', () => {
    hovering = false;
    draw();
  });
  list.addEventListener('focusout', () => requestAnimationFrame(() => draw()));

  function draw(force = false) {
    if (panel.hidden) return;
    const scoped = rows.filter((row) => scope.value === 'all' || (scope.value === 'repo' ? row.sameRepo : row.current));
    const working = scoped.filter((row) => row.state === 'working').length;
    const waiting = scoped.filter((row) => row.state === 'waiting').length;
    summary.textContent = t('{working} working · {waiting} waiting for input', { working, waiting });
    const hold = !force && (hovering || list.contains(document.activeElement));
    const visible = scoped.filter((row) => history.checked || ['working', 'waiting'].includes(row.state) ||
      (hold && cards.has(row.key)));
    empty.hidden = visible.length > 0;
    empty.textContent = scoped.length ? t('No active sessions. Include inactive sessions to see saved conversations.')
      : t('No conversations in the open tabs in this scope.');
    const keys = new Set(visible.map((row) => row.key));
    for (const [key, card] of cards) {
      if (!keys.has(key)) {
        card.button.remove();
        cards.delete(key);
      }
    }
    for (const row of visible) {
      const card = cards.get(row.key) || makeCard(row.key);
      card.row = row;
      card.button.dataset.state = row.state;
      card.button.disabled = !row.available || !row.saved;
      if (!row.display) {
        card.state.textContent = labels[row.state] || labels.idle;
        card.detail.hidden = true;
      }
      card.title.textContent = row.title || t('New conversation');
      card.title.title = card.title.textContent;
      card.location.textContent = card.location.title = !row.branch ? row.repo : t('{repo} / {branch}', row);
      const agent = row.provider === 'codex' ? 'Codex' : 'Claude Code';
      const host = row.host?.startsWith('ssh:') ? t('SSH · {host}', { host: row.host.slice(4) })
        : row.host ? t('WSL · {distro}', { distro: row.host }) : t('Local');
      const identity = t('{agent} · {host}', { agent, host });
      if (card.agent.textContent !== identity) card.agent.replaceChildren(agentIcon(row.provider), identity);
      card.action.textContent = !row.available ? t('Tab failed to start') : !row.saved ? t('No saved session') : t('Open conversation');
    }
    tick();
  }

  function filter() {
    error.textContent = '';
    draw(true);
  }
  for (const choice of scopes) {
    choice.addEventListener('click', () => {
      scope.setAttribute('aria-pressed', 'false');
      scope = choice;
      scope.setAttribute('aria-pressed', 'true');
      filter();
    });
  }
  history.addEventListener('change', filter);
  return {
    update(data) { rows = data; draw(); },
    show(visible, message = '') {
      panel.hidden = !visible;
      if (message || !visible) error.textContent = message;
      hovering = false;
      draw(true);
    },
    watch(on) {
      clearInterval(clock);
      if (on) clock = setInterval(tick, 1000);
    },
  };
}
