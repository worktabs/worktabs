// The card of stalled conversations and worktrees at the top of the Dashboard's Activity column
// (#425). The main process picks the items (src/repos/stalled.js); the card shows those in the
// scope and sends the actions back, which take the side bar's paths (and its confirmations).
// `request` asks for the list, `send` an action.
/**
 * @param {() => void} request
 * @param {(message: { type: string, key?: string }) => void} send
 */
function createStalledCard(request, send) {
  const byId = (id) => document.getElementById(id);
  const card = byId('stalled');
  const toggle = /** @type {HTMLButtonElement} */ (byId('stalled-toggle'));
  const count = byId('stalled-count');
  const list = byId('stalled-list');
  const scopes = byId('overview-scope').querySelectorAll('button');
  const { icon } = createIcons({ document });
  const CHIP_ICONS = { uncommitted: 'checkPending', unpushed: 'unpushed', clean: 'checkPassed' };
  const PULL_ICONS = { open: 'pulls', draft: 'pullDraft', merged: 'pullMerged', closed: 'pullClosed' };
  const BY = { prompt: () => t('Last prompt'), commit: () => t('Last commit'), change: () => t('Last file change') };
  /** @type {{ days: number, items: any[] } | null} */
  let data = null;
  let watching = false;
  let clock;
  let collapsed = storedCollapsed();

  // Folded or not is a per-viewer convenience, like Activity's period; storage may be unavailable.
  function storedCollapsed() {
    try {
      return localStorage.getItem('stalledCollapsed') === 'true';
    } catch {
      return false;
    }
  }

  function setCollapsed(value) {
    collapsed = value;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    list.hidden = collapsed;
    try {
      localStorage.setItem('stalledCollapsed', String(collapsed));
    } catch {
      // Not remembered; the card still follows the choice.
    }
  }

  function element(tag, className, text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function action(label, type, item, name) {
    const button = element('button', 'stalled-action', label);
    button.type = 'button';
    button.setAttribute('aria-label', `${label} · ${name}`);
    button.addEventListener('click', () => send({ type, key: item.key }));
    return button;
  }

  function chip(item, each) {
    const text = stalledModel.chipText(each, t);
    const pull = each.kind === 'pull';
    const node = element(pull ? 'button' : 'span', `hold ${pull ? `pull ${each.state}` : each.kind}`);
    node.append(icon(pull ? PULL_ICONS[each.state] || 'pulls' : CHIP_ICONS[each.kind]), text);
    if (pull) {
      const button = /** @type {HTMLButtonElement} */ (node);
      button.type = 'button';
      button.title = t('Open PR #{number} on GitHub', { number: each.number });
      button.addEventListener('click', () => send({ type: 'stalled-pull', key: item.key }));
    }
    return node;
  }

  function row(item, now) {
    const worktree = item.kind === 'worktree';
    const name = worktree ? item.name : item.title || t('New conversation');
    const agent = item.provider === 'codex' ? 'Codex' : 'Claude Code';
    const where = worktree ? t('Worktree · {repo}', { repo: item.repoName })
      : item.branch ? t('{repo} / {branch} · {agent}', { repo: item.repoName, branch: item.branch, agent })
        : t('{repo} · {agent}', { repo: item.repoName, agent });
    const days = stalledModel.ageDays(item.at, now);
    const node = element('div', 'stalled-item');
    const first = element('div', 'stalled-line');
    const title = element('strong', 'stalled-name', name);
    title.title = name;
    const place = element('span', 'stalled-where', where);
    place.title = where;
    const when = element('span', 'stalled-when');
    when.append(element('b', '', days === 1 ? t('1 day ago') : t('{count} days ago', { count: days })), ` · ${BY[item.by]()}`);
    first.append(title, place, when);
    const second = element('div', 'stalled-line');
    const holds = element('div', 'stalled-holds');
    holds.append(...stalledModel.chips(item.holds).map((each) => chip(item, each)));
    const actions = element('div', 'stalled-actions');
    if (worktree) actions.append(action(t('Open worktree'), 'stalled-open', item, name), action(t('Remove this worktree…'), 'stalled-remove', item, name));
    // Opening a conversation is Activity's own action, with its checks.
    else actions.append(action(t('Open conversation'), 'reveal', item, name), action(t('Archive'), 'stalled-archive', item, name));
    second.append(holds, actions);
    node.append(first, second);
    return node;
  }

  function scope() {
    return [...scopes].find((button) => button.getAttribute('aria-pressed') === 'true')?.value || 'all';
  }

  function draw() {
    const items = data && !('error' in data) ? stalledModel.visible(data.items, scope()) : [];
    card.hidden = !items.length;
    if (!items.length) return list.replaceChildren();
    const total = items.length === 1 ? t('1 item') : t('{count} items', { count: items.length });
    const period = data.days === 1 ? t('no activity for 1 day or more') : t('no activity for {days} days or more', { days: data.days });
    count.textContent = `${total} · ${period}`;
    const now = Date.now();
    // Keep the focused action across a refresh: the list is drawn again in full.
    const focused = /** @type {HTMLElement | null} */ (document.activeElement);
    const at = focused && list.contains(focused) ? focused.getAttribute('aria-label') : null;
    list.replaceChildren(...items.map((item) => row(item, now)));
    if (at) [...list.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === at)?.focus({ preventScroll: true });
  }

  toggle.addEventListener('click', () => setCollapsed(!collapsed));
  byId('stalled-settings').addEventListener('click', () => send({ type: 'stalled-settings' }));
  for (const button of scopes) button.addEventListener('click', draw);
  setCollapsed(collapsed);

  return {
    update(next) {
      data = next;
      draw();
    },
    // Ask for the list while the Dashboard is in view: now, and every 5 minutes. The main process
    // reads git again only for facts older than a few minutes.
    watch(on) {
      if (watching === on) return;
      watching = on;
      clearInterval(clock);
      if (!on) return;
      request();
      clock = setInterval(request, 5 * 60 * 1000);
    },
  };
}
