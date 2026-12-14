// One card per parent conversation. Keep the same button while the row changes
// so a new session cannot steal focus or reset the position in a long list.
function createSessionList(inspect) {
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
  const cards = new Map();
  let rows = [];
  let selected = '';
  let clock;

  function tick() {
    if (panel.hidden) return;
    for (const { row, elapsed } of cards.values()) {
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
      button, row: null, state: field('activity'), elapsed: field('elapsed'), title: field('subject'),
      location: field('location'), agent: field('agent'), action: field('action'),
    };
    button.addEventListener('click', () => {
      selected = key;
      inspect(key, card.title.textContent);
    });
    list.append(button);
    cards.set(key, card);
    return card;
  }

  function draw() {
    if (panel.hidden) return;
    const scoped = rows.filter((row) => scope.value === 'all' || (scope.value === 'repo' ? row.sameRepo : row.current));
    const working = scoped.filter((row) => row.state === 'working').length;
    const waiting = scoped.filter((row) => row.state === 'waiting').length;
    summary.textContent = t('{working} working · {waiting} waiting for approval', { working, waiting });
    const visible = scoped.filter((row) => history.checked || ['working', 'waiting'].includes(row.state));
    empty.hidden = visible.length > 0;
    empty.textContent = scoped.length ? t('No active sessions. Include inactive sessions to see saved conversations.')
      : t('No conversations in the open worktrees in this scope.');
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
      card.state.textContent = labels[row.state] || labels.idle;
      card.title.textContent = row.title || t('New conversation');
      card.location.textContent = t('{repo} / {branch}', row);
      const agent = row.provider === 'codex' ? 'Codex' : 'Claude Code';
      const host = row.host ? t('WSL · {distro}', { distro: row.host }) : t('Local');
      card.agent.textContent = t('{agent} · {host}', { agent, host });
      card.action.textContent = !row.available ? t('Worktree offline') : !row.saved ? t('No saved session') : t('View in Zoetrope');
    }
    tick();
  }

  function filter() {
    error.textContent = '';
    draw();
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
      const restore = panel.hidden && visible && selected;
      panel.hidden = !visible;
      if (message || !visible) error.textContent = message;
      draw();
      if (restore) {
        const button = cards.get(selected)?.button;
        if (button && !button.disabled) button.focus({ preventScroll: true });
        else scope.focus();
        selected = '';
      }
    },
    watch(on) {
      clearInterval(clock);
      if (on) clock = setInterval(tick, 1000);
    },
  };
}
