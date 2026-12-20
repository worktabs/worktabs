// The Security view: outbound connections as they happen (Live) and over a period (Report), the
// approvals that wait for the user, and rules made from a connection. Laid in the tab area like
// the Dashboard, in the colors of the VS Code theme (security.css). What it shows comes from the
// main process (src/network/history.js, prompts.js); the counting is in security-model.js.
// Answers and rules go back through window.host, which only this page's main frame has.

/**
 * @param {{ host: any, schedule?: (fn: () => void, ms: number) => any, now?: () => number }} options
 */
function createSecurityView({ host, schedule = (fn, ms) => setTimeout(fn, ms), now = () => Date.now() }) {
  const model = securityModel;
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const FEED_LIMIT = 300;
  const PAGE_SIZE = 100;
  const PERIODS = { '1d': 1, '7d': 7, '30d': 30 };
  const whole = new Intl.NumberFormat(pageLanguage, { maximumFractionDigits: 0 });
  const percent = new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 1 });
  const clock = new Intl.DateTimeFormat(pageLanguage, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const dayAndTime = new Intl.DateTimeFormat(pageLanguage, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const shortDay = new Intl.DateTimeFormat(pageLanguage, { month: 'numeric', day: 'numeric' });
  const weekdayName = new Intl.DateTimeFormat(pageLanguage, { weekday: 'short' });

  const state = {
    visible: false, tab: 'live', paused: false, filters: model.defaultFilters(),
    /** @type {Map<number, any>} the live feed, by id */
    live: new Map(),
    /** connections not ended yet, by id */
    open: new Map(),
    prompts: [], coverage: { paths: [], mode: null }, policy: null,
    report: { period: '7d', records: [], since: 0, until: 0, loaded: false },
    sort: /** @type {{ key: any, descending: boolean }} */ ({ key: 'time', descending: true }), page: 0,
    dialog: null,
  };
  let renderTimer = null;
  let tickTimer = null;

  // ---- Small DOM helpers -----------------------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svg(tag, attributes = {}) {
    const node = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    return node;
  }

  function button(text, className, onClick) {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  const basename = (value) => String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(value || '');

  function environmentLabel(environment) {
    if (environment === 'app') return t('Worktabs');
    if (environment === 'windows') return 'Windows';
    if (environment === 'macos') return 'macOS';
    if (environment === 'linux') return 'Linux';
    if (environment.startsWith('wsl:')) return t('WSL · {distro}', { distro: environment.slice(4) });
    if (environment.startsWith('ssh:')) return t('SSH · {host}', { host: environment.slice(4) });
    return environment === model.NONE ? t('None') : environment;
  }

  function agentLabel(agent) {
    if (agent === 'claude') return 'Claude';
    if (agent === 'codex') return 'Codex';
    if (agent === 'unknown') return t('Unknown');
    return t('No agent');
  }

  const optionLabel = (key, value) => value === model.NONE ? t('None') : key === 'environment' ? environmentLabel(value)
    : key === 'agent' ? agentLabel(value) : basename(value);

  /** The source of a connection: its repository and worktree, Worktabs itself, or unknown. */
  function sourceNode(record) {
    const node = el('span', 'sec-source');
    if (record.source.kind === 'unknown') {
      node.append(el('span', 'sec-unknown', t('Unknown source')));
    } else if (record.source.kind === 'app') {
      node.append(el('b', null, t('Worktabs')));
    } else {
      if (record.source.repository) node.append(el('span', 'sec-repo', basename(record.source.repository)), ' / ');
      node.append(el('b', null, basename(record.source.worktree || record.source.repository)));
    }
    return node;
  }

  function reasonText(record) {
    const rule = record.rule || '';
    switch (record.reason) {
      case 'rule-allow': return t('Allowed by the rule {rule}', { rule });
      case 'rule-deny': return t('Denied by the rule {rule}', { rule });
      case 'default-allow': return t('Allowed: no rule names it, and Standard lets new destinations through');
      case 'approval': return t('Allowed once by you');
      case 'not-allowed': return t('No rule allows it');
      case 'internal-address': return t('An internal address, which only a rule that names it opens');
      case 'offline': return t('Offline keeps traffic on this machine and the local network');
      case 'unknown-source': return t('From an unknown source, which gets only the app’s rules');
      case 'policy-unavailable': return t('The rules file waits for your review, so only local services are allowed');
      case 'monitor': return t('Recorded in Monitor, which blocks nothing');
      case 'upstream-proxy': return t('Through your upstream proxy');
      case 'proxy-target-unknown': return t('Through your upstream proxy, without seeing the final destination');
      case 'invalid-request': return t('A request the rules cannot read');
      case 'network-error': return t('The connection failed');
      case 'user-deny': return t('You denied it');
      case 'expired': return t('The approval expired before you answered');
      case 'dismissed': return t('You dismissed the approval');
      case 'ended': return t('Its tab closed before you answered');
      case 'local-service': return t('A local service of the tab');
      default: return record.reason;
    }
  }

  function violationText(record) {
    if (!record.violation) return '';
    const rule = record.violation.rule;
    if (record.mode === 'monitor') {
      return rule ? t('The rule {rule} would deny it outside Monitor', { rule }) : t('The rules would deny it outside Monitor');
    }
    return rule ? t('Broke the rule {rule}: recorded, not stopped, as this path can only observe', { rule })
      : t('The rules deny it: recorded, not stopped, as this path can only observe');
  }

  function badge(outcome) {
    return el('span', `sec-badge ${outcome}`, outcome.toUpperCase());
  }

  function bytesNode(value, className) {
    const bytes = model.formatBytes(value);
    if (!bytes) return null;
    const node = el('span', className, bytes.value);
    node.append(el('small', null, ` ${bytes.unit}`));
    return node;
  }

  function transferNode(record) {
    if (record.bytesUp === null && record.bytesDown === null) {
      return el('span', 'sec-na', record.outcome === 'rejected' || record.outcome === 'pending' ? '—' : t('Not measured'));
    }
    const node = el('span', 'sec-transfer');
    node.append('↑', bytesNode(record.bytesUp || 0, 'up'), ' ↓', bytesNode(record.bytesDown || 0, 'dl'));
    return node;
  }

  function durationText(ms) {
    if (ms === null || ms === undefined) return '';
    if (ms < 1000) return `${whole.format(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(ms / 60000);
    return `${minutes}m${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s`;
  }

  // ---- Loading ---------------------------------------------------------------------------------

  async function load() {
    const data = await host.securityGet().catch(() => null);
    if (!data) return;
    state.live = new Map(data.records.slice(-FEED_LIMIT).map((record) => [record.id, record]));
    // Kept apart from the feed, which is bounded, can be paused and cleared: a connection open
    // for long stays listed and counted until it ends.
    state.open = new Map((data.active || []).map((record) => [record.id, record]));
    state.prompts = data.prompts || [];
    state.coverage = data.coverage || { paths: [], mode: null };
    state.policy = data.policy || null;
    if (state.tab === 'report') await loadReport();
    render();
  }

  async function loadReport() {
    const days = PERIODS[state.report.period] || 7;
    const until = now();
    const since = until - days * 24 * 60 * 60 * 1000;
    const records = await host.securityHistory({ since, until }).catch(() => null);
    state.report = { ...state.report, records: records || [], since, until, loaded: Boolean(records) };
    state.page = 0;
  }

  function onEvent(type, data) {
    if (type === 'prompts') state.prompts = data;
    else if (type === 'coverage') {
      state.coverage = data.coverage;
      state.policy = data.policy;
    } else if (type === 'clear') {
      state.live.clear();
      state.open.clear();
      state.report.records = [];
    } else if ((type === 'add' || type === 'update') && data && data.record) {
      const { record } = data;
      if (data.open) state.open.set(record.id, record);
      else state.open.delete(record.id);
      if (!state.paused || state.live.has(record.id)) {
        state.live.set(record.id, record);
        while (state.live.size > FEED_LIMIT) state.live.delete(state.live.keys().next().value);
      }
      // The report shows a fixed period: a record after it waits for the next read.
      if (state.tab === 'report' && record.time >= state.report.since && record.time <= state.report.until) {
        const at = state.report.records.findIndex((item) => item.id === record.id);
        if (at >= 0) state.report.records[at] = record;
        else state.report.records.push(record);
      }
    } else return;
    soon();
  }

  function soon() {
    if (!state.visible || renderTimer) return;
    renderTimer = schedule(() => {
      renderTimer = null;
      render();
    }, 120);
  }

  // ---- The header, coverage and filters --------------------------------------------------------

  function renderHeader() {
    for (const tab of $('sec-tabs').querySelectorAll('button')) {
      const selected = tab.value === state.tab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    document.body.dataset.securityTab = state.tab;
    $('sec-live').hidden = state.tab !== 'live';
    $('sec-report').hidden = state.tab !== 'report';
    const policy = state.policy;
    $('sec-mode-name').textContent = policy ? modeName(policy.mode) : t('Not applied');
    $('sec-mode-detail').textContent = !policy ? t('The rules file waits for your review')
      : policy.scopes === 1 ? t('App · 1 scope with its own mode')
        : policy.scopes ? t('App · {count} scopes with their own mode', { count: policy.scopes }) : t('App');
    const beacon = $('sec-beacon');
    beacon.textContent = state.paused ? 'PAUSED' : 'LIVE';
    beacon.classList.toggle('paused', state.paused);
    beacon.setAttribute('aria-pressed', String(state.paused));
    beacon.title = state.paused ? t('Paused: click to resume the live feed') : t('Live: click to pause the live feed');
    const pending = state.prompts.length;
    const nav = $('security-pending');
    nav.hidden = !pending;
    nav.textContent = String(pending);
    $('security').setAttribute('aria-label', pending ? t('Security, {count} waiting for approval', { count: pending }) : t('Security'));
    if (state.tab === 'report') {
      $('sec-report-range').textContent = state.report.loaded
        ? `${shortDay.format(state.report.since)} – ${shortDay.format(state.report.until)}` : '…';
      $('sec-report-count').textContent = whole.format(state.report.records.length);
    }
  }

  function modeName(mode) {
    return { monitor: t('Monitor'), standard: t('Standard'), strict: t('Strict'), offline: t('Offline') }[mode] || mode;
  }

  // The chips that join several paths: Worktabs' own pages, the commands it runs, and the links it
  // hands to the browser. The tabs' paths are named by their environment.
  function groupLabel(group) {
    if (group === 'pages') return t('Worktabs pages');
    if (group === 'commands') return t('Worktabs commands');
    if (group === 'browser') return t('Browser links');
    if (group === 'tabs') return t('Tabs');
    return environmentLabel(group);
  }

  function renderCoverage() {
    const { chips, handoffs } = model.coverageChips(state.coverage.paths || []);
    const list = $('sec-coverage-list');
    list.replaceChildren();
    for (const chip of chips) {
      const level = chip.unavailable ? 'none' : chip.level;
      const node = el('span', `sec-cov ${level}${chip.state === 'unverified' ? ' unverified' : ''}`);
      node.setAttribute('role', 'listitem');
      node.append(el('b', null, groupLabel(chip.group || chip.environment)));
      const what = chip.level === 'enforce' ? t('blocks') : chip.level === 'observe' ? t('records only') : t('not covered');
      node.append(` ${what}`);
      if (chip.unavailable && chip.requested !== 'monitor') node.append(el('i', null, t('{mode} unavailable', { mode: modeName(chip.requested) })));
      else if (chip.state === 'unverified') node.append(el('i', null, t('unverified')));
      else if (chip.state === 'interrupted') node.append(el('i', null, t('interrupted')));
      node.title = chip.level === 'enforce' ? t('Worktabs decides each connection here before anything is sent.')
        : chip.level === 'observe' ? t('Worktabs sees these connections but cannot stop them.')
          : t('Worktabs does not see these connections yet.');
      list.append(node);
    }
    if (handoffs.length) {
      const node = el('span', 'sec-cov handoff');
      node.setAttribute('role', 'listitem');
      node.append(el('b', null, t('Handoff')), ` ${handoffs.map((item) => groupLabel(item.group || item.path)).join(' · ')}`);
      node.title = t('Connections handed to another app. What that app then connects to is outside Worktabs.');
      list.append(node);
    }
  }

  // The source selects show the values the other filters leave, with "All" first.
  function renderFilters(records) {
    const options = model.filterOptions(records, state.filters);
    for (const key of ['repository', 'worktree', 'agent', 'environment']) {
      const select = /** @type {HTMLSelectElement} */ ($(`sec-filter-${key}`));
      const values = options[key];
      select.replaceChildren();
      const all = el('option', null, t('All'));
      all.value = '';
      select.append(all);
      for (const value of values) {
        const option = el('option', null, optionLabel(key, value));
        option.value = value;
        option.title = value;
        select.append(option);
      }
      select.value = state.filters[key];
      select.classList.toggle('set', Boolean(state.filters[key]));
    }
    for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.sec-chips button'))) {
      chip.setAttribute('aria-pressed', String(state.filters.outcomes.includes(chip.value)));
    }
  }

  // ---- Live --------------------------------------------------------------------------------------

  function tile(label, value, note, className = '') {
    const node = el('div', `sec-tile ${className}`);
    node.append(el('small', null, label));
    const number = el('span', 'sec-num');
    if (typeof value === 'object' && value) number.append(value);
    else number.textContent = value;
    node.append(number);
    if (note) node.append(el('em', null, note));
    return node;
  }

  function outcomeTiles(counts, total) {
    const notes = { ok: t('Completed'), closed: t('Closed by the other side'), rejected: t('Stopped by a rule'), error: t('Failed to connect') };
    return model.OUTCOMES.map((outcome) => tile(outcome.toUpperCase(), whole.format(counts[outcome]),
      total === undefined ? notes[outcome] : total ? percent.format(counts[outcome] / total) : '—', `o ${outcome}`));
  }

  function transferTiles(sum) {
    // Electron does not report the bytes of a request: with nothing measured, a total of 0 B
    // would read as nothing sent.
    if (sum.unmeasured && !sum.up && !sum.down) {
      const note = t('Not measured for these connections');
      return [tile('UP', '—', note, 'o up'), tile('DOWN', '—', note, 'o dl')];
    }
    const up = bytesNode(sum.up, 'up');
    const down = bytesNode(sum.down, 'dl');
    const note = sum.unmeasured ? t('{count} not measured', { count: whole.format(sum.unmeasured) }) : t('Sent');
    return [tile('UP', up, note, 'o up'), tile('DOWN', down, t('Received'), 'o dl')];
  }

  function renderLive() {
    const records = [...state.live.values()];
    renderFilters(records);
    const shown = model.filterRecords(records, state.filters);
    const sum = model.totals(shown);
    const active = model.filterRecords([...state.open.values()], state.filters);
    $('sec-live-active').replaceChildren(tile(t('Open now'), whole.format(active.length), t('Connections not ended yet')));
    $('sec-live-outcomes').replaceChildren(...outcomeTiles(sum.counts));
    $('sec-live-transfer').replaceChildren(...transferTiles(sum));
    renderPrompts();
    renderActive(active);
    renderFeed(shown.slice().reverse());
  }

  /** @type {{ key: string, timers: { node: HTMLElement, expiresAt: number }[] }} */
  let promptCards = { key: '', timers: [] };

  const timeLeft = (/** @type {number} */ expiresAt) => {
    const left = Math.max(0, expiresAt - now());
    return t('{time} left', { time: `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}` });
  };

  // The countdowns alone: the cards and their buttons stay, so a focused answer keeps its focus.
  function renderPromptTimers() {
    for (const { node, expiresAt } of promptCards.timers) node.textContent = timeLeft(expiresAt);
  }

  function renderPrompts() {
    const box = $('sec-prompts');
    // Built again only when the approvals change: the feed's updates and the countdown must not
    // replace the buttons under a keyboard user.
    const key = JSON.stringify(state.prompts.map((prompt) => [prompt.id, prompt.attempts, prompt.expiresAt]));
    if (key === promptCards.key) {
      renderPromptTimers();
      return;
    }
    promptCards = { key, timers: [] };
    box.replaceChildren();
    for (const prompt of state.prompts) {
      const card = el('section', 'sec-prompt');
      card.setAttribute('aria-label', t('Waiting for approval: {host}', { host: `${prompt.host}:${prompt.port}` }));
      const head = el('div', 'sec-prompt-head');
      head.append(badge('pending'), el('h3', null, t('Waiting for your approval')),
        el('em', null, t('Worktabs holds this connection until you decide. Nothing is sent before that.')));
      const timer = el('span', 'sec-timer', timeLeft(prompt.expiresAt));
      promptCards.timers.push({ node: timer, expiresAt: prompt.expiresAt });
      head.append(timer);
      const body = el('div', 'sec-prompt-body');
      const main = el('div', 'sec-prompt-main');
      main.append(el('span', 'sec-dest', `${prompt.host}:${prompt.port}`), el('span', 'sec-proto', prompt.protocol),
        sourceNode({ source: prompt.source }));
      const why = el('div', 'sec-why', reasonText({ reason: prompt.reason }));
      if (prompt.attempts > 1) why.append(` · ${t('{count} attempts shown as one', { count: prompt.attempts })}`);
      main.append(why);
      const actions = el('div', 'sec-actions');
      actions.append(
        button(t('Deny'), 'sec-ghost', () => host.securityRespond(prompt.id, 'deny')),
        button(t('Allow once'), 'sec-ghost', () => host.securityRespond(prompt.id, 'allow-once')),
        button(t('Allow with a scope…'), 'sec-primary', () => openDialog({ prompt: prompt.id }, 'allow')),
      );
      body.append(main, actions);
      card.append(head, body);
      box.append(card);
    }
    box.hidden = !state.prompts.length;
  }

  function renderActive(active) {
    const list = $('sec-active-list');
    list.replaceChildren();
    if (!active.length) {
      list.append(el('li', 'sec-empty', t('No open connections. Requests from Worktabs’ pages end quickly; long ones such as WebSockets show here.')));
      return;
    }
    for (const record of active.slice().reverse()) {
      const item = el('li');
      item.append(el('span', 'sec-dest', model.destinationText(record)), el('span', 'sec-elapsed', durationText(now() - record.time)));
      const meta = el('span', 'sec-meta');
      meta.append(sourceNode(record), ` · ${environmentLabel(record.source.environment)}`);
      item.append(meta, transferNode(record));
      list.append(item);
    }
  }

  function ruleButton(record) {
    const label = record.outcome === 'rejected' ? t('Allow with a scope…') : t('Rule…');
    const node = button(label, 'sec-act', () => openDialog({ record: record.id }, record.outcome === 'rejected' || record.violation ? 'allow' : 'deny'));
    node.title = t('Make a rule for {host}', { host: model.destinationText(record) });
    return node;
  }

  function metaLine(record) {
    const parts = [];
    if (record.source.agent) parts.push(agentLabel(record.source.agent));
    parts.push(environmentLabel(record.source.environment));
    if (record.source.process) parts.push(record.source.process);
    const cell = el('td');
    cell.colSpan = 6;
    const agent = record.source.agent ? el('span', `sec-agent ${record.source.agent}`) : null;
    if (agent) cell.append(agent);
    cell.append(parts.join(' · '), ' · ', reasonText(record));
    if (record.handoff) cell.append(` · ${record.handoff === 'browser' ? t('Handed to the system browser. What it loads is outside Worktabs.') : t('Handed to another app by its scheme. What it opens is outside Worktabs.')}`);
    if (record.unresolved && record.outcome !== 'handoff') cell.title = t('Chromium resolved the name itself, so address rules could not apply');
    if (record.violation) cell.append(el('span', 'sec-violation', ` · ${violationText(record)}`));
    // A link handed to another app keeps only its scheme, which no rule can name.
    if (record.outcome !== 'pending' && record.host !== null) cell.append(ruleButton(record));
    return cell;
  }

  function renderFeed(rows) {
    const body = $('sec-feed-body');
    body.replaceChildren();
    if (!rows.length) {
      const row = el('tr');
      const cell = el('td', 'sec-empty', state.live.size ? t('No connections match the filters.') : t('No outbound connections recorded yet.'));
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
      return;
    }
    for (const record of rows.slice(0, FEED_LIMIT)) {
      const tone = record.outcome === 'rejected' || record.outcome === 'error' ? ` t-${record.outcome}` : '';
      const top = el('tr', `sec-row${tone}`);
      const outcome = el('td');
      outcome.append(badge(record.outcome));
      const source = el('td');
      source.append(sourceNode(record));
      const transfer = el('td', 'r');
      transfer.append(transferNode(record));
      top.append(el('td', 'sec-time', clock.format(record.time)), source, el('td', 'sec-dest', model.destinationText(record)), outcome, transfer,
        el('td', 'r sec-time', durationText(record.duration)));
      const meta = el('tr', `sec-meta-row${tone}`);
      meta.append(metaLine(record));
      body.append(top, meta);
    }
  }

  // ---- Report ------------------------------------------------------------------------------------

  function renderReport() {
    const all = state.report.records;
    renderFilters(all);
    const shown = model.filterRecords(all, state.filters);
    const sum = model.totals(shown);
    $('sec-report-total').replaceChildren(tile(t('Connections'), whole.format(sum.total),
      state.report.loaded ? `${shortDay.format(state.report.since)} – ${shortDay.format(state.report.until)}` : ''));
    $('sec-report-outcomes').replaceChildren(...outcomeTiles(sum.counts, sum.final));
    $('sec-report-hosts').replaceChildren(tile(t('Destinations'), whole.format(sum.hosts), t('hosts')));
    $('sec-report-transfer').replaceChildren(...transferTiles(sum));
    const charts = model.charts(shown, { since: state.report.since, until: state.report.until });
    drawBars($('sec-daily'), charts.days, (item) => shortDay.format(item.day), t('Connections per day'));
    drawBars($('sec-hourly'), charts.hours, (item) => String(item.hour), t('Connections per hour of the day'));
    drawBars($('sec-weekly'), charts.weekdays, (item) => weekdayName.format(new Date(2024, 0, 1 + item.weekday)), t('Connections per weekday'));
    drawHeatmap($('sec-heatmap'), charts);
    drawDonut(sum);
    drawBreakdowns(shown);
    drawTop(shown);
    drawTable(shown);
  }

  // A stacked bar per bucket, by outcome, with an accessible name per bar.
  function drawBars(host, items, label, title) {
    const width = 720, height = 170, left = 34, bottom = 18, top = 6;
    const { top: max, ticks } = model.axis(Math.max(0, ...items.map((item) => item.total)));
    const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': title });
    const plot = height - bottom - top;
    for (const tick of ticks) {
      const y = top + plot - (tick / max) * plot;
      chart.append(svg('line', { x1: left, x2: width, y1: y, y2: y, class: 'grid' }));
      const text = svg('text', { x: left - 6, y: y + 3, 'text-anchor': 'end' });
      text.textContent = whole.format(tick);
      chart.append(text);
    }
    const step = (width - left) / Math.max(1, items.length);
    const every = Math.ceil(items.length / 12);
    items.forEach((item, i) => {
      const x = left + i * step + step * 0.15;
      const group = svg('g', { tabindex: 0, role: 'img' });
      group.setAttribute('aria-label', `${label(item)}: ${model.OUTCOMES.map((outcome) => `${outcome.toUpperCase()} ${item[outcome]}`).join(', ')}`);
      let y = top + plot;
      for (const outcome of model.OUTCOMES) {
        if (!item[outcome]) continue;
        const h = (item[outcome] / max) * plot;
        y -= h;
        group.append(svg('rect', { x, y, width: step * 0.7, height: Math.max(h, 0.5), class: `sec-col ${outcome}` }));
      }
      const tip = svg('title');
      tip.textContent = group.getAttribute('aria-label');
      group.append(tip);
      chart.append(group);
      if (i % every === 0) {
        const text = svg('text', { x: x + step * 0.35, y: height - 4, 'text-anchor': 'middle' });
        text.textContent = label(item);
        chart.append(text);
      }
    });
    host.replaceChildren(chart);
  }

  function drawHeatmap(host, { heat, heatMax }) {
    const cell = 22, left = 30, top = 14;
    const chart = svg('svg', { viewBox: `0 0 ${left + 24 * cell} ${top + 7 * cell}`, role: 'img', 'aria-label': t('Connections by weekday and hour') });
    heat.forEach((row, weekday) => {
      const name = svg('text', { x: left - 6, y: top + weekday * cell + cell * 0.65, 'text-anchor': 'end' });
      name.textContent = weekdayName.format(new Date(2024, 0, 1 + weekday));
      chart.append(name);
      row.forEach((value, hour) => {
        const rect = svg('rect', { x: left + hour * cell + 1, y: top + weekday * cell + 1, width: cell - 2, height: cell - 2, rx: 2, class: 'sec-heat' });
        rect.setAttribute('fill-opacity', String(heatMax ? 0.08 + 0.92 * (value / heatMax) : 0.08));
        const tip = svg('title');
        tip.textContent = `${name.textContent} ${hour}:00 · ${whole.format(value)}`;
        rect.append(tip);
        chart.append(rect);
      });
    });
    for (const hour of [0, 6, 12, 18]) {
      const text = svg('text', { x: left + hour * cell + cell / 2, y: 10, 'text-anchor': 'middle' });
      text.textContent = String(hour);
      chart.append(text);
    }
    host.replaceChildren(chart);
  }

  // The share of each final outcome. Handoffs are counted beside it: their end is not known.
  function drawDonut(sum) {
    const chart = svg('svg', { viewBox: '0 0 120 120', role: 'img', 'aria-label': t('Outcomes') });
    const r = 46, length = 2 * Math.PI * r;
    let offset = 0;
    chart.append(svg('circle', { cx: 60, cy: 60, r, class: 'sec-ring' }));
    for (const outcome of model.OUTCOMES) {
      if (!sum.final || !sum.counts[outcome]) continue;
      const part = (sum.counts[outcome] / sum.final) * length;
      chart.append(svg('circle', { cx: 60, cy: 60, r, class: `sec-arc ${outcome}`, 'stroke-dasharray': `${part} ${length - part}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 60 60)' }));
      offset += part;
    }
    const total = svg('text', { x: 60, y: 62, 'text-anchor': 'middle', class: 'sec-total' });
    total.textContent = whole.format(sum.final);
    chart.append(total);
    const list = el('ul', 'sec-legend');
    for (const outcome of model.OUTCOMES) {
      const item = el('li', outcome);
      item.append(el('span', null, outcome.toUpperCase()), el('b', null, sum.final ? percent.format(sum.counts[outcome] / sum.final) : '—'));
      list.append(item);
    }
    const handoff = el('li', 'handoff');
    handoff.append(el('span', null, t('HANDOFF (apart)')), el('b', null, whole.format(sum.counts.handoff)));
    list.append(handoff);
    $('sec-donut').replaceChildren(chart, list);
  }

  function barList(items, label, className) {
    const list = el('ul', 'sec-bars');
    const max = Math.max(1, ...items.map((item) => item.total));
    for (const item of items) {
      const row = el('li');
      const name = el('span', item.name === 'unknown' ? 'sec-unknown' : '', label(item.name));
      const track = el('i');
      const fill = el('s', className(item.name));
      fill.style.width = `${(item.total / max) * 100}%`;
      track.append(fill);
      row.append(name, track, el('b', null, whole.format(item.total)));
      list.append(row);
    }
    return list;
  }

  function drawBreakdowns(records) {
    const { agents, environments } = model.breakdowns(records);
    $('sec-agents').replaceChildren(barList(agents, agentLabel, (name) => `agent ${name === model.NONE ? 'none' : name}`));
    $('sec-environments').replaceChildren(barList(environments, environmentLabel, () => 'neutral'));
  }

  function drawTop(records) {
    const top = model.topDestinations(records, 10);
    $('sec-top-count').textContent = t('{shown} of {count} destinations', { shown: top.items.length, count: top.count });
    const list = $('sec-top');
    list.replaceChildren();
    const max = Math.max(1, ...top.items.map((item) => item.total));
    for (const item of top.items) {
      const row = el('li');
      const name = el('span', 'sec-dest', item.host);
      if (item.sources.length) name.append(el('em', null, item.sources.map((value) => basename(value)).join(' · ')));
      const stack = el('span', 'sec-stack');
      stack.style.width = `${(item.total / max) * 100}%`;
      for (const outcome of [...model.OUTCOMES, 'handoff']) {
        if (!item[outcome]) continue;
        const part = el('s', outcome);
        part.style.flex = String(item[outcome]);
        stack.append(part);
      }
      const stats = el('span', 'sec-stats', whole.format(item.total));
      if (item.measured) stats.append(` · ↑${model.formatBytes(item.up).value} ${model.formatBytes(item.up).unit} ↓${model.formatBytes(item.down).value} ${model.formatBytes(item.down).unit}`);
      row.append(name, stats, stack);
      list.append(row);
    }
    if (!top.items.length) list.append(el('li', 'sec-empty', t('No connections in this period.')));
  }

  function drawTable(records) {
    const page = model.tablePage(records, state.sort, state.page, PAGE_SIZE);
    state.page = page.page;
    $('sec-page-info').textContent = page.total
      ? t('{from}–{to} of {total} · page {page} of {pages}', { from: page.from, to: page.from + page.rows.length - 1, total: whole.format(page.total), page: page.page + 1, pages: page.pages })
      : '';
    /** @type {HTMLButtonElement} */ ($('sec-page-prev')).disabled = page.page === 0;
    /** @type {HTMLButtonElement} */ ($('sec-page-next')).disabled = page.page >= page.pages - 1;
    for (const head of /** @type {NodeListOf<HTMLElement>} */ ($('sec-table').querySelectorAll('th[data-sort]'))) {
      head.setAttribute('aria-sort', head.dataset.sort === state.sort.key ? (state.sort.descending ? 'descending' : 'ascending') : 'none');
    }
    const body = $('sec-table-body');
    body.replaceChildren();
    for (const record of page.rows) {
      const tone = record.outcome === 'rejected' || record.outcome === 'error' ? `t-${record.outcome}` : '';
      const row = el('tr', tone);
      const source = el('td');
      source.append(sourceNode(record));
      const outcome = el('td');
      outcome.append(badge(record.outcome));
      const why = el('td', 'sec-why');
      why.append(record.rule ? el('span', 'sec-rule', record.rule) : '', record.rule ? ' · ' : '', record.reason);
      if (record.violation) why.append(el('span', 'sec-violation', ` · ${record.violation.rule || record.violation.reason}`));
      const actions = el('td');
      if (record.outcome !== 'pending' && record.host !== null) actions.append(ruleButton(record));
      row.append(el('td', 'sec-time', dayAndTime.format(record.time)), source, el('td', null, agentLabel(record.source.agent)),
        el('td', null, environmentLabel(record.source.environment)), el('td', null, record.source.process || '—'),
        el('td', 'sec-dest', model.destinationText(record)), outcome, why,
        el('td', 'r', model.formatBytes(record.bytesUp) ? Object.values(model.formatBytes(record.bytesUp)).join(' ') : '—'),
        el('td', 'r', model.formatBytes(record.bytesDown) ? Object.values(model.formatBytes(record.bytesDown)).join(' ') : '—'), actions);
      body.append(row);
    }
    if (!page.rows.length) {
      const row = el('tr');
      const cell = el('td', 'sec-empty', t('No connections in this period.'));
      cell.colSpan = 11;
      row.append(cell);
      body.append(row);
    }
  }

  // ---- The rule dialog ---------------------------------------------------------------------------

  async function openDialog(ref, action) {
    const draft = await host.securityDraft(ref).catch(() => null);
    if (!draft || draft.error) return;
    const choice = { action, host: 'exact', protocol: 'this', port: 'this', scope: draft.options.scopes[0], internal: false };
    state.dialog = { ref, draft, choice, preview: null, saving: false, opener: document.activeElement };
    $('sec-dialog').hidden = false;
    await previewDialog();
    const first = $('sec-dialog').querySelector('button');
    if (first) first.focus();
  }

  async function previewDialog() {
    const dialog = state.dialog;
    if (!dialog) return;
    const preview = await host.securityPreview(dialog.ref, dialog.choice).catch((error) => ({ error: String(error && error.message || error) }));
    if (state.dialog !== dialog) return;
    dialog.preview = preview;
    renderDialog();
  }

  function segment(name, key, options) {
    const group = el('div', 'sec-seg');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', name);
    for (const [value, label] of options) {
      const node = button(label, '', () => {
        state.dialog.choice = { ...state.dialog.choice, [key]: value };
        previewDialog();
      });
      node.setAttribute('aria-pressed', String(state.dialog.choice[key] === value));
      group.append(node);
    }
    return group;
  }

  function noteText(note) {
    switch (note.code) {
      case 'overrides': return t('It is narrower than the rule {rule}, so it decides this connection instead.', { rule: note.rule });
      case 'still-decided': return t('The rule {rule} still decides this connection, so this rule changes nothing here.', { rule: note.rule || '' });
      case 'future-only': return t('It applies to connections from now on. Nothing is sent again: retry what failed yourself.');
      case 'public-only': return t('In Strict and Offline it opens public addresses only.');
      case 'internal-needed': return t('This name led to an internal address. Turn on “Internal addresses too” to allow that.');
      case 'offline-public': return t('Offline ignores allow rules for public destinations, so this rule opens nothing there.');
      case 'monitor': return t('The mode here is Monitor, which blocks nothing. The rule takes effect in Standard, Strict and Offline.');
      default: return note.code;
    }
  }

  function renderDialog() {
    const dialog = state.dialog;
    const box = $('sec-dialog-body');
    box.replaceChildren();
    if (!dialog) return;
    const { draft, choice, preview } = dialog;
    const from = draft.from;
    $('sec-dialog-title').textContent = dialog.ref.prompt ? t('Allow with a scope') : t('Make a rule');
    $('sec-dialog-from').textContent = t('From {destination}', { destination: `${from.protocol}://${from.host}:${from.port}` });
    const grid = el('div', 'sec-dialog-grid');
    const rows = [
      [t('Action'), 'action', [['allow', t('Allow')], ['deny', t('Deny')]]],
      [t('Destination'), 'host', [['exact', from.host], ...(draft.options.domain ? [['domain', `*.${draft.options.domain}`]] : [])]],
      [t('Protocol'), 'protocol', [['this', from.protocol], ['all', t('All')]]],
      [t('Port'), 'port', [['this', String(from.port)], ['all', t('All')]]],
      [t('Scope'), 'scope', draft.options.scopes.map((scope) => [scope, scope === 'worktree' ? t('Worktree: {name}', { name: basename(from.source.worktree) })
        : scope === 'repository' ? t('Repository: {name}', { name: basename(from.source.repository) }) : t('Whole app')])],
    ];
    if (dialog.ref.prompt) rows.shift();
    for (const [label, key, options] of rows) {
      grid.append(el('span', null, label));
      grid.append(segment(label, key, options));
    }
    if (draft.options.internal && choice.action === 'allow') {
      grid.append(el('span'));
      const label = el('label', 'sec-check');
      const box2 = /** @type {HTMLInputElement} */ (el('input'));
      box2.type = 'checkbox';
      box2.checked = Boolean(choice.internal);
      box2.addEventListener('change', () => {
        state.dialog.choice = { ...state.dialog.choice, internal: box2.checked };
        previewDialog();
      });
      label.append(box2, t('Internal addresses too'));
      grid.append(label);
    }
    box.append(grid);
    const view = el('div', 'sec-preview');
    if (preview && preview.error) {
      // The main process words its errors in the UI language.
      view.append(el('p', 'sec-error', preview.error));
    } else if (preview) {
      view.append(el('small', null, t('The rule to save')));
      const rule = preview.rule;
      const target = rule.host || rule.cidr;
      const scope = rule.worktree ? t('worktree {name}', { name: basename(rule.worktree) }) : rule.repository ? t('repository {name}', { name: basename(rule.repository) }) : t('whole app');
      view.append(el('code', rule.action, `${rule.action} · ${(rule.protocols || ['*']).join(',')}://${target}:${(rule.ports || ['*']).join(',')} · ${scope}`));
      const notes = el('ul');
      for (const note of preview.notes) notes.append(el('li', null, noteText(note)));
      view.append(notes);
    }
    box.append(view);
    const save = /** @type {HTMLButtonElement} */ ($('sec-dialog-save'));
    save.disabled = !preview || Boolean(preview.error) || dialog.saving;
    save.textContent = dialog.ref.prompt ? t('Save the rule and allow') : t('Save the rule');
  }

  async function saveDialog() {
    const dialog = state.dialog;
    if (!dialog || dialog.saving) return;
    dialog.saving = true;
    renderDialog();
    const result = await host.securitySave(dialog.ref, dialog.choice).catch((error) => ({ error: String(error && error.message || error) }));
    if (state.dialog !== dialog) return;
    if (result && result.error) {
      dialog.saving = false;
      dialog.preview = { error: result.error };
      renderDialog();
      return;
    }
    closeDialog();
  }

  function closeDialog() {
    const dialog = state.dialog;
    state.dialog = null;
    $('sec-dialog').hidden = true;
    if (dialog && dialog.opener && typeof dialog.opener.focus === 'function') dialog.opener.focus();
  }

  // ---- Wiring --------------------------------------------------------------------------------------

  function render() {
    if (!state.visible) return;
    renderHeader();
    renderCoverage();
    if (state.tab === 'live') renderLive();
    else renderReport();
  }

  async function selectTab(tab) {
    if (tab === state.tab) return;
    state.tab = tab;
    if (tab === 'report') {
      renderHeader();
      await loadReport();
    }
    render();
  }

  const tabs = $('sec-tabs');
  for (const tab of tabs.querySelectorAll('button')) tab.addEventListener('click', () => selectTab(tab.value));
  // Arrow keys move between the two tabs, as a tab list does.
  tabs.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = state.tab === 'live' ? 'report' : 'live';
    selectTab(next).then(() => /** @type {HTMLButtonElement} */ (tabs.querySelector(`button[value="${next}"]`)).focus());
  });
  for (const key of ['repository', 'worktree', 'agent', 'environment']) {
    $(`sec-filter-${key}`).addEventListener('change', (event) => {
      state.filters = { ...state.filters, [key]: /** @type {HTMLInputElement} */ (event.target).value };
      state.page = 0;
      render();
    });
  }
  $('sec-filter-destination').addEventListener('input', (event) => {
    state.filters = { ...state.filters, destination: /** @type {HTMLInputElement} */ (event.target).value };
    state.page = 0;
    soon();
  });
  for (const input of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('.sec-search'))) {
    input.addEventListener('input', (event) => {
      state.filters = { ...state.filters, search: /** @type {HTMLInputElement} */ (event.target).value };
      for (const other of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('.sec-search'))) if (other !== event.target) other.value = /** @type {HTMLInputElement} */ (event.target).value;
      state.page = 0;
      soon();
    });
  }
  for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.sec-chips button'))) {
    chip.addEventListener('click', () => {
      const on = state.filters.outcomes.includes(chip.value);
      state.filters = { ...state.filters, outcomes: on ? state.filters.outcomes.filter((value) => value !== chip.value) : [...state.filters.outcomes, chip.value] };
      state.page = 0;
      render();
    });
  }
  $('sec-filter-reset').addEventListener('click', () => {
    state.filters = model.defaultFilters();
    for (const input of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('.sec-search'))) input.value = '';
    /** @type {HTMLInputElement} */ ($('sec-filter-destination')).value = '';
    render();
  });
  $('sec-beacon').addEventListener('click', async () => {
    state.paused = !state.paused;
    // Resuming reads again what happened while paused.
    if (!state.paused) await load();
    render();
  });
  $('sec-clear-feed').addEventListener('click', () => {
    state.live.clear();
    render();
  });
  $('sec-clear-history').addEventListener('click', () => host.securityClearHistory());
  for (const period of $('sec-period').querySelectorAll('button')) {
    period.addEventListener('click', async () => {
      state.report.period = period.value;
      for (const other of $('sec-period').querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === period));
      await loadReport();
      render();
    });
  }
  for (const head of /** @type {NodeListOf<HTMLElement>} */ ($('sec-table').querySelectorAll('th[data-sort]'))) {
    const sortButton = head.querySelector('button');
    (sortButton || head).addEventListener('click', () => {
      const key = head.dataset.sort;
      state.sort = { key, descending: state.sort.key === key ? !state.sort.descending : key === 'time' };
      render();
    });
  }
  $('sec-page-prev').addEventListener('click', () => { state.page--; render(); });
  $('sec-page-next').addEventListener('click', () => { state.page++; render(); });
  $('sec-dialog-save').addEventListener('click', saveDialog);
  $('sec-dialog-cancel').addEventListener('click', closeDialog);
  $('sec-dialog').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // The view's own Escape (closing the view) must not run while the dialog is open.
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    }
  });
  host.onSecurity(onEvent);

  // The countdown of the approvals and the open connections' elapsed time.
  function tick() {
    tickTimer = null;
    if (!state.visible) return;
    if (state.tab === 'live') {
      renderPromptTimers();
      if (state.open.size) renderActive(model.filterRecords([...state.open.values()], state.filters));
    }
    tickTimer = schedule(tick, 1000);
  }

  /** @param {boolean} on */
  function show(on) {
    const was = state.visible;
    state.visible = on;
    $('security-view').hidden = !on;
    if (on && !was) {
      load();
      if (!tickTimer) tickTimer = schedule(tick, 1000);
    }
    if (!on && state.dialog) closeDialog();
  }

  // The Security button's count follows the approvals even while the view is closed.
  host.onSecurity((type, data) => {
    if (type !== 'prompts' || state.visible) return;
    state.prompts = data;
    const nav = $('security-pending');
    nav.hidden = !data.length;
    nav.textContent = String(data.length);
  });

  return { show, state, render, onEvent };
}

if (typeof module === 'object') module.exports = { createSecurityView };
