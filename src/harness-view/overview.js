/**
 * @param {(message: { type: string, mode: string, tabId?: string }) => void} send
 */
function createScopeControls(send) {
  const choices = document.getElementById('overview-scope').querySelectorAll('button');
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('overview-target'));
  let mode = 'all';
  let previousOptions = '';
  for (const choice of choices) {
    choice.addEventListener('click', () => send({ type: 'dashboard-scope', mode: choice.value }));
  }
  select.addEventListener('change', () => send({ type: 'dashboard-scope', mode, tabId: select.value }));

  /** @param {{ mode: string, selectedId: string, options: { id: string, name: string }[] }} data */
  return (data) => {
    mode = data.mode;
    for (const choice of choices) choice.setAttribute('aria-pressed', String(choice.value === mode));
    select.hidden = mode === 'all';
    select.setAttribute('aria-label', mode === 'repo' ? t('Select repository') : t('Select worktree'));
    const serialized = JSON.stringify(data.options);
    if (serialized !== previousOptions) {
      select.replaceChildren(...data.options.map(({ id, name }) => new Option(name, id)));
      previousOptions = serialized;
    }
    select.value = data.selectedId;
    select.title = select.selectedOptions[0]?.text || '';
  };
}

// A family has one open target and one vote in the summary. Keep inspection
// separate from navigation so a click on an interval never changes tabs.
/**
 * @param {(key: string) => void} reveal opens a family's conversation
 * @param {(key: string) => void} dismiss hides a Claude subagent's row not confirmed to end (#504)
 */
