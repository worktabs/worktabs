// The Security view: outbound connections as they happen (the Live tab) and over a period (the
// Report tab), laid in the tab area like the Dashboard, in the colors of the VS Code theme
// (security.css). What it shows comes from the main process (src/network/security-feed.js): the
// decisions kept in memory, the connections the core relays that have not ended, and the history
// kept on this machine (src/network/history.js). The counting is in security-model.js. The two
// tabs share one set of filters. Above them: the status chips (mode, rules, what each environment
// can apply) and, on the Live tab, the approval cards for connections the core holds. A rule can
// be made from a card, a Live row or a Report row; the page only names which one, and the main
// process reads the destination and saves (src/network/security-actions.js).

/**
 * @param {{ host: any, schedule?: (fn: () => void, ms: number) => any, now?: () => number }} options
 */
function createSecurityView({ host, schedule = (fn, ms) => setTimeout(fn, ms), now = () => Date.now() }) {
  const model = securityModel;
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  // As many rows as activity.js keeps; the feed draws the newest of them.
  const KEPT = 1000;
  const DRAWN = 200;
  // New destinations shown before the rest is asked for.
  const NEW_SHOWN = 5;
  // The Report's detail table, a page at a time.
  const PAGE_SIZE = 100;
  // As many records as the history keeps (src/network/history.js).
  const HISTORY_LIMIT = 1_000_000;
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
    report: { period: '7d', /** @type {any[]} */ records: [], since: 0, until: 0, loaded: false, reading: false, failed: false },
    sort: { key: 'time', descending: true },
    page: 0,
    // The destinations not checked yet (src/network/new-hosts.js), and whether all are shown.
    /** @type {{ total: number, last: number, items: any[] }} */
    newHosts: { total: 0, last: 0, items: [] },
    allNew: false,
    /** @type {Set<number>} the groups of the feed that are open, by the number of their oldest row */
    openGroups: new Set(),
    /** @type {any[]} the approval cards (src/network/prompts.js), oldest first */
    prompts: [],
    /** @type {any} the status chips (src/network/security-status.js) */
    status: null,
    /** @type {any} the rule dialog while it is open */
    dialog: null,
  };
  // The newest read of the history: an older one that answers late is dropped.
  let reportRead = 0;
  // What the history added or cleared while a read was on its way: the read may not have it.
  /** @type {any[] | null} null when no read is on its way */
  let arrived = null;
  let clearedWhileReading = false;
  // Older parts of the Report's history that nothing has needed yet, newest first.
  /** @type {any[][]} */
  let unjoined = [];
  let renderTimer = null;
  // How long the last drawing took, in milliseconds.
  let drawing = 0;
  let tickTimer = null;
  // Counts the rule dialogs asked for, so that only the last one opens.
  let opening = 0;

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

  /**
   * @param {string} text
   * @param {string} className
   * @param {() => void} onClick
   */
  function button(text, className, onClick) {
    const node = /** @type {HTMLButtonElement} */ (el('button', className, text));
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  // The rows and cards are built again as connections come and go. Each button that acts on one
  // carries a name for it (`live:<id>`, `report:<id>`, `prompt:<id>:<action>`), so the focus can
  // follow it to the new button, and never lands on another row's or card's.
  /** @param {Element | null} node */
  const controlName = (node) => (node && /** @type {HTMLElement} */ (node).dataset && /** @type {HTMLElement} */ (node).dataset.control) || null;

  /** @param {ParentNode} root @param {string | null} name */
  function findControl(root, name) {
    if (!name) return null;
    return /** @type {HTMLElement[]} */ ([...root.querySelectorAll('button')]).find((node) => controlName(node) === name) || null;
  }

  /**
   * Rebuilds `area` and keeps the focus that was in it: on the same control if it is still there,
   * otherwise on `rest`, which answers nothing. Focus elsewhere on the page is left alone.
   * @param {HTMLElement} area
   * @param {() => void} build
   * @param {() => HTMLElement} rest
   */
  function keepFocus(area, build, rest) {
    const active = document.activeElement;
    const inside = Boolean(active) && area.contains(active);
    const name = inside ? controlName(active) : null;
    build();
    if (!inside || area.contains(document.activeElement)) return;
    (findControl(area, name) || rest()).focus();
  }

  /**
   * A heading or region that can take the focus without acting, for when the control that had it
   * is gone.
   * @param {string} id
   */
  function resting(id) {
    const node = $(id);
    node.tabIndex = -1;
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
    return AGENT_NAMES[agent]?.short ?? t('Not known');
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

  /** @param {string} origin */
  const originLabel = (origin) => ({ tools: t('Tools in tabs'), editor: t('VS Code page'), app: t('Worktabs itself'), links: t('Links') })[origin] || origin;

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
      case 'core-unavailable': return t('Worktabs’ core, which checks the rules, could not start, so nothing goes out unchecked');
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
      case 'approval_denied': return t('Not approved, so denied');
      case 'approval_expired': return t('Denied when no answer came in time. Nothing is sent again by itself.');
      case 'approval_busy': return t('Denied because too many connections were waiting for approval');
      case 'scope_closed': return t('Denied because its tab closed');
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
    if (model.isDirect(row)) {
      parts.push(row.source.process
        ? t('{process} connected by itself, around the core. No rule applied and nothing was stopped.', { process: row.source.process })
        : t('A program connected by itself, around the core. No rule applied and nothing was stopped.'));
      if (row.host === null) parts.push(t('The system does not say where this UDP socket sends'));
      return [...parts, originLabel(model.originOf(row)), environmentLabel(row.source.environment)];
    }
    if (row.source.agent) {
      const agent = el('span', `sec-agent ${row.source.agent}`, agentLabel(row.source.agent));
      parts.push(agent);
    }
    parts.push(originLabel(model.originOf(row)), environmentLabel(row.source.environment));
    if (row.source.process) parts.push(row.source.process);
    if (row.reason === 'monitor' && row.matched) {
      // Recorded, not acted on: Monitor blocks nothing, and a path that only observes cannot.
      parts.push(row.mode === 'monitor' ? t('Monitor: recorded, nothing blocked') : t('Recorded only: this path cannot block'));
      const what = reasonText(row.matched.reason, row.matched.rule);
      parts.push(row.matched.action === 'deny' ? el('span', 'sec-violation', t('The rules would deny it: {reason}', { reason: what })) : what);
    } else {
      parts.push(reasonText(row.reason, row.rule));
    }
    if (row.prompt === 'unavailable') parts.push(t('It would ask, but this path cannot hold a connection for an answer, so it was denied'));
    if (row.result) {
      const result = el('span');
      const text = resultText(row.result);
      result.append(text ? `${text} ` : '', el('code', 'sec-code', row.result));
      parts.push(result);
    }
    if ((row.outcome === 'ok' || row.outcome === 'closed') && row.bytesDown === 0) parts.push(t('Ended with nothing received'));
    if (row.handoff === 'browser') parts.push(t('Handed to the system browser. What it loads is outside Worktabs.'));
    else if (row.handoff === 'app') parts.push(t('Handed to another app by its scheme. What it opens is outside Worktabs.'));
    else if (row.via === 'upstream-proxy') parts.push(t('Through your upstream proxy. What it connects to is outside Worktabs.'));
    return parts;
  }

  /** @param {string} outcome */
  function badge(outcome) {
    return el('span', `sec-badge ${outcome}`, outcome.toUpperCase());
  }

  // Before the address, where a row has no outcome column.
  function directMark() {
    const mark = badge('direct');
    mark.title = t('Went around the core: no rule applied and nothing was stopped');
    return mark;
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
      // Neither Electron nor the list of sockets reports bytes: say so, rather than show 0 B.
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
    state.prompts = data.prompts || [];
    if (data.newHosts) state.newHosts = data.newHosts;
    state.status = data.status || null;
    if (state.tab === 'report') await loadReport();
    render();
  }

  // The Report's records, oldest first. A long history comes in many parts, so they are joined
  // when the records are needed, not as each part comes.
  function reportRecords() {
    if (unjoined.length) {
      state.report.records = [...unjoined.reverse(), state.report.records].flat();
      unjoined = [];
    }
    return state.report.records;
  }

  /** @param {any[]} records */
  function setReportRecords(records) {
    state.report.records = records;
    unjoined = [];
  }

  // Reads the history of the period chosen, up to now. It comes in parts, newest first, and the
  // Report shows what it has while the older ones arrive.
  async function loadReport() {
    const read = ++reportRead;
    arrived = [];
    clearedWhileReading = false;
    const until = now();
    const since = model.periodStart(state.report.period, until);
    const share = model.sharer();
    /** @type {number | null | undefined} */
    let before;
    let failed;
    state.page = 0;
    do {
      const part = host.securityHistory ? await host.securityHistory({ since, until, before }).catch(() => null) : null;
      if (read !== reportRead) return;
      failed = !Array.isArray(part?.records);
      if (failed || clearedWhileReading) {
        setReportRecords([]);
        break;
      }
      const records = share(part.records);
      if (before === undefined) setReportRecords(records);
      else unjoined.push(records);
      before = part.before;
      state.report = { ...state.report, since, until, loaded: true, reading: before !== null, failed };
      if (before !== null) soon();
    } while (before !== null);
    state.report = { ...state.report, since, until, loaded: true, reading: false, failed };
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
    const kept = reportRecords();
    const last = kept.reduce((max, row) => Math.max(max, row.id), 0);
    const added = records.filter((row) => row.id > last);
    if (added.length) setReportRecords([...kept, ...added].slice(-HISTORY_LIMIT));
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
    if (data.prompts) state.prompts = data.prompts;
    if (data.newHosts) state.newHosts = data.newHosts;
    if (data.status) state.status = data.status;
    if (data.historyCleared) {
      setReportRecords([]);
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
    if (since > state.report.since) setReportRecords(reportRecords().filter((row) => row.time >= since));
    state.report = { ...state.report, since: Math.max(since, state.report.since), until: Math.max(until, state.report.until) };
  }

  function soon() {
    if (!state.visible || renderTimer) return;
    // A long Report takes longer to draw, so it is drawn less often, and the page stays free
    // between.
    renderTimer = schedule(() => {
      renderTimer = null;
      const start = performance.now();
      render();
      drawing = performance.now() - start;
    }, Math.max(120, drawing * 8));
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
    // Seen from the Report, the Live tab counts the approvals waiting there.
    const waiting = $('sec-live-pending');
    waiting.hidden = !state.prompts.length;
    waiting.textContent = state.prompts.length ? whole.format(state.prompts.length) : '';
    $('sec-tab-live').setAttribute('aria-label', state.prompts.length ? t('Live, {count} waiting for approval', { count: whole.format(state.prompts.length) }) : t('Live'));
    $('sec-report').hidden = !report;
    $('sec-live-actions').hidden = report;
    $('sec-report-actions').hidden = !report;
    if (report) {
      $('sec-report-range').textContent = state.report.loaded ? `${shortDay.format(state.report.since)} – ${shortDay.format(state.report.until)}` : '—';
      $('sec-report-records').textContent = state.report.loaded ? `${whole.format(reportRecords().length)}${state.report.reading ? '…' : ''}` : '—';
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
    const counts = model.originCounts(items, state.filters);
    for (const choice of /** @type {NodeListOf<HTMLButtonElement>} */ ($('sec-origin').querySelectorAll('button'))) {
      const key = /** @type {keyof typeof counts} */ (choice.value || 'all');
      choice.setAttribute('aria-pressed', String(choice.value === state.filters.origin));
      choice.hidden = key === 'links' && !counts.links && state.filters.origin !== 'links';
      /** @type {HTMLElement} */ (choice.querySelector('b')).textContent = whole.format(counts[key]);
    }
    for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.sec-chips button'))) {
      chip.setAttribute('aria-pressed', String(state.filters.outcomes.includes(chip.value)));
    }
    for (const period of /** @type {NodeListOf<HTMLButtonElement>} */ ($('sec-period').querySelectorAll('button'))) {
      period.setAttribute('aria-pressed', String(period.value === state.report.period));
    }
  }

  // ---- Status chips ------------------------------------------------------------------------------

  /** @param {string} mode */
  function modeName(mode) {
    return { monitor: 'Monitor', standard: 'Standard', strict: 'Strict', offline: 'Offline' }[mode] || mode;
  }

  /**
   * @param {string} className
   * @param {(string | Node)[]} parts
   * @param {string} [title]
   */
  function chip(className, parts, title) {
    const node = el('span', `sec-chip ${className}`);
    node.setAttribute('role', 'listitem');
    node.append(...parts);
    if (title) node.title = title;
    return node;
  }

  // The mode the rules ask for, the state of the rules file, and what each environment can apply.
  // An environment that cannot apply a mode its tabs ask for says which, never "Monitor".
  function renderStatus() {
    const box = $('sec-status');
    const status = state.status;
    box.hidden = !status;
    if (!status) return;
    const b = (/** @type {string} */ text) => el('b', null, text);
    const i = (/** @type {string} */ text) => el('i', null, text);
    const chips = [el('span', 'sec-label', t('Mode'))];
    if (status.mode) {
      const others = Object.entries(status.mode.scopes).filter(([, count]) => count);
      const parts = [b(modeName(status.mode.app)), ' · ', others.length
        ? others.map(([mode, count]) => t('{mode}: {count} scopes', { mode: modeName(mode), count: whole.format(Number(count)) })).join(' · ')
        : t('no scope set apart')];
      chips.push(chip('mode', parts, t('The whole app uses {mode}. Worktrees and repositories can each be set apart in the rules file.', { mode: modeName(status.mode.app) })));
    } else {
      chips.push(chip('mode quiet', [b(t('Not applied')), ' ', t('the rules wait for your review')],
        t('No version of the rules file is trusted yet, so only local services are allowed.')));
    }
    const rules = status.rules;
    const count = t('{count} rules', { count: whole.format(rules.count) });
    const fallback = status.mode ? t('the previous rules apply') : t('only local services are allowed');
    if (rules.status === 'default') chips.push(chip('rules default', [b(t('No rules')), ' ', t('default (Monitor)')]));
    else if (rules.status === 'trusted') chips.push(chip('rules trusted', [b(count), ' ', t('applied')]));
    else if (rules.status === 'changed') chips.push(chip('rules changed', [b(status.mode ? count : t('Rules')), ' ', i(t('change waiting for review · {fallback}', { fallback }))]));
    else chips.push(chip('rules invalid', [b(t('Rules')), ' ', i(t('{count} problems · {fallback}', { count: whole.format(rules.problems), fallback }))]));
    chips.push(el('span', 'sec-sep'), el('span', 'sec-label', t('Environments')));
    for (const item of status.environments) {
      const name = b(item.environment === 'app' ? t('Worktabs itself') : environmentLabel(item.environment));
      // Monitor blocks nothing, so where it cannot record, "not covered" already says it all.
      const lost = item.unavailable.filter((/** @type {string} */ mode) => mode !== 'monitor');
      const missing = lost.length ? i(t('{mode} unavailable', { mode: lost.map(modeName).join(', ') })) : null;
      const only = item.modes.length > 0 && item.modes.every((/** @type {string} */ mode) => mode === 'monitor');
      const local = item.environment !== 'app' && !/^(wsl|ssh):/.test(item.environment);
      // Works, but was not tested on this system: said in every mode.
      const unverified = item.state === 'unverified' ? [' · ', i(t('unverified'))] : [];
      const dashed = unverified.length ? ' unverified' : '';
      // The tabs' pages are Electron's too, and can send past its request filter (docs/outbound.md#electron).
      const unseen = item.environment === 'app' ? `\n${t('Not seen: WebTransport of the pages in tabs, and their WebRTC, which Strict and Offline block.')}` : '';
      const unwatched = item.unwatched ? [' · ', i(t('direct connections not seen'))] : [];
      if (item.state === 'interrupted') {
        chips.push(chip('interrupted', [name, ' ', i(t('interrupted'))], t('This path stopped working. Worktabs is starting it again.')));
      } else if (item.level === 'enforce' && only) {
        chips.push(chip(`observe${dashed}`, [name, ' ', t('records (can also block)'), ...unverified], t('Monitor blocks nothing. In Standard, Strict and Offline, Worktabs decides each connection here before anything is sent.') + unseen));
      } else if (item.level === 'none' && local && state.core.state === 'idle' && !missing) {
        chips.push(chip('quiet', [name, ' ', t('records from the next tab started')], t('Local tabs started from now on are recorded.')));
      } else if (item.level === 'enforce') {
        const parts = [name, ' ', t('blocks')];
        if (item.asks) parts.push(' · ', t('Strict asks'));
        parts.push(...unverified);
        chips.push(chip(`enforce${dashed}`, parts, t('Worktabs decides each connection here before anything is sent.') + unseen));
      } else if (item.level === 'observe') {
        chips.push(chip(missing ? 'observe quiet' : 'observe', missing ? [name, ' ', t('records only'), ' · ', missing, ...unwatched] : [name, ' ', t('records (Monitor)'), ...unwatched],
          t('Worktabs sees these connections but cannot stop them. A stricter mode is not applied here, and not treated as Monitor either.')
            + (item.unwatched ? `\n${t('The list of this computer’s connections could not be read, so a program that goes around the core is not seen.')}` : '')));
      } else {
        chips.push(chip('quiet', missing ? [name, ' ', t('not covered'), ' · ', missing] : [name, ' ', t('not covered')],
          t('Worktabs does not see or stop these connections yet.')));
      }
    }
    box.replaceChildren(...chips);
  }

  // ---- Approvals ---------------------------------------------------------------------------------

  // The cards as last built, and their countdowns: the cards are built again only when the
  // approvals change, so new rows and the clock never replace a button under the focus.
  let promptCards = { key: '', /** @type {{ node: HTMLElement, expiresAt: number }[]} */ timers: [] };

  /** @param {number} expiresAt */
  function timeLeft(expiresAt) {
    const left = Math.max(0, expiresAt - now());
    return t('{time} left', { time: `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}` });
  }

  /** @param {any} prompt */
  function scopeSentence(prompt) {
    const mode = modeName(prompt.mode || 'strict');
    if (prompt.scope === 'worktree') return t('This worktree is {mode}.', { mode });
    if (prompt.scope === 'repository') return t('This repository is {mode}.', { mode });
    return t('The whole app is {mode}.', { mode });
  }

  // The connections the core holds for an answer, one card per tab and destination, on the Live
  // tab only. The core asks only where it can hold them, so each card sends nothing until answered.
  function renderPrompts() {
    const box = $('sec-prompts');
    box.hidden = state.tab !== 'live' || !state.prompts.length;
    const key = JSON.stringify(state.prompts.map((prompt) => [prompt.id, prompt.attempts, prompt.expiresAt]));
    if (key === promptCards.key) {
      for (const { node, expiresAt } of promptCards.timers) node.textContent = timeLeft(expiresAt);
      return;
    }
    promptCards = { key, timers: [] };
    const list = $('sec-prompt-list');
    // A card that is gone gives the focus to the cards' region, or the view's title once none is
    // left: never to another card's answer.
    keepFocus(list, () => buildPrompts(list), () => resting(box.hidden ? 'sec-title' : 'sec-prompts'));
  }

  /** @param {HTMLElement} list */
  function buildPrompts(list) {
    list.replaceChildren();
    for (const prompt of state.prompts) {
      const card = el('section', 'sec-prompt');
      card.setAttribute('aria-label', t('Waiting for approval: {destination}', { destination: `${prompt.host}:${prompt.port}` }));
      const head = el('div', 'sec-prompt-head');
      const timer = el('span', 'sec-timer', timeLeft(prompt.expiresAt));
      promptCards.timers.push({ node: timer, expiresAt: prompt.expiresAt });
      head.append(badge('pending'), el('h3', null, t('Waiting for approval')),
        el('em', null, `${scopeSentence(prompt)} ${t('The connection is held until you answer.')}`), timer);
      const main = el('div', 'sec-prompt-main');
      main.append(el('span', 'sec-dest', `${prompt.host}:${prompt.port}`), el('span', 'sec-proto', prompt.protocol), sourceNode(prompt),
        el('span', 'sec-repo', environmentLabel(prompt.source.environment)));
      const why = [t('No rule allows it')];
      if (prompt.attempts > 1) why.push(t('{count} connections to this destination are waiting', { count: whole.format(prompt.attempts) }));
      why.push(t('If it runs out, it is denied and nothing is sent again by itself'));
      main.append(el('span', 'sec-prompt-why', why.join(' · ')));
      const actions = el('div', 'sec-prompt-actions');
      const deny = button(t('Deny'), 'sec-ghost', () => answerPrompt(prompt.id, 'deny'));
      deny.title = t('Deny it. If you need it later, run the command again.');
      const once = button(t('Allow once'), 'sec-ghost', () => answerPrompt(prompt.id, 'allowOnce'));
      once.title = t('Let the waiting connections through. The next one asks again.');
      const scoped = button(t('Allow with a scope…'), 'sec-primary', () => openDialog({ prompt: prompt.id }, 'allow', t('Allow with a scope')));
      scoped.title = t('Choose the destination and scope, save a rule, and let the waiting connections through');
      deny.dataset.control = `prompt:${prompt.id}:deny`;
      once.dataset.control = `prompt:${prompt.id}:allowOnce`;
      scoped.dataset.control = `prompt:${prompt.id}:scope`;
      actions.append(deny, once, scoped);
      card.append(head, main, actions);
      list.append(card);
    }
  }

  /** @param {string} id @param {'allowOnce' | 'deny'} answer */
  async function answerPrompt(id, answer) {
    // Gone at once, so a second click cannot answer twice; the main process sends the cards again.
    state.prompts = state.prompts.filter((prompt) => prompt.id !== id);
    render();
    const result = host.securityAnswer ? await host.securityAnswer(id, answer).catch(() => null) : null;
    if (answer === 'allowOnce' && !(result && result.answered)) notice(t('The approval had already ended, so nothing was allowed. Run the command again to retry.'));
  }

  /** @param {string} text */
  function notice(text) {
    $('sec-notice').textContent = text;
  }

  // ---- Rules from cards and rows -----------------------------------------------------------------

  /**
   * The link that makes a rule from a row. Refused rows show it; others on hover or focus.
   * @param {any} row
   * @param {{ live: number } | { report: number } | { newHost: string }} ref
   * @param {string} otherLabel
   */
  function ruleButton(row, ref, otherLabel) {
    const refused = row.outcome === 'rejected';
    const label = refused ? t('Allow with a scope…') : otherLabel;
    // A refusal, or what the rules would have refused, is usually what to open; anything else to close.
    const action = refused || (row.reason === 'monitor' && row.matched && row.matched.action === 'deny') ? 'allow' : 'deny';
    const node = button(label, 'sec-make', () => openDialog(ref, action, refused ? t('Allow with a scope') : t('Make a rule')));
    node.dataset.control = 'live' in ref ? `live:${ref.live}` : 'report' in ref ? `report:${ref.report}` : `rule:${ref.newHost}`;
    node.title = t('Make a rule for {destination}', { destination: model.destinationText(row) });
    return node;
  }

  /**
   * Opens the dialog: what the rule does, to which destination, protocol, port and scope, with the
   * rule it saves and what it changes. The main process words the preview.
   * @param {any} ref
   * @param {'allow' | 'deny'} action
   * @param {string} title
   */
  async function openDialog(ref, action, title) {
    // The opener is named as well: the rows may be built again while the dialog is open.
    const opener = { node: document.activeElement, name: controlName(document.activeElement) };
    // Of two rule buttons pressed in quick succession, the last one opens, whichever answers first.
    const ticket = ++opening;
    // The choices the connection offers come with the first preview.
    const first = host.securityRulePreview ? await host.securityRulePreview(ref, null).catch(() => null) : null;
    if (ticket !== opening) return;
    if (!first || !first.from) {
      notice(first && first.error ? first.error : t('The rule could not be prepared.'));
      return;
    }
    const choice = { action, host: 'exact', protocol: 'this', port: 'this', scope: first.options.scopes[0], internal: false };
    // `previewed` is the choice the preview was made for: Save saves only that one.
    state.dialog = { ref, title, from: first.from, options: first.options, choice, preview: null, previewed: null, saving: false, opener };
    $('sec-dialog').hidden = false;
    await previewDialog();
    /** @type {HTMLElement | null} */ ($('sec-dialog').querySelector('button'))?.focus();
  }

  async function previewDialog() {
    const dialog = state.dialog;
    if (!dialog) return;
    const choice = dialog.choice;
    const preview = await host.securityRulePreview(dialog.ref, choice).catch(() => ({ error: t('The rule could not be prepared.') }));
    // A preview for choices that have changed since is dropped, even when it comes after a newer one.
    if (state.dialog !== dialog || dialog.choice !== choice) return;
    dialog.preview = preview;
    dialog.previewed = choice;
    renderDialog();
  }

  /**
   * A changed choice: the preview on screen no longer describes it, so Save waits for the new one.
   * Nothing changes while a rule is being saved.
   * @param {Record<string, unknown>} change
   */
  function choose(change) {
    const dialog = state.dialog;
    if (!dialog || dialog.saving) return;
    dialog.choice = { ...dialog.choice, ...change };
    // Only a deny rule may cover the parent domain: an allow goes back to the exact host.
    if (dialog.choice.action === 'allow') dialog.choice.host = 'exact';
    renderDialog();
    previewDialog();
  }

  /** Whether Save saves the rule the preview on screen shows. @param {any} dialog */
  function saveable(dialog) {
    return Boolean(dialog && dialog.preview && !dialog.preview.error && dialog.previewed === dialog.choice && !dialog.saving);
  }

  /**
   * @param {string} name
   * @param {string} key
   * @param {[string, string][]} options
   */
  function segment(name, key, options) {
    const group = el('div', 'sec-seg');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', name);
    for (const [value, label] of options) {
      const node = button(label, '', () => choose({ [key]: value }));
      node.setAttribute('aria-pressed', String(state.dialog.choice[key] === value));
      if (state.dialog.saving) node.setAttribute('aria-disabled', 'true');
      node.dataset.choice = `${key}:${value}`;
      group.append(node);
    }
    return group;
  }

  /** @param {{ code: string, rule?: string | null }} note */
  function noteText(note) {
    switch (note.code) {
      case 'held-allow': return t('When it is saved, the connections still waiting go through. Worktabs checks the rules again first, so a deny rule still wins.');
      case 'held-deny': return t('When it is saved, the connections still waiting are denied.');
      case 'overrides': return t('It is narrower than the rule {rule}, so it decides this connection instead.', { rule: note.rule || '' });
      case 'still-decided': return note.rule ? t('The rule {rule} still decides this connection, so this rule changes nothing here.', { rule: note.rule })
        : t('This rule does not decide this connection, so it changes nothing here.');
      case 'address-dependent': return t('Whether it decides this connection depends on the addresses the name resolves to: it opens the internal ones.');
      case 'future-only': return t('It applies to connections from now on. Nothing is sent again: run what failed again yourself.');
      case 'unresolved-name': return t('This connection’s name is resolved by Chromium after the rules decide, so Worktabs cannot check its addresses: the rule also opens it if the name points at an internal address.');
      case 'public-only': return t('In Strict and Offline it opens public addresses only.');
      case 'internal-needed': return t('This name led to an internal address. Turn on “Internal addresses too” to allow that.');
      case 'offline-public': return t('Offline ignores allow rules for public destinations, so this rule opens nothing there.');
      case 'monitor': return t('The mode here is Monitor, which blocks nothing. The rule takes effect in Standard, Strict and Offline.');
      case 'records-only': return t('Where this connection came from, Worktabs only records. The rule shows what it would do there, but blocks nothing.');
      default: return note.code;
    }
  }

  /** @param {any} source */
  function sourceText(source) {
    if (source.kind === 'app') return 'Worktabs';
    if (source.kind !== 'workload') return t('Unknown source');
    const worktree = basename(source.worktree || source.repository);
    return source.repository && source.repository !== source.worktree ? `${basename(source.repository)} / ${worktree}` : worktree;
  }

  function renderDialog() {
    const dialog = state.dialog;
    const body = $('sec-dialog-body');
    // The controls are built again with each preview: the focus moves to the same choice in the
    // new ones, so the keyboard stays in the dialog.
    const active = /** @type {HTMLElement | null} */ (document.activeElement);
    const focused = active && body.contains(active) ? active.dataset.choice || '' : null;
    body.replaceChildren();
    if (!dialog) return;
    const { from, options, choice, preview } = dialog;
    const prompt = typeof dialog.ref.prompt === 'string';
    $('sec-dialog-title').textContent = dialog.title;
    const origin = prompt ? t('From the waiting connection:') : dialog.ref.live !== undefined ? t('From the Live row:') : dialog.ref.newHost !== undefined ? t('From the new destination:') : t('From the Report row:');
    $('sec-dialog-from').replaceChildren(`${origin} `, el('code', null, `${from.host}:${from.port}`), ` · ${from.protocol} · ${sourceText(from.source)}`);
    const grid = el('div', 'sec-dialog-grid');
    grid.append(el('span', null, t('Action')), segment(t('Action'), 'action', [['allow', t('Allow')], ['deny', t('Deny')]]));
    grid.append(el('span', null, t('Destination')));
    if (options.domain && choice.action === 'deny') {
      grid.append(segment(t('Destination'), 'host', [['exact', from.host], ['domain', `*.${options.domain}`]]));
    } else {
      const fixed = el('span', 'sec-fixed', from.host);
      fixed.append(el('small', null, options.domain ? t('An allow rule names this host only') : t('This name or address only')));
      grid.append(fixed);
    }
    grid.append(el('span', null, t('Protocol')), segment(t('Protocol'), 'protocol', [['this', from.protocol], ['all', t('All')]]));
    grid.append(el('span', null, t('Port')), segment(t('Port'), 'port', [['this', String(from.port)], ['all', t('All')]]));
    /** @type {[string, string][]} */
    const scopes = options.scopes.map((/** @type {string} */ scope) => [scope, scope === 'worktree' ? t('Worktree: {name}', { name: basename(from.source.worktree) })
      : scope === 'repository' ? t('Repository: {name}', { name: basename(from.source.repository) }) : t('Whole app')]);
    grid.append(el('span', null, t('Scope')), segment(t('Scope'), 'scope', scopes));
    grid.append(el('span', 'sec-scope-note', choice.scope === 'worktree' ? t('It applies to the programs in this worktree’s tabs: code-server, extensions, agents and terminals.')
      : choice.scope === 'repository' ? t('It applies to the tabs of every worktree of this repository. A rule set on a worktree comes first.')
        : t('It applies to every tab and to Worktabs’ own pages. A rule set on a worktree or a repository comes first.')));
    if (options.internal && choice.action === 'allow') {
      grid.append(el('span'));
      const label = el('label', 'sec-check');
      const box = /** @type {HTMLInputElement} */ (el('input'));
      box.type = 'checkbox';
      box.checked = Boolean(choice.internal);
      box.dataset.choice = 'internal';
      box.disabled = dialog.saving;
      box.addEventListener('change', () => choose({ internal: box.checked }));
      label.append(box, ` ${t('Internal addresses too')}`);
      grid.append(label);
    }
    body.append(grid);
    // Until the preview for the current choices comes, the one shown is greyed out.
    const view = el('div', dialog.previewed === choice ? 'sec-preview' : 'sec-preview sec-stale');
    if (preview && preview.error) {
      // The main process words its errors in the UI language.
      view.append(el('p', 'sec-error', preview.error));
    } else if (preview && preview.rule) {
      view.append(el('small', null, t('The rule to save')));
      const rule = preview.rule;
      const scope = rule.worktree ? t('worktree {name}', { name: basename(rule.worktree) })
        : rule.repository ? t('repository {name}', { name: basename(rule.repository) }) : t('whole app');
      view.append(el('code', rule.action, `${rule.action} · ${(rule.protocols || ['*']).join(',')}://${rule.host || rule.cidr}:${(rule.ports || ['*']).join(',')} · ${scope}`));
      const notes = el('ul');
      for (const note of preview.notes) notes.append(el('li', note.code === 'future-only' ? 'retry' : null, noteText(note)));
      view.append(notes);
    }
    body.append(view);
    if (focused !== null) {
      const controls = /** @type {HTMLElement[]} */ ([...body.querySelectorAll('button'), ...body.querySelectorAll('input')]);
      (controls.find((node) => node.dataset.choice === focused) || controls[0])?.focus();
    }
    const save = /** @type {HTMLButtonElement} */ ($('sec-dialog-save'));
    // aria-disabled rather than disabled: a disabled button loses the focus, and Save often has it.
    save.setAttribute('aria-disabled', String(!saveable(dialog)));
    save.textContent = !prompt ? t('Save the rule') : choice.action === 'allow' ? t('Save the rule and allow') : t('Save the rule and deny');
  }

  async function saveDialog() {
    const dialog = state.dialog;
    if (!saveable(dialog)) return;
    dialog.saving = true;
    renderDialog();
    // The rule shown goes along: the main process saves it only if the choices still make it.
    const result = await host.securityRuleSave(dialog.ref, dialog.choice, dialog.preview.rule).catch(() => ({ error: t('The rule could not be saved.') }));
    if (state.dialog !== dialog) return;
    if (!result || result.error) {
      dialog.saving = false;
      dialog.preview = { error: result && result.error ? result.error : t('The rule could not be saved.') };
      renderDialog();
      return;
    }
    closeDialog();
    if (typeof dialog.ref.prompt === 'string') {
      state.prompts = state.prompts.filter((item) => item.id !== dialog.ref.prompt);
      render();
      notice(result.answered || dialog.choice.action === 'deny' ? t('Saved the rule {rule}.', { rule: result.rule })
        : t('Saved the rule {rule}, but the waiting connections had already ended. Run the command again to retry.', { rule: result.rule }));
    } else {
      notice(t('Saved the rule {rule}. It applies to connections from now on; run what failed again yourself.', { rule: result.rule }));
    }
  }

  function closeDialog() {
    const dialog = state.dialog;
    state.dialog = null;
    $('sec-dialog').hidden = true;
    $('sec-dialog-body').replaceChildren();
    if (!dialog) return;
    const { node, name } = dialog.opener;
    const again = node && document.documentElement.contains(node) ? /** @type {HTMLElement} */ (node) : findControl(document, name);
    // The same row or card if it is still shown; otherwise the view's title, which answers nothing.
    (again || resting('sec-title')).focus();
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
    renderNew();
    renderActive(open);
    renderFeed(shown.reverse());
  }

  // The destinations no tab had reached before, above everything the filters change: a filter must
  // not hide one.
  function renderNew() {
    const { total, items } = state.newHosts;
    $('sec-new').hidden = !total;
    $('sec-new-title').replaceChildren(el('span', 'sec-new-badge', 'NEW'), ` ${t('{count} destinations', { count: whole.format(total) })}`);
    const list = $('sec-new-list');
    keepFocus(list, () => {
      list.replaceChildren();
      for (const item of state.allNew ? items : items.slice(0, NEW_SHOWN)) list.append(newRow(item));
      const more = total - NEW_SHOWN;
      if (more <= 0) return;
      const line = el('li', 'sec-new-more');
      const toggle = button(state.allNew ? t('Show fewer') : t('Show {count} more', { count: whole.format(more) }), 'sec-make', () => {
        state.allNew = !state.allNew;
        render();
      });
      toggle.dataset.control = 'new:more';
      toggle.setAttribute('aria-expanded', String(state.allNew));
      line.append(toggle);
      if (state.allNew && total > items.length) line.append(` ${t('The newest {count} are listed. Check them to see the others.', { count: whole.format(items.length) })}`);
      list.append(line);
    }, () => resting(total ? 'sec-new-title' : 'sec-title'));
  }

  /** @param {any} item */
  function newRow(item) {
    const row = el('li');
    const today = new Date(item.time).toDateString() === new Date(now()).toDateString();
    const source = el('span', 'sec-new-source');
    source.append(sourceNode(item), el('span', 'sec-origin', originLabel(model.originOf(item))));
    source.title = `${item.source.worktree || ''} · ${environmentLabel(item.source.environment)}`;
    const destination = el('span', 'sec-dest');
    destination.title = model.destinationText(item);
    if (model.isDirect(item)) destination.append(directMark(), ' ');
    destination.append(model.destinationText(item));
    if (item.source.process) destination.append(el('span', 'sec-process', item.source.process));
    const amount = el('span', 'sec-new-amount');
    amount.append(item.count ? t('{count} connections', { count: whole.format(item.count) }) : t('Still open'));
    if (item.up !== null) amount.append(' · ↑', bytesNode(item.up, 'up'));
    else if (model.isDirect(item)) amount.append(` · ${t('Not measured')}`);
    const actions = el('span', 'sec-new-actions');
    // Until a connection ended, how it was decided is not known.
    // A rule would not reach what goes around the core.
    if (item.reason !== null && !model.isDirect(item)) actions.append(ruleButton(item, { newHost: item.host }, t('Make a rule…')));
    const check = button(t('Checked'), 'sec-ghost', () => checkHosts({ host: item.host }));
    check.dataset.control = `new:${item.host}`;
    check.setAttribute('aria-label', t('Mark {destination} as checked', { destination: item.host }));
    actions.append(check);
    row.append(el('span', 'sec-time', (today ? clock : dayAndTime).format(item.time)), source, destination, amount, actions);
    return row;
  }

  /** @param {{ host: string } | { through: number }} choice the main process sends the list again */
  function checkHosts(choice) {
    host.securityCheckHosts?.(choice).catch(() => {});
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
      if (model.isDirect(item)) destination.append(directMark(), ' ');
      destination.append(model.destinationText(item));
      if (item.upstream) destination.append(el('span', 'sec-proto', t('via your proxy')));
      row.append(destination, el('span', 'sec-elapsed', model.formatDuration(Math.max(0, now() - item.since))));
      const meta = el('span', 'sec-meta');
      meta.append(sourceNode(item), ` · ${originLabel(model.originOf(item))} · ${environmentLabel(item.source.environment)}`);
      if (item.pending) meta.append(` · ${t('Held until it is answered')}`);
      if (item.source.process) meta.append(` · ${item.source.process}`);
      const transfer = el('span', 'sec-transfer');
      if (model.isDirect(item)) transfer.append(el('span', 'sec-na', t('Not measured')));
      else transfer.append('↑', bytesNode(item.up, 'up'), ' ↓', bytesNode(item.down, 'dl'));
      row.append(meta, transfer);
      list.append(row);
    }
  }

  /** @param {any[]} rows newest first */
  function renderFeed(rows) {
    const body = $('sec-feed-body');
    keepFocus(body, () => buildFeed(body, rows), () => resting('sec-feed-title'));
  }

  /** @param {HTMLElement} body @param {any[]} rows newest first */
  function buildFeed(body, rows) {
    body.replaceChildren();
    if (!rows.length) {
      const row = el('tr');
      const cell = /** @type {HTMLTableCellElement} */ (el('td', 'sec-empty', state.rows.size ? t('No connections match the filters.') : t('No outbound connections recorded yet.')));
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
      return;
    }
    for (const group of model.groupRows(rows).slice(0, DRAWN)) {
      // The oldest row stays while newer ones join, so its number names the group.
      const key = group[group.length - 1].id;
      const shown = state.openGroups.has(key);
      feedRow(body, model.groupRow(group), group.length > 1 ? { key, group, shown } : null);
      if (group.length > 1 && shown) for (const record of group) feedRow(body, record, null, ' sec-member');
    }
  }

  /**
   * @param {HTMLElement} body
   * @param {any} record a row, or a group as one row
   * @param {{ key: number, group: any[], shown: boolean } | null} [grouped]
   * @param {string} [className]
   */
  function feedRow(body, record, grouped = null, className = '') {
    const tone = record.outcome === 'rejected' || record.outcome === 'error' ? ` t-${record.outcome}` : '';
    const direct = model.isDirect(record) ? ' sec-direct' : '';
    // A row with nothing to explain takes one line; its rule button joins it.
    const plain = model.routine(record);
    const top = el('tr', `sec-row${plain ? ' sec-plain' : ''}${record.first ? ' sec-first' : ''}${direct}${tone}${className}`);
    const source = el('td');
    source.append(sourceNode(record));
    if (plain) {
      const environment = environmentLabel(record.source.environment);
      const label = originLabel(model.originOf(record));
      // A narrow feed leaves some of this out and cuts a long name short (security.css).
      source.title = `${source.textContent} · ${label} · ${environment}`;
      const origin = el('span', 'sec-origin');
      origin.append(label, el('span', 'sec-env', ` · ${environment}`));
      source.append(origin);
    }
    const destination = el('td', 'sec-dest');
    destination.title = model.destinationText(record);
    if (record.first) {
      const mark = el('span', 'sec-new-badge', 'NEW');
      mark.title = t('The first connection to this destination on this computer');
      destination.append(mark, ' ');
    }
    destination.append(model.destinationText(record));
    if (grouped) destination.append(el('span', 'sec-times', `×${whole.format(grouped.group.length)}`));
    // Port 443 already says https, so a narrow feed can leave the word out.
    if (record.host !== null) destination.append(el('span', `sec-proto${record.protocol === 'https' && record.port === 443 ? ' sec-usual' : ''}`, record.protocol));
    const outcome = el('td');
    outcome.append(badge(model.badgeOf(record)));
    if (plain && record.result && !grouped) outcome.title = t('Closed by the program');
    const transfer = el('td', 'r');
    transfer.append(transferNode(record));
    const time = el('td', 'sec-time');
    if (grouped) time.append(groupToggle(grouped, clock.format(record.time)));
    else time.append(clock.format(record.time));
    top.append(time, source, destination, outcome, transfer,
      // Known only as closely as the sockets are read.
      el('td', 'r sec-time', direct ? t('about {duration}', { duration: model.formatDuration(record.duration) }) : model.formatDuration(record.duration)));
    if (plain) {
      // An open group's rows have the button themselves.
      if (record.host !== null && record.port !== null && !grouped?.shown) destination.append(ruleButton(record, { live: record.id }, t('Make a rule…')));
      body.append(top);
      return;
    }
    const meta = el('tr', `sec-meta-row${direct}${tone}`);
    const cell = /** @type {HTMLTableCellElement} */ (el('td'));
    cell.colSpan = 6;
    detailParts(record).forEach((part, index) => cell.append(index ? ' · ' : '', part));
    // A link handed to another app keeps only its scheme, which no rule can name.
    if (record.host !== null && record.port !== null && !direct) cell.append(ruleButton(record, { live: record.id }, t('Make a rule…')));
    if (record.unresolved && !record.handoff && !direct) cell.title = t('The name was not resolved where it was decided, so address rules could not apply');
    meta.append(cell);
    body.append(top, meta);
  }

  /** @param {{ key: number, group: any[], shown: boolean }} grouped @param {string} time */
  function groupToggle({ key, group, shown }, time) {
    const node = button(time, 'sec-toggle', () => {
      if (shown) state.openGroups.delete(key);
      else state.openGroups.add(key);
      render();
    });
    node.dataset.control = `group:${key}`;
    node.setAttribute('aria-expanded', String(shown));
    node.title = t('{count} connections to this destination, less than a minute apart', { count: whole.format(group.length) });
    return node;
  }

  // ---- Report ------------------------------------------------------------------------------------

  function renderReport() {
    const all = reportRecords();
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
    const { top: max, ticks } = model.axis(Math.max(0, ...items.map((item) => item.total)));
    // Room for the longest number of the axis, at about 7 px a character.
    const left = Math.max(36, 8 + 7 * Math.max(...ticks.map((tick) => whole.format(tick).length)));
    const width = widthOf(target), bottom = 20, top = 8;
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
    const { agents, environments, origins } = model.breakdowns(rows);
    $('sec-origins').replaceChildren(barList(origins, originLabel, () => 'neutral'));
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
      if (item.measured) {
        stats.append(' · ↑', bytesNode(item.up, 'up'), ' ↓', bytesNode(item.down, 'dl'));
        // The bytes are of the measured ones only: say how many are missing.
        if (item.unmeasured) stats.append(' · ', el('span', 'sec-na', t('{count} not measured', { count: whole.format(item.unmeasured) })));
      } else stats.append(' · ', el('span', 'sec-na', t('Not measured')));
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
    return reportRecords().length ? t('No connections match the filters.') : t('No connections recorded in this period.');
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
    keepFocus(body, () => buildTable(body, page.rows), () => resting('sec-table-title'));
  }

  /** @param {any} row */
  function detailDestination(row) {
    const cell = el('td', 'sec-dest');
    if (row.first) cell.append(el('span', 'sec-new-badge', 'NEW'), ' ');
    cell.append(model.destinationText(row));
    return cell;
  }

  /** @param {HTMLElement} body @param {any[]} rows the page's */
  function buildTable(body, rows) {
    body.replaceChildren();
    for (const row of rows) {
      const line = el('tr', row.outcome === 'rejected' || row.outcome === 'error' ? `t-${row.outcome}` : null);
      const source = el('td');
      source.append(sourceNode(row), el('span', 'sec-origin', originLabel(model.originOf(row))));
      const agent = el('td', 'sec-agent-col');
      agent.append(row.source.agent ? el('span', `sec-agent ${row.source.agent}`, agentLabel(row.source.agent)) : el('span', 'sec-na', t('Not known')));
      const outcome = el('td');
      outcome.append(badge(model.badgeOf(row)));
      line.append(el('td', 'sec-time', dayAndTime.format(row.time)), source, agent, el('td', null, environmentLabel(row.source.environment)),
        row.source.process ? el('td', 'sec-process-col', row.source.process) : el('td', 'sec-na sec-process-col', t('Not known')),
        detailDestination(row), outcome, reasonCell(row), bytesCell(row, row.bytesUp), bytesCell(row, row.bytesDown));
      const act = el('td', 'sec-act');
      if (row.host !== null && row.port !== null && !model.isDirect(row)) act.append(ruleButton(row, { report: row.id }, t('Rule…')));
      line.append(act);
      body.append(line);
    }
    if (!rows.length) {
      const line = el('tr');
      const cell = /** @type {HTMLTableCellElement} */ (el('td', 'sec-empty', reportEmpty()));
      cell.colSpan = 11;
      line.append(cell);
      body.append(line);
    }
  }

  // ---- Wiring ------------------------------------------------------------------------------------

  function render() {
    if (!state.visible) return;
    renderHeader();
    renderStatus();
    renderPrompts();
    // Until a path tells which agent or process sent a connection, its filter, chart and column say nothing.
    const all = [...state.rows.values(), ...state.open, ...reportRecords()];
    $('security-view').classList.toggle('sec-no-agents', !all.some((row) => row.source.agent));
    $('security-view').classList.toggle('sec-no-processes', !all.some((row) => row.source.process));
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
  for (const choice of /** @type {NodeListOf<HTMLButtonElement>} */ ($('sec-origin').querySelectorAll('button'))) {
    choice.addEventListener('click', () => setFilters({ origin: choice.value }));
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
  $('sec-new-all').addEventListener('click', () => checkHosts({ through: state.newHosts.last }));
  // Clearing asks first, in a dialog of the app; the history then tells the page.
  $('sec-clear-history').addEventListener('click', async () => {
    if (await host.securityClearHistory?.().catch(() => false)) {
      setReportRecords([]);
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
  $('sec-dialog-cancel').addEventListener('click', closeDialog);
  $('sec-dialog-save').addEventListener('click', saveDialog);
  // The dialog keeps the focus: Escape closes it, and Tab goes round its controls.
  $('sec-dialog').addEventListener('keydown', (event) => {
    const key = /** @type {KeyboardEvent} */ (event);
    if (key.key === 'Escape') {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (key.key !== 'Tab') return;
    const controls = /** @type {HTMLElement[]} */ ([...$('sec-dialog').querySelectorAll('button, input')]).filter((node) => !(/** @type {HTMLButtonElement} */ (node)).disabled);
    if (!controls.length) return;
    const first = controls[0], last = controls[controls.length - 1];
    if (key.shiftKey ? document.activeElement === first : document.activeElement === last) {
      event.preventDefault();
      (key.shiftKey ? last : first).focus();
    }
  });
  // The charts follow the width of their cards.
  if (typeof window === 'object') window.addEventListener('resize', () => state.tab === 'report' && soon());
  host.onSecurity?.(onEvent);

  // The open connections' elapsed time.
  function tick() {
    tickTimer = null;
    if (!state.visible) return;
    if (state.tab === 'live' && state.open.length) renderActive(model.filterOpen(state.open, state.filters));
    if (state.prompts.length) renderPrompts();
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
