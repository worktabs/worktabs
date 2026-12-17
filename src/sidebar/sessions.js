// Sessions uses the same tab snapshots and reveal action as Explorer. Its
// filter and disclosure choices are independent of the repository tree.
function createSidebarSessions({ state, filterEl, githubBar, render, el, agentIcon, activityLine, loadStored, store, conversationName, text }) {
  const { LABELS, WSL_PATH, AGENT_LABELS } = text;
  const panel = document.getElementById('sessions');
  const list = document.getElementById('session-list');
  const counts = document.getElementById('session-counts');
  const explorer = document.getElementById('explorer-view');
  const sessions = document.getElementById('sessions-view');
  const repos = document.getElementById('repos');
  const attentionTitle = el('h2', 'session-title', t('Needs attention'));
  const recentTitle = el('h2', 'session-title', t('Recent sessions'));
  let expanded = loadStored('olderSessions', false);
  const filters = new Map();
  let query = '';
  let status = '';
  let lastTabs;

  function count(label, number) {
    const mark = el('span', 'session-count');
    mark.classList.toggle('empty', !number);
    mark.title = [LABELS[label], number].join(' ');
    mark.setAttribute('aria-label', mark.title);
    mark.append(el('span', 'dot ' + label), String(number));
    return mark;
  }

  for (const label of sidebarModel.sessionStates) {
    const button = el('button');
    button.type = 'button';
    button.addEventListener('click', () => {
      status = status === label ? '' : label;
      update(true);
    });
    filters.set(label, button);
    counts.append(button);
  }

  function hostOf(folder) {
    const ssh = /^ssh:\/\/([^/]+)\//i.exec(folder)?.[1];
    if (ssh) return { label: 'SSH', detail: t('SSH · {host}', { host: ssh }) };
    const distro = WSL_PATH.exec(folder)?.[1];
    return distro ? { label: 'WSL', detail: t('WSL · {distro}', { distro }) } : null;
  }

  function showCard(button, card, shortcut) {
    const { tab, repo, conversation, title, children, state, since, branch } = card;
    const now = Date.now();
    const agent = conversation.agent || 'claude';
    const host = hostOf(tab.folder);
    const provider = AGENT_LABELS[agent];
    button.classList.toggle('active', !!(tab.active && conversation.shown));
    button.setAttribute('aria-current', String(button.classList.contains('active')));
    const line = el('span', 'session-line');
    if (shortcut) line.append(el('span', 'dot waiting'));
    line.append(agentIcon(agent), el('span', 'session-name', title));
    if (children.length) line.append(el('span', 'session-children', '+' + children.length));
    const meta = el('span', 'session-line session-meta');
    if (host) meta.append(el('span', 'session-wsl', host.detail));
    meta.append(el('span', 'session-path', repo));
    if (branch !== repo || tab.repo) meta.append(el('span', 'session-name', branch));
    const display = conversation.display || { state, since };
    const text = activityText(display, now);
    if (shortcut) button.replaceChildren(line, meta);
    else button.replaceChildren(line, meta, activityLine(display, now, true));
    button.title = [title, provider, repo, branch, host?.detail, tab.folder, text.label, sinceText(state, since, now), text.detail,
      ...(children.length ? [t('Subagents'), ...children] : [])].filter(Boolean).join('\n');
    button.setAttribute('aria-label', button.title);
  }

  function update(force = false) {
    if (panel.hidden || (!force && state.tabs === lastTabs)) return;
    lastTabs = state.tabs;
    const cards = sidebarModel.sessionCards(state.tabs, conversationName);
    const term = query.trim().toLowerCase();
    const filtering = term || status;
    const totals = new Map();
    const previous = new Map([...list.querySelectorAll('button')].map((node) => [node.getAttribute('data-key'), node]));
    const next = [];

    function row(key, kind, click) {
      let button = previous.get(key);
      if (!button) {
        button = el('button', kind);
        button.type = 'button';
        button.setAttribute('data-key', key);
        button.addEventListener('click', click);
      }
      button.disabled = false;
      next.push(button);
      return button;
    }

    const matches = cards.filter((card) => {
      if (term && !card.search.some((item) => item?.toLowerCase().includes(term))) return false;
      totals.set(card.state, (totals.get(card.state) || 0) + 1);
      return !status || status === card.state;
    });
    function addCard(card, shortcut = false) {
      const { tab: { id: tabId }, conversation: { id } } = card;
      const key = shortcut ? 'attention:' + card.key : card.key;
      const button = row(key, shortcut ? 'session-shortcut' : 'session-card', () => window.host.revealSession(tabId, id));
      showCard(button, card, shortcut);
    }

    const attention = matches.filter((card) => card.state === 'waiting');
    if (attention.length) {
      next.push(attentionTitle);
      for (const card of attention) addCard(card, true);
    }
    if (matches.length) next.push(recentTitle);
    // Search and filters expose all matches without changing the fold.
    const limit = filtering ? matches.length : 20;
    for (const card of matches.slice(0, limit)) addCard(card);
    if (matches.length > limit) {
      const older = row('older', 'session-older', () => {
        expanded = !expanded;
        store('olderSessions', expanded);
        update(true);
      });
      older.setAttribute('aria-expanded', String(expanded));
      older.textContent = (expanded ? '▾ ' : '▸ ') + t('Older sessions ({count})', { count: matches.length - limit });
      if (expanded) for (const card of matches.slice(limit)) addCard(card);
    }
    for (const [label, button] of filters) {
      const mark = count(label, totals.get(label) || 0);
      button.title = mark.title;
      button.setAttribute('aria-label', mark.title);
      button.setAttribute('aria-pressed', String(label === status));
      button.replaceChildren(mark);
    }
    if (!next.length) next.push(el('p', 'session-empty', t('No conversations in the open tabs in this scope.')));
    const focused = /** @type {HTMLElement} */ (document.activeElement);
    const scroll = list.scrollTop;
    const index = [...list.children].indexOf(focused);
    if (next.length === list.children.length && next.every((node, i) => node === list.children[i])) return;
    list.replaceChildren(...next);
    if (index >= 0) {
      const target = next.includes(focused) ? focused : next[Math.min(index, next.length - 1)];
      (target.tagName === 'BUTTON' ? target : filterEl).focus({ preventScroll: true });
    }
    list.scrollTop = scroll;
  }

  function select(show) {
    githubBar.close();
    panel.hidden = !show;
    repos.hidden = show;
    sessions.setAttribute('aria-pressed', String(show));
    explorer.setAttribute('aria-pressed', String(!show));
    filterEl.value = show ? query : state.filter;
    if (show) {
      update(true);
    }
    else render();
  }

  for (const button of [explorer, sessions]) {
    button.addEventListener('click', () => {
      const show = button === sessions;
      if (panel.hidden === show) {
        store('showSessions', show);
        select(show);
      }
    });
  }
  if (loadStored('showSessions', false)) select(true);

  function search(value) {
    query = value;
    update(true);
  }
  return { update, search, visible: () => !panel.hidden };
}

if (typeof module === 'object') module.exports = { createSidebarSessions };
