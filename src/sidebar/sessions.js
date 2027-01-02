// Sessions uses the same tab snapshots and reveal action as Projects. Its
// filter and disclosure choices are independent of the repository tree.
function createSidebarSessions({ state, filterEl, githubBar, render, el, icon, logo, repoLogo, agentIcon, activityLine, updateArchive, visibilityMark, backgroundChip, quietChip, cardPulls, pullLines, loadStored, store, conversationName, text }) {
  const { LABELS, WSL_PATH, AGENT_NAMES, VISIBILITIES } = text;
  const panel = document.getElementById('sessions');
  const list = document.getElementById('session-list');
  const counts = document.getElementById('session-counts');
  const explorer = document.getElementById('explorer-view');
  const sessions = document.getElementById('sessions-view');
  const repos = document.getElementById('repos');
  // Refresh and add act on the repository list, which only Projects shows.
  const repoActions = document.getElementById('repo-actions');
  const newChat = /** @type {HTMLButtonElement} */ (document.getElementById('new-chat'));
  const updatePicker = attachProjectPicker({ newChat, state, el, icon, logo, repoLogo });
  const attentionTitle = el('h2', 'session-title', t('Needs attention'));
  const dates = createSessionDates(pageLanguage, loadStored('sessionFolds', []));
  let today;
  const filters = new Map();
  let query = '';
  // The states shown; none selected shows every state.
  const selected = new Set();
  let lastTabs;
  let lastVisibility;
  // Cards name worktrees, so new lists redraw them.
  let lastLists = [];
  const listedWorktrees = () => [...[...state.worktrees.values()].map((entry) => entry.items), ...state.savedWorktrees.values()];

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
      if (!selected.delete(label)) selected.add(label);
      update(true);
    });
    filters.set(label, button);
    counts.append(button);
  }
  // Stays in place, disabled while nothing is selected, so the counts do not move when it is used.
  const clear = el('button', 'session-clear');
  clear.type = 'button';
  clear.title = t('Clear the state filters');
  clear.setAttribute('aria-label', clear.title);
  clear.append(icon('clear'));
  clear.addEventListener('click', () => {
    selected.clear();
    update(true);
    // The button is disabled now; keep the focus in the row.
    filters.values().next().value?.focus({ preventScroll: true });
  });
  counts.append(clear);

  function hostOf(folder) {
    const ssh = /^ssh:\/\/([^/]+)\//i.exec(folder)?.[1];
    if (ssh) return { label: 'SSH', detail: t('SSH · {host}', { host: ssh }) };
    const distro = WSL_PATH.exec(folder)?.[1];
    return distro ? { label: 'WSL', detail: t('WSL · {distro}', { distro }) } : null;
  }

  function showCard(button, card, shortcut) {
    const { tab, repo, conversation, title, children, since, branch } = card;
    const now = Date.now();
    const { agent } = conversation;
    const host = hostOf(tab.folder);
    const provider = AGENT_NAMES[agent].label;
    button.classList.toggle('active', !!(tab.active && conversation.shown));
    button.setAttribute('aria-current', String(button.classList.contains('active')));
    const line = el('span', 'session-line');
    if (shortcut) line.append(el('span', 'dot waiting'));
    line.append(agentIcon(agent), el('span', 'session-name', title));
    if (children.length) line.append(el('span', 'session-children', '+' + children.length));
    if (conversation.display?.settled && conversation.display.quietChildren) line.append(quietChip(conversation.display.quietChildren));
    if (conversation.display?.background) line.append(backgroundChip(conversation.display.background));
    const date = dates.stamp(card.lastPromptAt, today);
    if (!shortcut) line.append(el('span', 'prompt-date', date));
    const meta = el('span', 'session-line session-meta');
    if (host) meta.append(el('span', 'session-wsl', host.detail));
    const visibility = tab.repo && VISIBILITIES[state.visibility[sidebarModel.keyOf(card.path)]];
    const path = el('span', 'session-path');
    path.append(el('span', 'session-name', repo));
    if (visibility?.icon) path.append(visibilityMark(visibility));
    meta.append(path);
    if (branch !== repo || tab.repo) meta.append(el('span', 'session-name', branch));
    const pulls = cardPulls(tab, conversation);
    if (pulls) meta.append(pulls);
    const display = conversation.display || { state: card.state, since };
    const text = activityText(display, now);
    if (shortcut) button.replaceChildren(line, meta);
    else button.replaceChildren(line, meta, activityLine(display, now));
    button.title = [title, date, provider, repo, visibility && `GitHub: ${visibility.label}`, branch, host?.detail, tab.folder,
      text.label, sinceText(card.state, since, now), text.detail,
      ...(conversation.pulls?.length ? pullLines(conversation.pulls) : []),
      ...(children.length ? [t('Subagents'), ...children] : [])].filter(Boolean).join('\n');
    button.setAttribute('aria-label', button.title);
  }

  function update(force = false) {
    updatePicker();
    if (panel.hidden) return;
    const day = dates.day(new Date());
    const lists = listedWorktrees();
    const sameLists = lists.length === lastLists.length && lists.every((items, i) => items === lastLists[i]);
    if (!force && state.tabs === lastTabs && state.visibility === lastVisibility && sameLists && today === day) return;
    today = day;
    lastTabs = state.tabs;
    lastVisibility = state.visibility;
    lastLists = lists;
    const cards = sidebarModel.sessionCards(state.tabs, conversationName, sidebarModel.placement(state));
    const term = query.trim().toLowerCase();
    const filtering = !!(term || selected.size);
    const totals = new Map();
    const focused = /** @type {HTMLElement} */ (document.activeElement);
    const current = [...list.children];
    const index = current.findIndex((node) => node.contains(focused));
    const scroll = list.scrollTop;
    const previous = new Map(current.map((node) => [node.getAttribute('data-key'), node]));
    const next = [];

    function row(key, kind, click, card = null) {
      let node = previous.get(key);
      if (!node) {
        const button = el('button', kind);
        button.type = 'button';
        button.addEventListener('click', click);
        // Keep the open and archive buttons as siblings with separate targets.
        node = card ? el('div', 'session-row') : button;
        if (card) node.append(button);
        node.setAttribute('data-key', key);
      }
      next.push(node);
      if (!card) return node;
      updateArchive(node, card.tab.id, card.conversation);
      return node.firstElementChild;
    }

    const matches = cards.filter((card) => {
      if (term && !card.search.some((item) => item?.toLowerCase().includes(term))) return false;
      totals.set(card.state, (totals.get(card.state) || 0) + 1);
      return !selected.size || selected.has(card.state);
    });
    function addCard(card, shortcut = false) {
      const { tab: { id: tabId }, conversation: { id } } = card;
      const key = shortcut ? 'attention:' + card.key : card.key;
      const button = row(key, shortcut ? 'session-shortcut' : 'session-card',
        () => window.host.revealSession(tabId, id), shortcut ? null : card);
      showCard(button, card, shortcut);
    }

    const groups = dates.groups(matches, today);
    const attention = groups.flatMap((group) => group.rows.filter((card) => card.state === 'waiting'));
    if (attention.length) {
      next.push(attentionTitle);
      for (const card of attention) addCard(card, true);
    }
    for (const group of groups) {
      const { key } = group;
      const button = row('date:' + key, 'session-group', () => {
        store('sessionFolds', dates.toggle(key));
        update(true);
      });
      if (dates.heading(button, group, filtering)) {
        for (const card of group.rows) addCard(card);
      }
    }
    for (const [label, button] of filters) {
      const mark = count(label, totals.get(label) || 0);
      button.title = mark.title;
      button.setAttribute('aria-label', mark.title);
      button.setAttribute('aria-pressed', String(selected.has(label)));
      button.replaceChildren(mark);
    }
    clear.disabled = !selected.size;
    if (!next.length) next.push(el('p', 'session-empty', t('No conversations in the open tabs in this scope.')));
    if (next.length !== current.length || next.some((node, i) => node !== current[i])) {
      list.replaceChildren(...next);
    }
    if (index >= 0 && !list.contains(focused)) {
      // A resumed conversation loses only its archive button. An archived one
      // loses its whole row, so move to the next available open action.
      const row = next.includes(current[index]) ? current[index] : next[Math.min(index, next.length - 1)];
      const target = row.tagName === 'BUTTON' ? row : row.querySelector('button');
      (target && !target.disabled ? target : filterEl).focus({ preventScroll: true });
    } else if (index >= 0 && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
    list.scrollTop = scroll;
  }

  function select(show) {
    githubBar.close();
    panel.hidden = !show;
    repos.hidden = show;
    repoActions.hidden = show;
    newChat.hidden = !show;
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
  function checkDay(now) {
    if (!panel.hidden && dates.day(new Date(now)) !== today) render();
  }
  return { update, search, checkDay, visible: () => !panel.hidden };
}

if (typeof module === 'object') module.exports = { createSidebarSessions };
