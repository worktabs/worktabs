// A family has one open target and one vote in the summary. Keep inspection
// separate from navigation so a click on an interval never changes tabs.
function createSessionList(reveal) {
  const byId = (id) => document.getElementById(id);
  const panel = byId('overview');
  const list = byId('overview-list');
  const summary = byId('overview-summary');
  const error = byId('overview-error');
  const empty = byId('overview-empty');
  const axis = byId('overview-axis');
  const scopes = byId('overview-scope').querySelectorAll('button');
  let scope = scopes[0];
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
    const { bars, check } = activityAxis.layout(data.timeline, now);
    const labels = [];
    const marks = [];
    for (const bar of bars) {
      const mark = document.createElement('span');
      mark.className = 'interval ' + bar.state + (bar.open ? ' ongoing' : '');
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

  const ticks = activityAxis.ticks(0).map(() => field(byId('overview-ticks'), 'tick'));
  function tick() {
    if (!watching || panel.hidden) return;
    const now = Date.now();
    if (today !== dates.day(new Date(now))) return draw();
    origin = now;
    activityAxis.ticks(now).forEach((at, index) => {
      ticks[index].textContent = index === ticks.length - 1 ? t('Now') : activityAxis.time(at);
    });
    for (const line of visibleLines) refresh(line, now);
  }

  // A long history should not redraw hundreds of offscreen charts on
  // each tick. Moving the divider only changes the width of the grid.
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
    const button = /** @type {HTMLButtonElement} */ (field(status, 'action', 'button'));
    button.type = 'button';
    button.addEventListener('click', () => reveal(family.key));
    const line = { node, title, date, location, agent, track, status, state, elapsed, detail, button, data: null };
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
    line.title.title = line.title.textContent = child ? child.name || t('Subagent') : row.title || t('New conversation');
    if (line.date) line.date.textContent = dates.stamp(row.lastPromptAt, today);
    if (child) line.node.style.setProperty('--depth', String(Math.min(3, child.depth)));
    line.location.textContent = line.location.title = !row.branch ? row.repo : t('{repo} / {branch}', row);
    const agent = row.provider === 'codex' ? 'Codex' : 'Claude Code';
    const host = row.host?.startsWith('ssh:') ? t('SSH · {host}', { host: row.host.slice(4) })
      : row.host ? t('WSL · {distro}', { distro: row.host }) : t('Local');
    const identity = t('{agent} · {host}', { agent, host });
    if (line.agent.textContent !== identity) line.agent.replaceChildren(agentIcon(row.provider), identity);
    line.button.disabled = !row.available || !row.saved;
    line.button.textContent = !row.available ? t('Tab failed to start') : !row.saved ? t('No saved session')
      : child ? t('Open parent') : t('Open conversation');
    line.button.setAttribute('aria-label', [line.button.textContent, ...(child ? [line.title.textContent] : []), row.title || t('New conversation'),
      line.location.textContent, identity].join(' · '));
  }

  function removeLine(family, key, line) {
    observer.unobserve(line.node);
    visibleLines.delete(line);
    lines.delete(line.node);
    line.node.remove();
    family.lines.delete(key);
  }

  function draw(force = false) {
    if (!watching || panel.hidden) return;
    const scoped = rows.filter((row) => scope.value === 'all' || (scope.value === 'repo' ? row.sameRepo : row.current));
    const working = scoped.filter((row) => row.state === 'working').length;
    const waiting = scoped.filter((row) => row.state === 'waiting').length;
    summary.textContent = t('{working} working · {waiting} waiting for input', { working, waiting });
    const day = dates.day(new Date());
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
        family = { key: row.key, node: field(list, 'family', 'div'), lines: new Map() };
        families.set(row.key, family);
      }
      family.node.classList.remove('departed');
      updateLine(family, row);
      const children = row.children || [];
      const keep = new Set([row.key, ...children.map((c) => c.key)]);
      for (const [key, line] of family.lines) {
        if (keep.has(key)) continue;
        if (hold) line.node.classList.add('departed');
        else removeLine(family, key, line);
      }
      for (const child of children) {
        if (hold && !family.lines.has(child.key)) continue;
        updateLine(family, row, child);
      }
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
    if (!hold && (list.children.length !== next.length || next.some((node, i) => list.children[i] !== node))) {
      const focused = /** @type {HTMLElement} */ (document.activeElement);
      const restore = list.contains(focused);
      list.replaceChildren(...next);
      if (restore && list.contains(focused)) focused.focus({ preventScroll: true });
    }
    tick();
  }

  list.addEventListener('pointerenter', () => { hovering = true; });
  list.addEventListener('pointerleave', () => { hovering = false; draw(); });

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
  return {
    update(data) { rows = data; draw(); },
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
        clock = setInterval(tick, 10000);
      }
    },
  };
}
