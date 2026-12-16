// Sessions uses the same tab snapshots and reveal action as Explorer. Its
// filter and disclosure choices are independent of the repository tree.
function createSidebarSessions({ state, filterEl, githubBar, render, el, agentIcon, loadStored, store, conversationName, text }) {
  const { LABELS, WAITING_SHORT, WSL_PATH, AGENT_LABELS } = text;
  const panel = document.getElementById('sessions');
  const list = document.getElementById('session-list');
  const counts = document.getElementById('session-counts');
  const explorer = document.getElementById('explorer-view');
  const sessions = document.getElementById('sessions-view');
  const repos = document.getElementById('repos');
  const choices = new Map(loadStored('sessionGroups', []).filter(Array.isArray));
  const temporary = new Map();
  const filters = new Map();
  let query = '';
  let status = '';
  let hovering = false;
  let deferred = false;
  let lastTabs;

  function count(label, number) {
    const mark = el('span', 'session-count');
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
      temporary.clear();
      update(true);
    });
    filters.set(label, button);
    counts.append(button);
  }

  function heading(button, title, cards, open, detail) {
    button.setAttribute('aria-expanded', String(open));
    const line = el('span', 'session-line');
    line.append(el('span', 'session-arrow', open ? '▾' : '▸'), el('span', 'session-name', title));
    const marks = el('span', 'session-marks');
    const labels = [];
    for (const state of sidebarModel.sessionStates) {
      const total = cards.filter((card) => card.state === state).length;
      if (total) {
        const mark = count(state, total);
        marks.append(mark);
        labels.push(mark.title);
      }
    }
    button.replaceChildren(line, marks);
    if (detail) button.append(el('span', 'session-path', detail));
    return labels;
  }

  function hostOf(folder) {
    const ssh = /^ssh:\/\/([^/]+)\//i.exec(folder)?.[1];
    if (ssh) return { label: 'SSH', detail: t('SSH · {host}', { host: ssh }) };
    const distro = WSL_PATH.exec(folder)?.[1];
    return distro ? { label: 'WSL', detail: t('WSL · {distro}', { distro }) } : null;
  }

  function showCard(button, card) {
    const { tab, conversation, title, children, state, since, branch } = card;
    const now = Date.now();
    const agent = conversation.agent || 'claude';
    const host = hostOf(tab.folder);
    const provider = AGENT_LABELS[agent];
    button.classList.toggle('active', !!(tab.active && conversation.shown));
    button.setAttribute('aria-current', String(button.classList.contains('active')));
    const line = el('span', 'session-line');
    line.append(agentIcon(agent), el('span', 'session-name', title));
    if (children.length) line.append(el('span', 'session-children', '+' + children.length));
    const meta = el('span', 'session-line session-meta');
    if (host) meta.append(el('span', 'session-wsl', host.label));
    meta.append(el('span', 'session-name', branch));
    const elapsed = el('span', 'elapsed', elapsedText(state, since, now));
    elapsed.dataset.state = state;
    elapsed.dataset.since = String(since);
    const activity = el('span', 'session-line session-activity');
    activity.append(el('span', 'dot ' + state), el('span', 'session-name', state === 'waiting' ? WAITING_SHORT : LABELS[state]), elapsed);
    button.replaceChildren(line, meta, activity);
    button.title = [title, provider, branch, host?.detail, tab.folder, LABELS[state], sinceText(state, since, now),
      ...(children.length ? [t('Subagents'), ...children] : [])].filter(Boolean).join('\n');
    button.setAttribute('aria-label', button.title);
  }

  function update(force = false) {
    if (panel.hidden || (!force && state.tabs === lastTabs)) return;
    lastTabs = state.tabs;
    const groups = sidebarModel.sessionGroups(state.tabs, conversationName);
    const term = query.trim().toLowerCase();
    const filtering = term || status;
    const expanded = filtering ? temporary : choices;
    const totals = new Map();
    const previous = new Map([...list.querySelectorAll('button')].map((node) => [node.getAttribute('data-key'), node]));
    const next = [];
    const keep = hovering && !force && previous.size;
    const live = new Set();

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

    function disclosure(key, kind, title, cards, fallback, path = '', detail = '') {
      const open = expanded.get(key) ?? fallback;
      const button = row(key, kind, () => {
        const map = query.trim() || status ? temporary : choices;
        map.set(key, button.getAttribute('aria-expanded') !== 'true');
        if (map === choices) store('sessionGroups', [...choices]);
        update(true);
      });
      const labels = heading(button, title, cards, open, detail);
      button.title = [path || title, ...labels].join('\n');
      return open;
    }

    for (const group of groups) {
      const cards = group.cards.filter((card) => {
        live.add(card.key);
        if (term && !card.search.some((item) => item?.toLowerCase().includes(term))) return false;
        totals.set(card.state, (totals.get(card.state) || 0) + 1);
        return !status || status === card.state;
      });
      // Keep a hovered card current even when a new state would hide it.
      if (keep) {
        for (const card of group.cards) {
          const button = previous.get(card.key);
          if (button) showCard(button, card);
        }
      }
      if (!cards.length) continue;
      const idle = cards.filter((card) => card.state === 'idle');
      const mixed = idle.length && idle.length < cards.length;
      const host = hostOf(group.path);
      const owner = sidebarModel.basename(sidebarModel.dirname(group.path));
      const detail = [host?.detail || t('Local'), owner].filter(Boolean).join(' · ');
      if (!disclosure('repo' + group.key, 'session-group', group.name, cards,
        !!filtering || idle.length !== cards.length, group.path, group.duplicate ? detail : host?.label === 'SSH' ? host.detail : '')) continue;
      let showIdle = true;
      for (const card of cards) {
        if (mixed && card === idle[0]) {
          showIdle = disclosure('idle' + group.key, 'session-idle', LABELS.idle, idle, !!filtering);
        }
        if (!showIdle) break;
        const { tab: { id: tabId }, conversation: { id } } = card;
        const button = row(card.key, 'session-card', () => window.host.revealSession(tabId, id));
        if (!keep || !previous.has(card.key)) showCard(button, card);
      }
    }
    for (const [label, button] of filters) {
      const mark = count(label, totals.get(label) || 0);
      button.title = mark.title;
      button.setAttribute('aria-label', mark.title);
      button.setAttribute('aria-pressed', String(label === status));
      button.replaceChildren(mark);
    }
    deferred = !!keep;
    if (keep) {
      for (const [key, button] of previous) {
        if (button.classList.contains('session-card')) button.disabled = !live.has(key);
      }
      return;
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
    hovering = false;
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
  list.addEventListener('pointerover', (event) => {
    hovering = !!(/** @type {HTMLElement} */ (event.target)).closest('button');
    if (!hovering && deferred) update(true);
  });
  list.addEventListener('pointerleave', () => {
    hovering = false;
    if (deferred) update(true);
  });
  if (loadStored('showSessions', false)) select(true);

  function search(value) {
    query = value;
    temporary.clear();
    update(true);
  }
  return { update, search, visible: () => !panel.hidden };
}

if (typeof module === 'object') module.exports = { createSidebarSessions };