function createSessionList(reveal, dismiss) {
  const byId = (id) => document.getElementById(id);
  const panel = byId('overview');
  const list = byId('overview-list');
  const summary = byId('overview-summary');
  const error = byId('overview-error');
  const empty = byId('overview-empty');
  const axis = byId('overview-axis');
  const tickRow = byId('overview-ticks');
  const legend = byId('overview-legend');
  const periods = byId('activity-period').querySelectorAll('button');
  const scopes = byId('overview-scope');
  const dates = createSessionDates(pageLanguage);
  const headings = new Map();
  let today;
  const { agentIcon } = createIcons({ document });
  const families = new Map();
  const visibleLines = new Set();
  const lines = new WeakMap();
  let rows = [];
  let clock;
  let watching = false;
  let hovering = false;
  let origin = 0;
  let period = storedPeriod();
  // Percent of the track for the narrowest visible interval, measured with the ticks.
  let minWidth = 0;

  // The period is a per-viewer convenience, like the sidebar's folds; storage may be unavailable.
  function storedPeriod() {
    try {
      const value = JSON.parse(localStorage.getItem('activityPeriod'));
      return typeof value === 'string' && Object.hasOwn(activityAxis.periods, value) ? value : activityAxis.defaultPeriod;
    } catch {
      return activityAxis.defaultPeriod;
    }
  }

  const LEGENDS = {
    '30m': () => t('Last 30 minutes · Solid bars show work, stripes show waits. Blank time has no observed interval.'),
    '2h': () => t('Last 2 hours · Solid bars show work, stripes show waits. Blank time has no observed interval.'),
    '8h': () => t('Last 8 hours · Solid bars show work, stripes show waits. Blank time has no observed interval.'),
    '24h': () => t('Last 24 hours · Solid bars show work, stripes show waits. Blank time has no observed interval.'),
  };

  function field(parent, name, tag = 'span') {
    const element = document.createElement(tag);
    element.className = name;
    parent.append(element);
    return element;
  }

  function intervalTitle(bar) {
    const seconds = Math.floor((bar.until - bar.start) / 1000);
    return t('{state} · {start}–{end} · {duration}', {
      state: bar.state === 'waiting' ? t('Waiting for input') : t('Working'),
      start: activityAxis.time(bar.start, true), end: activityAxis.time(bar.until, true),
      duration: seconds ? t('{minutes} min {seconds} s', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 }) : t('Under one second'),
    });
  }

  function plot(line, now) {
    const { track, data } = line;
    const { bars, check, unknown } = activityAxis.layout(data.timeline, now, activityAxis.periods[period].duration, minWidth);
    const labels = [];
    const marks = [];
    for (const bar of bars) {
      const mark = document.createElement('span');
      mark.className = 'interval ' + bar.state + (bar.open ? ' ongoing' : '') + (bar.short ? ' short' : '');
      mark.style.left = bar.left + '%';
      mark.style.width = bar.width + '%';
      mark.title = intervalTitle(bar);
      labels.push(mark.title);
      marks.push(mark);
    }
    if (check !== null) {
      const mark = document.createElement('span');
      mark.className = 'completion';
      mark.style.left = check + '%';
      mark.textContent = '✓';
      mark.title = t('Completed at {time}', { time: activityAxis.time(data.timeline.completedAt, true) });
      labels.push(mark.title);
      marks.push(mark);
    }
    if (unknown) {
      // A subagent not confirmed to end (#486): its bar stops where it was last heard from, and a
      // dashed outline with a "?" covers the time whose state is not known.
      const rest = document.createElement('span');
      rest.className = 'interval unknown';
      rest.style.left = unknown.left + '%';
      rest.style.width = (100 - unknown.left) + '%';
      const title = t('Last heard at {time} · end not confirmed', { time: activityAxis.time(data.timeline.unknownFrom, true) });
      rest.title = title;
      labels.push(title);
      marks.push(rest);
      if (unknown.heard) {
        const mark = document.createElement('span');
        mark.className = 'unknown-mark';
        mark.style.left = unknown.left + '%';
        mark.textContent = '?';
        mark.title = title;
        marks.push(mark);
      }
    }
    track.replaceChildren(...marks);
    track.title = labels.join('\n') || t('No observed intervals');
    track.setAttribute('aria-label', [line.title.textContent, track.title].join('\n'));
  }

  function statusText(line, now) {
    const text = activityText(line.data.display || line.data, now);
    line.state.textContent = text.label;
    line.elapsed.textContent = text.elapsed;
    line.detail.textContent = text.detail;
    line.detail.hidden = !text.detail;
    line.status.title = [text.label, text.elapsed, text.detail].filter(Boolean).join('\n');
  }

  function refresh(line, now) {
    statusText(line, now);
    plot(line, now);
  }

  const nowLabel = field(tickRow, 'tick now');
  // Labels and grid lines on round times. The ticks share the tracks' column, so their width
  // also gives the narrowest interval that stays visible: 2px.
  function placeTicks(now) {
    const marks = activityAxis.ticks(now, period);
    const labels = marks.map((mark) => {
      const label = document.createElement('span');
      label.className = 'tick';
      label.style.left = mark.left + '%';
      label.textContent = activityAxis.time(mark.at);
      return label;
    });
    nowLabel.textContent = t('Now');
    tickRow.replaceChildren(...labels, nowLabel);
    const width = tickRow.clientWidth || 0;
    minWidth = width > 0 ? 2 / width * 100 : 0;
    const shown = activityAxis.fit(marks, period, width, labels.map((label) => label.offsetWidth || 0), nowLabel.offsetWidth || 0);
    labels.forEach((label, i) => { label.hidden = !shown[i]; });
    list.style.setProperty('--grid', marks.map((mark) => `linear-gradient(var(--border), var(--border)) ${mark.left}% 0 / 1px 100% no-repeat`).join(', ') || 'none');
  }

  function tick() {
    if (!watching || panel.hidden) return;
    const now = Date.now();
    origin = now;
    placeTicks(now);
    for (const line of visibleLines) refresh(line, now);
  }

  // Moving the divider changes which labels fit and how wide 2px is.
  new ResizeObserver(() => tick()).observe(tickRow);

  function choosePeriod(value) {
    period = value;
    for (const button of periods) button.setAttribute('aria-pressed', String(button.value === period));
    legend.textContent = LEGENDS[period]();
  }
  choosePeriod(period);
  for (const button of periods) {
    button.addEventListener('click', () => {
      choosePeriod(button.value);
      try {
        localStorage.setItem('activityPeriod', JSON.stringify(period));
      } catch {
        // Not remembered; the view still follows the choice.
      }
      draw(true);
    });
  }

  // A long history should not redraw hundreds of offscreen charts on
  // each tick or while the divider moves.
  // The list scrolls in its column, or with the Usage column below it in
  // a narrow window: the viewport, clipped by whichever scrolls, sees both.
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const line = lines.get(entry.target);
      if (!line) continue;
      if (!entry.isIntersecting) visibleLines.delete(line);
      else {
        visibleLines.add(line);
        if (watching && !panel.hidden) refresh(line, origin);
      }
    }
  }, { rootMargin: '150px' });

  function makeLine(family, key, child) {
    const node = field(family.node, child ? 'timeline-line child' : 'timeline-line', 'div');
    const identity = field(node, 'identity');
    const subject = field(identity, 'subject-line');
    const title = field(subject, 'subject');
    // A Claude subagent's type beside its task's description (#486).
    const type = child ? field(subject, 'subagent-type') : null;
    const date = child ? null : field(subject, 'prompt-date');
    const location = field(identity, 'location');
    const agent = field(identity, 'agent');
    const track = field(node, 'track');
    track.tabIndex = 0;
    track.setAttribute('role', 'img');
    track.addEventListener('focus', () => {
      if (watching && !panel.hidden) plot(line, origin);
    });
    const status = field(node, 'reading');
    const state = field(status, 'activity');
    const elapsed = field(status, 'elapsed');
    const detail = field(status, 'progress');
    // A child's actions sit side by side: its parent's open action, and for a Claude subagent not
    // confirmed to end, a dismissal of its row (#504).
    const actions = child ? field(status, 'actions', 'div') : status;
    const button = /** @type {HTMLButtonElement} */ (field(actions, 'action', 'button'));
    button.type = 'button';
    button.addEventListener('click', () => reveal(family.key));
    let hide = null;
    if (child) {
      hide = /** @type {HTMLButtonElement} */ (field(actions, 'action dismiss', 'button'));
      hide.type = 'button';
      hide.hidden = true;
      hide.addEventListener('click', () => dismiss(line.data.key));
    }
    const line = { node, title, type, date, location, agent, track, status, state, elapsed, detail, button, hide, data: null };
    family.lines.set(key, line);
    lines.set(node, line);
    observer.observe(node);
    return line;
  }

  function updateLine(family, row, child = null) {
    const data = child || row;
    const line = family.lines.get(data.key) || makeLine(family, data.key, !!child);
    line.data = data;
    // Keep the text available to assistive technology before intersection.
    if (!visibleLines.has(line)) statusText(line, Date.now());
    line.node.classList.remove('departed');
    line.node.dataset.state = data.display?.state || data.state;
    line.node.toggleAttribute('data-stalled', line.node.dataset.state === 'working' && !!data.display?.possibleStall);
    line.title.title = line.title.textContent = child ? child.name || t('Subagent') : row.title || t('New conversation');
    if (line.type) {
      line.type.textContent = child.type || '';
      line.type.title = child.type ? t('Subagent type: {type}', { type: child.type }) : '';
      line.type.hidden = !child.type;
    }
    if (line.date) line.date.textContent = dates.stamp(row.lastPromptAt, today);
    if (child) line.node.style.setProperty('--depth', String(Math.min(3, child.depth)));
    line.location.textContent = line.location.title = !row.branch ? row.repo : t('{repo} / {branch}', row);
    const agent = AGENT_NAMES[row.provider].label;
    const host = row.host?.startsWith('ssh:') ? t('SSH · {host}', { host: row.host.slice(4) })
      : row.host ? t('WSL · {distro}', { distro: row.host }) : t('Local');
    const identity = t('{agent} · {host}', { agent, host });
    if (line.agent.textContent !== identity) line.agent.replaceChildren(agentIcon(row.provider), identity);
    line.button.disabled = !row.available || !row.saved;
    line.button.textContent = !row.available ? t('Tab failed to start') : !row.saved ? t('No saved session')
      : child ? t('Open parent') : t('Open conversation');
    line.button.setAttribute('aria-label', [line.button.textContent, ...(child ? [line.title.textContent, child.type || ''].filter(Boolean) : []), row.title || t('New conversation'),
      line.location.textContent, identity].join(' · '));
    if (line.hide) {
      // Only a subagent's own row, which says so (Claude Code's): a child conversation, such as
      // Codex's, has none, and a row whose end is confirmed (done, failed, interrupted) stays until
      // it leaves the period.
      line.hide.hidden = child.display?.state !== 'quiet' || !child.display.subagent;
      line.hide.textContent = t('Dismiss');
      line.hide.title = t('Dismiss subagents not confirmed to end (stops nothing)');
      line.hide.setAttribute('aria-label', [line.hide.textContent, line.title.textContent, child.type || ''].filter(Boolean).join(' · '));
    }
  }

  function removeLine(family, key, line) {
    observer.unobserve(line.node);
    visibleLines.delete(line);
    lines.delete(line.node);
    line.node.remove();
    family.lines.delete(key);
  }

  // Put `next` in `parent`, keeping the focus on an element that stays.
  function arrange(parent, next) {
    if (parent.children.length === next.length && next.every((node, i) => parent.children[i] === node)) return;
    const focused = /** @type {HTMLElement} */ (document.activeElement);
    const restore = parent.contains(focused);
    parent.replaceChildren(...next);
    if (restore && parent.contains(focused)) focused.focus({ preventScroll: true });
  }

  function foldButton(family, row, count) {
    if (!family.fold) {
      family.fold = document.createElement('button');
      family.fold.className = 'child-fold';
      family.fold.type = 'button';
      family.fold.addEventListener('click', () => {
        family.open = !family.open;
        draw(true);
      });
    }
    const text = t('Subagents with no activity in this period: {count}', { count });
    family.fold.textContent = (family.open ? '▾ ' : '▸ ') + text;
    family.fold.setAttribute('aria-expanded', String(family.open));
    family.fold.setAttribute('aria-label', [text, row.title || t('New conversation')].join(' · '));
    return family.fold;
  }

  function draw(force = false) {
    if (!watching || panel.hidden) return;
    const mode = /** @type {HTMLButtonElement | null} */ (scopes.querySelector('[aria-pressed=true]'))?.value;
    const scoped = rows.filter((row) => mode === 'repo' ? row.sameRepo : mode === 'worktree' ? row.current : true);
    const working = scoped.filter((row) => row.state === 'working').length;
    const waiting = scoped.filter((row) => row.state === 'waiting').length;
    const counts = t('{working} working · {waiting} waiting for input', { working, waiting });
    // A live region: the same text again could be read out on every tick.
    if (summary.textContent !== counts) summary.textContent = counts;
    const now = Date.now();
    const day = dates.day(new Date(now));
    const hold = !force && hovering && today === day && list.children.length > 0 && scoped.length > 0;
    empty.hidden = scoped.length > 0;
    axis.hidden = !scoped.length;
    empty.textContent = t('No conversations in the open tabs in this scope.');
    today = day;
    const groups = dates.groups(scoped, today);
    const visible = groups.flatMap((group) => group.expanded ? group.rows : []);
    const keys = new Set(visible.map((row) => row.key));
    for (const [key, family] of families) {
      if (keys.has(key)) continue;
      // Leave the space until the pointer moves off the list. Removed
      // targets must no longer respond to clicks or keyboard navigation.
      if (hold) {
        family.node.classList.add('departed');
        continue;
      }
      for (const [id, line] of family.lines) removeLine(family, id, line);
      family.node.remove();
      families.delete(key);
    }
    for (const row of visible) {
      let family = families.get(row.key);
      if (!family) {
        if (hold) continue;
        family = { key: row.key, node: field(list, 'family', 'div'), lines: new Map(), fold: null, open: false };
        families.set(row.key, family);
      }
      family.node.classList.remove('departed');
      updateLine(family, row);
      const children = row.children || [];
      const folded = activityAxis.foldedChildren(children, now, activityAxis.periods[period].duration);
      const shown = children.filter((child) => hold ? family.lines.has(child.key) : family.open || !folded.has(child));
      const keep = new Set([row.key, ...shown.map((child) => child.key)]);
      for (const [key, line] of family.lines) {
        if (keep.has(key)) continue;
        if (hold) line.node.classList.add('departed');
        else removeLine(family, key, line);
      }
      for (const child of shown) updateLine(family, row, child);
      if (hold) continue;
      // Only the indentation says whose subagent a nested one is, so it opens under its own
      // parent. The branches folded as a whole open below the count.
      const above = [family.lines.get(row.key).node];
      const below = folded.size ? [foldButton(family, row, folded.size)] : [];
      let part = above;
      for (const child of shown) {
        if (child.depth === 1) part = folded.has(child) ? below : above;
        part.push(family.lines.get(child.key).node);
      }
      arrange(family.node, [...above, ...below]);
    }
    // Avoid moving a different open action under the pointer during a live update.
    const next = [];
    const groupKeys = new Set(groups.map((group) => group.key));
    for (const [key, button] of headings) {
      if (groupKeys.has(key)) continue;
      if (hold) button.classList.add('departed');
      else headings.delete(key);
    }
    for (const group of groups) {
      const { key } = group;
      let button = headings.get(key);
      if (!button) {
        if (hold) continue;
        button = document.createElement('button');
        button.className = 'session-group';
        button.type = 'button';
        button.addEventListener('click', () => {
          dates.toggle(key);
          draw(true);
        });
        headings.set(key, button);
      }
      button.classList.remove('departed');
      dates.heading(button, group);
      next.push(button);
      if (!hold && group.expanded) {
        for (const row of group.rows) next.push(families.get(row.key).node);
      }
    }
    if (!hold) arrange(list, next);
    tick();
  }

  list.addEventListener('pointerenter', () => { hovering = true; });
  list.addEventListener('pointerleave', () => { hovering = false; draw(); });

  return {
    update(data, reset = false) {
      rows = data;
      if (reset) error.textContent = '';
      draw(reset);
    },
    show(visible, message = '') {
      panel.hidden = !visible;
      if (message || !visible) error.textContent = message;
      hovering = false;
      draw(true);
    },
    watch(on) {
      if (watching === on) return;
      watching = on;
      clearInterval(clock);
      if (on) {
        draw(true);
        // Draws, not only ticks: subagents leave the period and the day changes as time passes.
        clock = setInterval(() => draw(), 10000);
      }
    },
  };
}
