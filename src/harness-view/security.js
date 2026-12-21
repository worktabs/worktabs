// The Security view: outbound connections as they happen (the Live tab) and over a period (the
// Report tab), laid in the tab area like the Dashboard, in the colors of the VS Code theme
// (security.css). What it shows comes from the main process (src/network/security-feed.js): the
// decisions kept in memory, the connections the core relays that have not ended, and the history
// kept on this machine (src/network/history.js). The counting is in security-model.js. The two
// tabs share one set of filters. Approvals and rules made from a row come later (#372); a
// connection the core holds for an answer is only shown as PENDING here.

/**
 * @param {{ host: any, schedule?: (fn: () => void, ms: number) => any, now?: () => number }} options
 */
function createSecurityView({ host, schedule = (fn, ms) => setTimeout(fn, ms), now = () => Date.now() }) {
  const model = securityModel;
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  // As many rows as activity.js keeps; the feed draws the newest of them.
  const KEPT = 1000;
  const DRAWN = 200;
  // The Report's detail table, a page at a time.
  const PAGE_SIZE = 100;
  // As many records as the history keeps (src/network/history.js).
  const HISTORY_LIMIT = 20000;
  const SVG = 'http://www.w3.org/2000/svg';
  const whole = new Intl.NumberFormat(pageLanguage, { maximumFractionDigits: 0 });
  const percent = new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 1 });
  const clock = new Intl.DateTimeFormat(pageLanguage, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const dayAndTime = new Intl.DateTimeFormat(pageLanguage, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const shortDay = new Intl.DateTimeFormat(pageLanguage, { month: 'numeric', day: 'numeric' });
  const weekdayName = new Intl.DateTimeFormat(pageLanguage, { weekday: 'short' });
  // 1 January 2024 was a Monday: the charts' weeks start there.
  const weekday = (/** @type {number} */ index) => weekdayName.format(new Date(2024, 0, 1 + index));

  const state = {
    visible: false, paused: false,
    /** @type {'live' | 'report'} */
    tab: 'live',
    // The view's filters, not the tab's: the tiles and the rows of every tab follow them.
    filters: model.defaultFilters(),
    /** @type {Map<number, any>} the feed, oldest first, by the activity event's number */
    rows: new Map(),
    /** @type {any[]} rows that came while paused */
    held: [],
    /** @type {any[]} connections not ended yet */
    open: [],
    core: { state: 'off' },
    // The newest row the page has, and the newest one cleared: a snapshot read again adds nothing
    // twice and brings nothing cleared back.
    last: 0, cleared: 0,
    // The Report: the history of a period, read when the tab opens or the period changes, and
    // what the history adds while it is shown.
    report: { period: '7d', /** @type {any[]} */ records: [], since: 0, until: 0, loaded: false, failed: false },
    sort: { key: 'time', descending: true },
    page: 0,
  };
  // The newest read of the history: an older one that answers late is dropped.
  let reportRead = 0;
  // What the history added or cleared while a read was on its way: the read may not have it.
  /** @type {any[] | null} null when no read is on its way */
  let arrived = null;
  let clearedWhileReading = false;
  let renderTimer = null;
  let tickTimer = null;

  // ---- Small DOM helpers -----------------------------------------------------------------------

  /**
   * @param {string} tag
   * @param {string | null} [className]
   * @param {unknown} [text]
   */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /**
   * @param {string} tag
   * @param {Record<string, string | number>} [attributes]
   */
  function svg(tag, attributes = {}) {
    const node = /** @type {SVGElement} */ (document.createElementNS(SVG, tag));
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    return node;
  }

  const basename = (/** @type {unknown} */ value) => String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(value || '');

  /** @param {string} environment */
  function environmentLabel(environment) {
    if (environment === 'windows') return 'Windows';
    if (environment === 'macos') return 'macOS';
    if (environment === 'linux') return 'Linux';
    if (environment.startsWith('wsl:')) return t('WSL · {distro}', { distro: environment.slice(4) });
    if (environment.startsWith('ssh:')) return t('SSH · {host}', { host: environment.slice(4) });
    return environment === model.NONE ? t('None') : environment;
  }

  /** @param {string} agent */
  function agentLabel(agent) {
    if (agent === 'claude') return 'Claude';
    if (agent === 'codex') return 'Codex';
    return t('Not known');
  }

  /** @param {string} key @param {string} value */
  const optionLabel = (key, value) => value === model.NONE ? (key === 'agent' ? t('Not known') : t('None'))
    : key === 'environment' ? environmentLabel(value) : key === 'agent' ? agentLabel(value) : basename(value);

  /**
   * The source of a connection: its repository and worktree, Worktabs itself (shared by every
   * worktree), or a source Worktabs could not tell. The last two are labelled as such.
   * @param {{ source: any }} row
   */
  function sourceNode(row) {
    const node = el('span', 'sec-source');
    if (row.source.kind === 'unknown') {
      const tag = el('span', 'sec-tag', t('Unknown source'));
      tag.title = t('Worktabs could not tell which tab or page sent it. It gets only the app’s rules.');
      node.append(tag);
    } else if (row.source.kind === 'app') {
      const tag = el('span', 'sec-tag', t('Shared'));
      tag.title = t('Worktabs itself, for every worktree: its pages, update checks and downloads.');
      node.append(el('b', null, 'Worktabs'), ' ', tag);
    } else {
      if (row.source.repository && row.source.repository !== row.source.worktree) node.append(el('span', 'sec-repo', basename(row.source.repository)), ' / ');
      node.append(el('b', null, basename(row.source.worktree || row.source.repository)));
    }
    return node;
  }

  /** @param {string} reason @param {string | null} rule */
  function reasonText(reason, rule) {
    switch (reason) {
      case 'rule-allow': return t('Allowed by the rule {rule}', { rule: rule || '' });
      case 'rule-deny': return t('Denied by the rule {rule}', { rule: rule || '' });
      case 'default-allow': return t('No rule names it, and new destinations are allowed');
      case 'approval': return t('Allowed once by you');
      case 'not-allowed': return t('No rule allows it');
      case 'internal-address': return t('An internal address, which only a rule that names it opens');
      case 'offline': return t('Offline keeps traffic on this machine and the local network');
      case 'unknown-source': return t('From an unknown source, which gets only the app’s rules');
      case 'policy-unavailable': return t('The rules file waits for your review, so only local services are allowed');
      case 'upstream-proxy': return t('Through your upstream proxy');
      case 'proxy-target-unknown': return t('Through your upstream proxy, without seeing the final destination');
      case 'invalid-request': return t('A request the rules cannot read');
      case 'local-service': return t('A local service of the tab');
      default: return reason;
    }
  }

  // The core's reason code for how a connection ended, in words where it helps; the code itself
  // stays beside it for searching and reports.
  /** @param {string} code */
  function resultText(code) {
    switch (code) {
      case 'token_missing': case 'token_invalid': return t('Came without its tab’s proxy token');
      case 'policy_denied': return t('Refused by the rules');
      case 'policy_changed': return t('Closed when the rules changed');
      case 'client_reset': return t('Closed by the program');
      case 'upstream_reset': return t('Closed by the other side');
      case 'idle_timeout': return t('Closed after a long idle time');
      case 'dns_error': case 'dns_timeout': return t('The name could not be resolved');
      case 'connect_error': case 'connect_timeout': return t('Could not connect');
      case 'upstream_proxy_error': case 'upstream_auth_failed': case 'upstream_auth_unsupported': return t('Your upstream proxy refused it');
      default: return '';
    }
  }

  /**
   * The second line of a row: who, where it runs, how it was decided and how it ended.
   * @param {any} row
   */
  function detailParts(row) {
    /** @type {(string | Node)[]} */
    const parts = [];
    if (row.source.agent) {
      const agent = el('span', `sec-agent ${row.source.agent}`, agentLabel(row.source.agent));
      parts.push(agent);
    }
    parts.push(environmentLabel(row.source.environment));
    if (row.source.process) parts.push(row.source.process);
    if (row.reason === 'monitor' && row.matched) {
      // Recorded, not acted on: Monitor blocks nothing, and a path that only observes cannot.
      parts.push(row.mode === 'monitor' ? t('Monitor: recorded, nothing blocked') : t('Recorded only: this path cannot block'));
      const what = reasonText(row.matched.reason, row.matched.rule);
      parts.push(row.matched.action === 'deny' ? el('span', 'sec-violation', t('The rules would deny it: {reason}', { reason: what })) : what);
    } else {
      parts.push(reasonText(row.reason, row.rule));
    }
    if (row.prompt === 'unavailable') parts.push(t('It would ask, but there is no place to answer yet, so it was denied'));
    if (row.result) {
      const result = el('span');
      const text = resultText(row.result);
      result.append(text ? `${text} ` : '', el('code', 'sec-code', row.result));
      parts.push(result);
    }
    if (row.handoff === 'browser') parts.push(t('Handed to the system browser. What it loads is outside Worktabs.'));
    else if (row.handoff === 'app') parts.push(t('Handed to another app by its scheme. What it opens is outside Worktabs.'));
    else if (row.via === 'upstream-proxy') parts.push(t('Through your upstream proxy. What it connects to is outside Worktabs.'));
    return parts;
  }

  /** @param {string} outcome */
  function badge(outcome) {
    return el('span', `sec-badge ${outcome}`, outcome.toUpperCase());
  }

  /** @param {number} value @param {string} className @param {string} [suffix] */
  function bytesNode(value, className, suffix = '') {
    const bytes = /** @type {{ value: string, unit: string }} */ (model.formatBytes(value));
    const node = el('span', className);
    node.append(bytes.value, el('small', null, ` ${bytes.unit}${suffix}`));
    return node;
  }

  /** @param {any} row */
  function transferNode(row) {
    if (row.bytesUp === null && row.bytesDown === null) {
      // Electron does not report bytes: say so, rather than show 0 B.
      return row.outcome === 'rejected' ? el('span', 'sec-na', '—') : el('span', 'sec-na', t('Not measured'));
    }
    const node = el('span', 'sec-transfer');
    node.append('↑', bytesNode(row.bytesUp || 0, 'up'), ' ↓', bytesNode(row.bytesDown || 0, 'dl'));
    return node;
  }

  // ---- Loading -----------------------------------------------------------------------------------

  /** @param {any[]} records newer than every row kept */
  function keep(records) {
    for (const row of records) if (row.id > state.cleared) state.rows.set(row.id, row);
    while (state.rows.size > KEPT) state.rows.delete(/** @type {number} */ (state.rows.keys().next().value));
  }

  /** @param {any[]} records */
  function addRows(records) {
    const fresh = records.filter((row) => row.id > state.last);
    for (const row of fresh) state.last = Math.max(state.last, row.id);
    keep(fresh);
  }

  async function load() {
    const data = host.securityGet ? await host.securityGet().catch(() => null) : null;
    if (!data) return;
    // A snapshot replaces what the page had: nothing it held is counted twice.
    state.rows.clear();
    state.held = [];
    state.last = 0;
    addRows(data.records || []);
    state.open = data.open || [];
    state.core = data.core || { state: 'off' };
    if (state.tab === 'report') await loadReport();
    render();
  }

  // Reads the history of the period chosen, up to now.
  async function loadReport() {
    const read = ++reportRead;
    arrived = [];
    clearedWhileReading = false;
    const until = now();
    const since = model.periodStart(state.report.period, until);
    const records = host.securityHistory ? await host.securityHistory({ since, until }).catch(() => null) : null;
    if (read !== reportRead) return;
    const failed = !Array.isArray(records);
    state.report = { ...state.report, records: failed || clearedWhileReading ? [] : records, since, until, loaded: true, failed };
    state.page = 0;
    const later = arrived;
    arrived = null;
    if (!failed) addHistory(later);
  }

  /**
   * Adds what the history recorded since the period was read. The history numbers records in
   * order, so one the page already has is not added again; it keeps as many as the history does.
   * @param {any[]} records
   */
  function addHistory(records) {
    const last = state.report.records.reduce((max, row) => Math.max(max, row.id), 0);
    const added = records.filter((row) => row.id > last);
    if (added.length) state.report.records = [...state.report.records, ...added].slice(-HISTORY_LIMIT);
    advanceReport();
  }

  /** @param {string} type @param {any} data */
  function onEvent(type, data) {
    if (type !== 'update' || !data) return;
    if (state.paused) {
      const records = (data.records || []).filter((/** @type {any} */ row) => row.id > state.last);
      for (const row of records) state.last = Math.max(state.last, row.id);
      state.held = [...state.held, ...records].slice(-KEPT);
    } else {
      addRows(data.records || []);
    }
    if (data.open) state.open = data.open;
    if (data.core) state.core = data.core;
    if (data.historyCleared) {
      state.report.records = [];
      if (arrived) {
        arrived = [];
        clearedWhileReading = true;
      }
    }
    // The period runs up to now: what the history adds joins it, also while it is being read.
    if (data.history && arrived) arrived.push(...data.history);
    else if (data.history && state.report.loaded) addHistory(data.history);
    soon();
  }

  // Moves the period up to now: its start follows its end, and records before it leave.
  function advanceReport() {
    const until = now();
    const since = model.periodStart(state.report.period, until);
    if (since > state.report.since) state.report.records = state.report.records.filter((row) => row.time >= since);
    state.report = { ...state.report, since: Math.max(since, state.report.since), until: Math.max(until, state.report.until) };
  }

  function soon() {
    if (!state.visible || renderTimer) return;
    renderTimer = schedule(() => {
      renderTimer = null;
      render();
    }, 120);
  }

  // ---- Header and filters ------------------------------------------------------------------------

  function renderHeader() {
    const report = state.tab === 'report';
    for (const tab of /** @type {NodeListOf<HTMLButtonElement>} */ ($('sec-tabs').querySelectorAll('button'))) {
      const selected = tab.value === state.tab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    $('sec-live').hidden = report;
    $('sec-report').hidden = !report;
    $('sec-live-actions').hidden = report;
    $('sec-report-actions').hidden = !report;
    if (report) {
      $('sec-report-range').textContent = state.report.loaded ? `${shortDay.format(state.report.since)} – ${shortDay.format(state.report.until)}` : '—';
      $('sec-report-records').textContent = state.report.loaded ? whole.format(state.report.records.length) : '—';
    }
    const beacon = $('sec-beacon');
    beacon.textContent = state.paused ? 'PAUSED' : 'LIVE';
    beacon.classList.toggle('paused', state.paused);
    beacon.setAttribute('aria-pressed', String(state.paused));
    beacon.title = state.paused ? t('Paused: click to resume the live feed') : t('Live: click to pause the live feed');
    const recording = state.core.state;
    const chip = $('sec-recording');
    chip.dataset.state = recording;
    $('sec-recording-state').textContent = recording === 'active' ? t('On')
      : recording === 'idle' ? t('On, no tab recorded yet') : recording === 'interrupted' ? t('Interrupted') : t('Off');
    $('sec-recording-detail').textContent = recording === 'active' ? t('Proxy-aware tools in local tabs are recorded. Nothing is blocked.')
      : recording === 'idle' ? t('Local tabs started from now on are recorded.')
        : recording === 'interrupted' ? t('The core stopped. Worktabs is starting it again; transfer and rates are unavailable until then.')
          : t('Only Worktabs’ own requests are shown. To see what tabs connect to, turn on Outbound recording (preview) in Worktabs settings > Network.');
  }

  // The choices each select was last built with: a select is built again only when they change,
  // so new rows never close or reset one a keyboard user has open.
  /** @type {Record<string, string>} */
  const built = {};

  // The source selects offer what the other filters leave, with "All" first.
  /** @param {any[]} items */
  function renderFilters(items) {
    const options = model.filterOptions(items, state.filters);
    for (const key of model.SOURCE_KEYS) {
      const select = /** @type {HTMLSelectElement} */ ($(`sec-filter-${key}`));
      const choices = JSON.stringify(options[key]);
      if (built[key] === choices && select.value === state.filters[key]) continue;
      built[key] = choices;
      select.replaceChildren();
      const all = /** @type {HTMLOptionElement} */ (el('option', null, t('All')));
      all.value = '';
      select.append(all);
      for (const value of options[key]) {
        const option = /** @type {HTMLOptionElement} */ (el('option', null, optionLabel(key, value)));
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
    for (const period of /** @type {NodeListOf<HTMLButtonElement>} */ ($('sec-period').querySelectorAll('button'))) {
      period.setAttribute('aria-pressed', String(period.value === state.report.period));
    }
  }

  // ---- Live --------------------------------------------------------------------------------------

  /**
   * @param {string} label
   * @param {string | Node} value
   * @param {string} note
   * @param {string} [className]
   */
  function tile(label, value, note, className = '') {
    const node = el('div', `sec-tile ${className}`);
    node.append(el('small', null, label));
    const number = el('span', 'sec-num');
    number.append(value);
    node.append(number, el('em', null, note));
    return node;
  }

  /** @param {ReturnType<typeof model.totals>} sum */
  function activeTiles(sum) {
    // Rates come from the core's reports: without it running, there are none to show.
    const rated = state.core.state === 'active';
    const rate = (/** @type {number} */ value, /** @type {string} */ className) => rated ? bytesNode(value, className, '/s') : '—';
    const note = rated ? t('Now') : t('Not measured');
    return [
      tile(t('Active'), whole.format(sum.active), sum.pending ? t('{count} pending', { count: whole.format(sum.pending) }) : t('Open now')),
      tile(t('Upload rate'), rate(sum.upRate, 'up'), note, 'up'),
      tile(t('Download rate'), rate(sum.downRate, 'dl'), note, 'dl'),
    ];
  }

  /** @param {ReturnType<typeof model.totals>} sum */
  function outcomeTiles(sum) {
    const notes = { ok: t('Completed'), closed: t('Closed by either side'), rejected: t('Refused'), error: t('Failed'), handoff: t('Handed to another app') };
    return model.FEED_OUTCOMES.map((outcome) => tile(outcome.toUpperCase(), whole.format(sum.counts[outcome]), notes[outcome], `o ${outcome}`));
  }

  /** @param {ReturnType<typeof model.totals>} sum */
  function transferTiles(sum) {
    // Electron does not report the bytes of a request: with nothing measured, 0 B would read as
    // nothing sent.
    if (!sum.measured && sum.unmeasured) {
      const note = t('Not measured for these connections');
      return [tile('UP', '—', note, 'o up'), tile('DOWN', '—', note, 'o dl')];
    }
    const note = sum.unmeasured ? t('{count} not measured', { count: whole.format(sum.unmeasured) }) : t('Sent');
    return [tile('UP', bytesNode(sum.up, 'up'), note, 'o up'), tile('DOWN', bytesNode(sum.down, 'dl'), sum.unmeasured ? note : t('Received'), 'o dl')];
  }

  function renderLive() {
    const rows = [...state.rows.values()];
    renderFilters([...rows, ...state.open]);
    const shown = model.filterRows(rows, state.filters);
    const open = model.filterOpen(state.open, state.filters);
    const sum = model.totals(shown, open);
    $('sec-live-active').replaceChildren(...activeTiles(sum));
    $('sec-live-outcomes').replaceChildren(...outcomeTiles(sum));
    $('sec-live-transfer').replaceChildren(...transferTiles(sum));
    renderActive(open);
    renderFeed(shown.reverse());
  }

  /** @param {any[]} open */
  function renderActive(open) {
    const list = $('sec-active-list');
    list.replaceChildren();
    if (!open.length) {
      list.append(el('li', 'sec-empty', state.core.state === 'off'
        ? t('Recording is off, so no tab’s connections are listed here.')
        : t('No open connections.')));
      return;
    }
    // Held connections first: they wait on someone. Then the longest open.
    const sorted = open.slice().sort((a, b) => Number(b.pending) - Number(a.pending) || a.since - b.since);
    for (const item of sorted) {
      const row = el('li', item.pending ? 'pending' : null);
      const destination = el('span', 'sec-dest');
      if (item.pending) destination.append(badge('pending'), ' ');
      destination.append(model.destinationText(item));
      if (item.upstream) destination.append(el('span', 'sec-proto', t('via your proxy')));
      row.append(destination, el('span', 'sec-elapsed', model.formatDuration(Math.max(0, now() - item.since))));
      const meta = el('span', 'sec-meta');
      meta.append(sourceNode(item), ` · ${environmentLabel(item.source.environment)}`);
      if (item.pending) meta.append(` · ${t('Held until it is answered')}`);
      const transfer = el('span', 'sec-transfer');
      transfer.append('↑', bytesNode(item.up, 'up'), ' ↓', bytesNode(item.down, 'dl'));
      row.append(meta, transfer);
      list.append(row);
    }
  }

  /** @param {any[]} rows newest first */
  function renderFeed(rows) {
    const body = $('sec-feed-body');
    body.replaceChildren();
    if (!rows.length) {
      const row = el('tr');
      const cell = /** @type {HTMLTableCellElement} */ (el('td', 'sec-empty', state.rows.size ? t('No connections match the filters.') : t('No outbound connections recorded yet.')));
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
      return;
    }
    for (const record of rows.slice(0, DRAWN)) {
      const tone = record.outcome === 'rejected' || record.outcome === 'error' ? ` t-${record.outcome}` : '';
      const top = el('tr', `sec-row${tone}`);
      const source = el('td');
      source.append(sourceNode(record));
      const destination = el('td', 'sec-dest');
      destination.append(model.destinationText(record));
      if (record.host !== null) destination.append(el('span', 'sec-proto', record.protocol));
      const outcome = el('td');
      outcome.append(badge(record.outcome));
      const transfer = el('td', 'r');
      transfer.append(transferNode(record));
      top.append(el('td', 'sec-time', clock.format(record.time)), source, destination, outcome, transfer,
        el('td', 'r sec-time', model.formatDuration(record.duration)));
      const meta = el('tr', `sec-meta-row${tone}`);
      const cell = /** @type {HTMLTableCellElement} */ (el('td'));
      cell.colSpan = 6;
      detailParts(record).forEach((part, index) => cell.append(index ? ' · ' : '', part));
      if (record.unresolved && !record.handoff) cell.title = t('The name was not resolved where it was decided, so address rules could not apply');
      meta.append(cell);
      body.append(top, meta);
    }
  }

  // ---- Report ------------------------------------------------------------------------------------

  function renderReport() {
    const all = state.report.records;
    renderFilters(all);
    const shown = model.filterRows(all, state.filters);
    const sum = model.reportTotals(shown);
    const share = (/** @type {number} */ value) => sum.total ? percent.format(value / sum.total) : '—';
    $('sec-report-total').replaceChildren(tile(t('Connections'), whole.format(sum.total),
      state.report.loaded ? `${shortDay.format(state.report.since)} – ${shortDay.format(state.report.until)}` : ''));
    $('sec-report-outcomes').replaceChildren(...model.FEED_OUTCOMES.map((outcome) =>
      tile(outcome.toUpperCase(), whole.format(sum.counts[outcome]), share(sum.counts[outcome]), `o ${outcome}`)));
    $('sec-report-hosts').replaceChildren(tile(t('Destinations'), whole.format(sum.hosts), t('hosts')));
    $('sec-report-transfer').replaceChildren(...transferTiles(sum));
    const charts = model.charts(shown, state.report);
    $('sec-daily-note').textContent = t('{count} days', { count: whole.format(charts.days.length) });
    drawBars($('sec-daily'), charts.days, (item) => shortDay.format(item.day), t('Connections per day'), 190);
    drawBars($('sec-hourly'), charts.hours, (item) => String(item.hour), t('By hour of the day'), 170, 3);
    drawBars($('sec-weekly'), charts.weekdays, (item) => weekday(item.weekday), t('By weekday'), 170);
    drawHeatmap($('sec-heatmap'), charts);
    drawDonut(sum);
    drawBreakdowns(shown);
    drawTop(shown);
    drawTable(shown);
  }

  // A chart is drawn at the width of its card, so its text keeps its size.
  const widthOf = (/** @type {HTMLElement} */ node) => Math.max(280, Math.round(node.clientWidth || 0) || 720);

  /**
   * A stacked bar per bucket, by final outcome. Each bar is named by its counts.
   * @template {{ ok: number, closed: number, rejected: number, error: number, total: number }} T
   * @param {HTMLElement} target
   * @param {T[]} items
   * @param {(item: T) => string} label
   * @param {string} title
   * @param {number} height
   * @param {number} [every] label every nth bar; by default as many as fit
   */
  function drawBars(target, items, label, title, height, every = 0) {
    const width = widthOf(target), left = 36, bottom = 20, top = 8;
    const { top: max, ticks } = model.axis(Math.max(0, ...items.map((item) => item.total)));
    const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': title });
    const plot = height - bottom - top;
    for (const tick of ticks) {
      const y = top + plot - (tick / max) * plot;
      chart.append(svg('line', { x1: left, x2: width, y1: y, y2: y, class: 'sec-grid-line' }));
      const text = svg('text', { x: left - 6, y: y + 3, 'text-anchor': 'end' });
      text.textContent = whole.format(tick);
      chart.append(text);
    }
    const step = (width - left) / Math.max(1, items.length);
    const gap = Math.min(step * 0.28, 14);
    const labelEvery = every || Math.max(1, Math.ceil(items.length / Math.max(1, Math.floor((width - left) / 48))));
    items.forEach((item, i) => {
      const x = left + i * step + gap / 2;
      const name = label(item);
      const counts = model.OUTCOMES.map((outcome) => `${outcome.toUpperCase()} ${whole.format(item[outcome])}`).join(', ');
      const group = svg('g', { tabindex: 0, role: 'img', 'aria-label': `${name}: ${counts}` });
      let y = top + plot;
      for (const outcome of model.OUTCOMES) {
        if (!item[outcome]) continue;
        const h = (item[outcome] / max) * plot;
        y -= h;
        group.append(svg('rect', { x, y, width: Math.max(1, step - gap), height: Math.max(h, 0.5), class: `sec-col ${outcome}` }));
      }
      const tip = svg('title');
      tip.textContent = `${name}: ${counts}`;
      group.append(tip);
      chart.append(group);
      if (i % labelEvery === 0) {
        const text = svg('text', { x: x + (step - gap) / 2, y: height - 5, 'text-anchor': 'middle' });
        text.textContent = name;
        chart.append(text);
      }
    });
    target.replaceChildren(chart);
  }

  /** @param {HTMLElement} target @param {ReturnType<typeof model.charts>} charts */
  function drawHeatmap(target, { heat, heatMax }) {
    const width = widthOf(target), left = 30, top = 14, rowHeight = 19;
    const cell = (width - left) / 24;
    const height = top + 7 * rowHeight;
    const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': t('Connections by weekday and hour') });
    heat.forEach((row, day) => {
      const name = svg('text', { x: left - 6, y: top + day * rowHeight + rowHeight * 0.68, 'text-anchor': 'end' });
      name.textContent = weekday(day);
      chart.append(name);
      row.forEach((value, hour) => {
        const rect = svg('rect', {
          x: left + hour * cell + 1, y: top + day * rowHeight + 1, width: Math.max(1, cell - 2), height: rowHeight - 2, rx: 2, class: 'sec-heat',
          'fill-opacity': heatMax ? 0.07 + 0.93 * (value / heatMax) : 0.07,
        });
        const tip = svg('title');
        tip.textContent = `${weekday(day)} ${hour}:00 · ${whole.format(value)}`;
        rect.append(tip);
        chart.append(rect);
      });
    });
    for (const hour of [0, 6, 12, 18]) {
      const text = svg('text', { x: left + hour * cell + cell / 2, y: 10, 'text-anchor': 'middle' });
      text.textContent = String(hour);
      chart.append(text);
    }
    target.replaceChildren(chart);
  }

  // The share of each final outcome. HANDOFF is counted beside it: how it ended is not known.
  /** @param {ReturnType<typeof model.reportTotals>} sum */
  function drawDonut(sum) {
    const chart = svg('svg', { viewBox: '0 0 120 120', width: 120, height: 120, role: 'img', 'aria-label': t('Outcomes') });
    const r = 46, length = 2 * Math.PI * r;
    let offset = 0;
    chart.append(svg('circle', { cx: 60, cy: 60, r, class: 'sec-ring' }));
    for (const outcome of model.OUTCOMES) {
      if (!sum.final || !sum.counts[outcome]) continue;
      const part = (sum.counts[outcome] / sum.final) * length;
      chart.append(svg('circle', {
        cx: 60, cy: 60, r, class: `sec-arc ${outcome}`, 'stroke-dasharray': `${part} ${length - part}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 60 60)',
      }));
      offset += part;
    }
    const total = svg('text', { x: 60, y: 62, 'text-anchor': 'middle', class: 'sec-total' });
    total.textContent = whole.format(sum.final);
    const unit = svg('text', { x: 60, y: 77, 'text-anchor': 'middle', class: 'sec-unit' });
    unit.textContent = t('connections');
    chart.append(total, unit);
    const list = el('ul', 'sec-legend');
    for (const outcome of model.OUTCOMES) {
      const item = el('li', outcome);
      item.append(el('span', null, outcome.toUpperCase()), el('b', null, sum.final ? percent.format(sum.counts[outcome] / sum.final) : '—'));
      list.append(item);
    }
    const handoff = el('li', 'handoff');
    handoff.title = t('Handed to another app, whose next step is outside Worktabs. Not in the shares.');
    handoff.append(el('span', null, t('HANDOFF (apart)')), el('b', null, whole.format(sum.counts.handoff)));
    list.append(handoff);
    $('sec-donut').replaceChildren(chart, list);
  }

  /**
   * @param {{ name: string, total: number }[]} items
   * @param {(name: string) => string} label
   * @param {(name: string) => string} className
   */
  function barList(items, label, className) {
    const list = el('ul', 'sec-bars');
    const max = Math.max(1, ...items.map((item) => item.total));
    for (const item of items) {
      const row = el('li');
      const name = el('span', item.name === model.NONE ? 'sec-na' : null, label(item.name));
      const track = el('i');
      const fill = el('s', className(item.name));
      fill.style.width = `${(item.total / max) * 100}%`;
      track.append(fill);
      row.append(name, track, el('b', null, whole.format(item.total)));
      list.append(row);
    }
    if (!items.length) list.append(el('li', 'sec-empty', reportEmpty()));
    return list;
  }

  /** @param {any[]} rows */
  function drawBreakdowns(rows) {
    const { agents, environments } = model.breakdowns(rows);
    $('sec-agents').replaceChildren(barList(agents, agentLabel, (name) => `agent ${name === model.NONE ? 'unknown' : name}`));
    $('sec-environments').replaceChildren(barList(environments, environmentLabel, () => 'neutral'));
  }

  /** @param {any[]} rows */
  function drawTop(rows) {
    const top = model.topDestinations(rows);
    $('sec-top-count').textContent = top.count ? t('{shown} of {count} destinations', { shown: whole.format(top.items.length), count: whole.format(top.count) }) : '';
    const list = $('sec-top');
    list.replaceChildren();
    const max = Math.max(1, ...top.items.map((item) => item.total));
    for (const item of top.items) {
      const row = el('li');
      const name = el('span', 'sec-dest');
      name.append(item.host);
      if (item.sources.length) {
        const who = item.sources.map((/** @type {string} */ value) => value === 'app' ? 'Worktabs' : value === 'unknown' ? t('Unknown source') : basename(value));
        name.append(el('em', null, who.join(' · ')));
      }
      const stats = el('span', 'sec-stats');
      stats.append(whole.format(item.total));
      // Electron reports no bytes: a destination only it reached says so, never 0 B.
      if (item.measured) stats.append(' · ↑', bytesNode(item.up, 'up'), ' ↓', bytesNode(item.down, 'dl'));
      else stats.append(' · ', el('span', 'sec-na', t('Not measured')));
      const stack = el('span', 'sec-stack');
      stack.style.width = `${(item.total / max) * 100}%`;
      stack.setAttribute('role', 'img');
      stack.setAttribute('aria-label', model.FEED_OUTCOMES.filter((outcome) => item[outcome]).map((outcome) => `${outcome.toUpperCase()} ${whole.format(item[outcome])}`).join(', '));
      for (const outcome of model.FEED_OUTCOMES) {
        if (!item[outcome]) continue;
        const part = el('s', outcome);
        part.style.flex = String(item[outcome]);
        stack.append(part);
      }
      row.append(name, stats, stack);
      list.append(row);
    }
    if (!top.items.length) list.append(el('li', 'sec-empty', reportEmpty()));
  }

  function reportEmpty() {
    if (state.report.failed) return t('The history could not be read.');
    return state.report.records.length ? t('No connections match the filters.') : t('No connections recorded in this period.');
  }

  /** @param {any} row */
  function reasonCell(row) {
    const cell = el('td', 'sec-why');
    // Where the rules only recorded (Monitor, or a path that cannot block), what they would have
    // done; a denial that would have applied is highlighted.
    const recorded = row.reason === 'monitor' && row.matched;
    const reason = recorded ? row.matched.reason : row.reason;
    const rule = recorded ? row.matched.rule : row.rule;
    const why = el('span', recorded && row.matched.action === 'deny' ? 'sec-violation' : null);
    why.append(el('code', null, reason));
    if (rule) why.append(' · ', rule);
    cell.append(why);
    if (row.result) cell.append(' · ', el('code', 'sec-code', row.result));
    // The words of the Live feed, on hover.
    cell.title = detailParts(row).map((part) => typeof part === 'string' ? part : part.textContent).join(' · ');
    return cell;
  }

  /** @param {any} row @param {number | null} value */
  function bytesCell(row, value) {
    const cell = el('td', 'r');
    if (row.bytesUp === null && row.bytesDown === null) {
      cell.append(el('span', 'sec-na', row.outcome === 'rejected' ? '—' : t('Not measured')));
    } else {
      const bytes = /** @type {{ value: string, unit: string }} */ (model.formatBytes(value || 0));
      cell.append(bytes.value, el('small', null, ` ${bytes.unit}`));
    }
    return cell;
  }

  /** @param {any[]} rows */
  function drawTable(rows) {
    const page = model.tablePage(rows, state.sort, state.page, PAGE_SIZE);
    state.page = page.page;
    $('sec-page-info').textContent = page.total
      ? t('{from}–{to} of {total} · page {page} of {pages}', {
        from: whole.format(page.from), to: whole.format(page.from + page.rows.length - 1), total: whole.format(page.total),
        page: whole.format(page.page + 1), pages: whole.format(page.pages),
      })
      : '';
    /** @type {HTMLButtonElement} */ ($('sec-page-prev')).disabled = page.page === 0;
    /** @type {HTMLButtonElement} */ ($('sec-page-next')).disabled = page.page >= page.pages - 1;
    for (const head of /** @type {NodeListOf<HTMLElement>} */ ($('sec-table').querySelectorAll('th[data-sort]'))) {
      head.setAttribute('aria-sort', head.dataset.sort === state.sort.key ? (state.sort.descending ? 'descending' : 'ascending') : 'none');
    }
    const body = $('sec-table-body');
    body.replaceChildren();
    for (const row of page.rows) {
      const line = el('tr', row.outcome === 'rejected' || row.outcome === 'error' ? `t-${row.outcome}` : null);
      const source = el('td');
      source.append(sourceNode(row));
      const agent = el('td');
      agent.append(row.source.agent ? el('span', `sec-agent ${row.source.agent}`, agentLabel(row.source.agent)) : el('span', 'sec-na', t('Not known')));
      const outcome = el('td');
      outcome.append(badge(row.outcome));
      line.append(el('td', 'sec-time', dayAndTime.format(row.time)), source, agent, el('td', null, environmentLabel(row.source.environment)),
        row.source.process ? el('td', null, row.source.process) : el('td', 'sec-na', t('Not known')),
        el('td', 'sec-dest', model.destinationText(row)), outcome, reasonCell(row), bytesCell(row, row.bytesUp), bytesCell(row, row.bytesDown));
      body.append(line);
    }
    if (!page.rows.length) {
      const line = el('tr');
      const cell = /** @type {HTMLTableCellElement} */ (el('td', 'sec-empty', reportEmpty()));
      cell.colSpan = 10;
      line.append(cell);
      body.append(line);
    }
  }

  // ---- Wiring ------------------------------------------------------------------------------------

  function render() {
    if (!state.visible) return;
    renderHeader();
    if (state.tab === 'report') renderReport();
    else renderLive();
  }

  /** @param {Partial<typeof state.filters>} change */
  function setFilters(change) {
    state.filters = { ...state.filters, ...change };
    state.page = 0;
    render();
  }

  /** @param {'live' | 'report'} tab */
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
  for (const tab of /** @type {NodeListOf<HTMLButtonElement>} */ (tabs.querySelectorAll('button'))) {
    tab.addEventListener('click', () => selectTab(/** @type {'live' | 'report'} */ (tab.value)));
  }
  // The arrow keys move between the tabs, as in a tab list.
  tabs.addEventListener('keydown', (event) => {
    const key = /** @type {KeyboardEvent} */ (event).key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
    event.preventDefault();
    const next = state.tab === 'live' ? 'report' : 'live';
    selectTab(next).then(() => $(`sec-tab-${next}`).focus());
  });

  for (const key of model.SOURCE_KEYS) {
    $(`sec-filter-${key}`).addEventListener('change', (event) => setFilters({ [key]: /** @type {HTMLSelectElement} */ (event.target).value }));
  }
  $('sec-filter-destination').addEventListener('input', (event) => {
    state.filters = { ...state.filters, destination: /** @type {HTMLInputElement} */ (event.target).value };
    state.page = 0;
    soon();
  });
  // One text search for both tabs: what is typed in one shows in the other.
  const searches = /** @type {HTMLInputElement[]} */ ([$('sec-search'), $('sec-report-search')]);
  for (const input of searches) {
    input.addEventListener('input', (event) => {
      const value = /** @type {HTMLInputElement} */ (event.target).value;
      for (const other of searches) if (other !== event.target) other.value = value;
      state.filters = { ...state.filters, search: value };
      state.page = 0;
      soon();
    });
  }
  for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.sec-chips button'))) {
    chip.addEventListener('click', () => {
      const on = state.filters.outcomes.includes(chip.value);
      setFilters({ outcomes: on ? state.filters.outcomes.filter((value) => value !== chip.value) : [...state.filters.outcomes, chip.value] });
    });
  }
  $('sec-filter-reset').addEventListener('click', () => {
    /** @type {HTMLInputElement} */ ($('sec-filter-destination')).value = '';
    for (const input of searches) input.value = '';
    state.filters = model.defaultFilters();
    state.page = 0;
    render();
  });
  $('sec-beacon').addEventListener('click', () => {
    state.paused = !state.paused;
    if (!state.paused) {
      // The rows that came while paused, which `last` already counts.
      keep(state.held);
      state.held = [];
    }
    render();
  });
  $('sec-clear-feed').addEventListener('click', () => {
    state.cleared = state.last;
    state.rows.clear();
    state.held = [];
    render();
  });
  // Clearing asks first, in a dialog of the app; the history then tells the page.
  $('sec-clear-history').addEventListener('click', async () => {
    if (await host.securityClearHistory?.().catch(() => false)) {
      state.report.records = [];
      render();
    }
  });
  for (const period of /** @type {NodeListOf<HTMLButtonElement>} */ ($('sec-period').querySelectorAll('button'))) {
    period.addEventListener('click', async () => {
      state.report.period = period.value;
      await loadReport();
      render();
    });
  }
  for (const head of /** @type {NodeListOf<HTMLElement>} */ ($('sec-table').querySelectorAll('th[data-sort]'))) {
    /** @type {HTMLButtonElement} */ (head.querySelector('button')).addEventListener('click', () => {
      const key = /** @type {string} */ (head.dataset.sort);
      // Time and transfer read best largest first, the others from A.
      state.sort = { key, descending: state.sort.key === key ? !state.sort.descending : ['time', 'up', 'down'].includes(key) };
      state.page = 0;
      render();
    });
  }
  $('sec-page-prev').addEventListener('click', () => {
    state.page--;
    render();
  });
  $('sec-page-next').addEventListener('click', () => {
    state.page++;
    render();
  });
  // The charts follow the width of their cards.
  if (typeof window === 'object') window.addEventListener('resize', () => state.tab === 'report' && soon());
  host.onSecurity?.(onEvent);

  // The open connections' elapsed time.
  function tick() {
    tickTimer = null;
    if (!state.visible) return;
    if (state.tab === 'live' && state.open.length) renderActive(model.filterOpen(state.open, state.filters));
    // A Report left open keeps its period up to now, also with no new records.
    if (state.tab === 'report' && state.report.loaded && now() - state.report.until >= 60000) {
      advanceReport();
      render();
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
  }

  return { show, state, render, onEvent };
}

if (typeof module === 'object') module.exports = { createSecurityView };
