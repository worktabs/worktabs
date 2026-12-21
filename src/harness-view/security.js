// The Security view: outbound connections as they happen (the Live tab), laid in the tab area like
// the Dashboard, in the colors of the VS Code theme (security.css). What it shows comes from the
// main process (src/network/security-feed.js): the decisions kept in memory and the connections
// the core relays that have not ended. The counting is in security-model.js. Approvals, rules
// made from a row and the Report tab come later (#372); a connection the core holds for an answer
// is only shown as PENDING here.

/**
 * @param {{ host: any, schedule?: (fn: () => void, ms: number) => any, now?: () => number }} options
 */
function createSecurityView({ host, schedule = (fn, ms) => setTimeout(fn, ms), now = () => Date.now() }) {
  const model = securityModel;
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  // As many rows as activity.js keeps; the feed draws the newest of them.
  const KEPT = 1000;
  const DRAWN = 200;
  const whole = new Intl.NumberFormat(pageLanguage, { maximumFractionDigits: 0 });
  const clock = new Intl.DateTimeFormat(pageLanguage, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

  const state = {
    visible: false, paused: false,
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
  };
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
    render();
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
    soon();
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

  // ---- Wiring ------------------------------------------------------------------------------------

  function render() {
    if (!state.visible) return;
    renderHeader();
    renderLive();
  }

  /** @param {Partial<typeof state.filters>} change */
  function setFilters(change) {
    state.filters = { ...state.filters, ...change };
    render();
  }

  for (const key of model.SOURCE_KEYS) {
    $(`sec-filter-${key}`).addEventListener('change', (event) => setFilters({ [key]: /** @type {HTMLSelectElement} */ (event.target).value }));
  }
  $('sec-filter-destination').addEventListener('input', (event) => {
    state.filters = { ...state.filters, destination: /** @type {HTMLInputElement} */ (event.target).value };
    soon();
  });
  $('sec-search').addEventListener('input', (event) => {
    state.filters = { ...state.filters, search: /** @type {HTMLInputElement} */ (event.target).value };
    soon();
  });
  for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.sec-chips button'))) {
    chip.addEventListener('click', () => {
      const on = state.filters.outcomes.includes(chip.value);
      setFilters({ outcomes: on ? state.filters.outcomes.filter((value) => value !== chip.value) : [...state.filters.outcomes, chip.value] });
    });
  }
  $('sec-filter-reset').addEventListener('click', () => {
    /** @type {HTMLInputElement} */ ($('sec-filter-destination')).value = '';
    /** @type {HTMLInputElement} */ ($('sec-search')).value = '';
    state.filters = model.defaultFilters();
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
  host.onSecurity?.(onEvent);

  // The open connections' elapsed time.
  function tick() {
    tickTimer = null;
    if (!state.visible) return;
    if (state.open.length) renderActive(model.filterOpen(state.open, state.filters));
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
