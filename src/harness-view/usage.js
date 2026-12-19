// The Dashboard's Usage column: tiles, a stacked column chart and lists by model and repository,
// drawn from usageModel for the scope above both columns. `request` asks the main process for the
// data, which arrives through update().
function createUsagePanel(request) {
  const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = byId('overview');
  const status = byId('usage-status');
  const body = byId('usage-body');
  const tiles = byId('usage-tiles');
  const legend = byId('usage-legend');
  const chart = byId('usage-chart');
  const scopes = byId('overview-scope');
  const switches = { period: byId('usage-period'), breakdown: byId('usage-breakdown') };
  const percent = new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 1 });
  const share = new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 0 });
  const rate = new Intl.NumberFormat(pageLanguage, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const shortDate = new Intl.DateTimeFormat(pageLanguage, { month: 'numeric', day: 'numeric' });
  const longDate = new Intl.DateTimeFormat(pageLanguage, { month: 'long', day: 'numeric', weekday: 'short' });
  const monthName = new Intl.DateTimeFormat(pageLanguage, { month: 'short' });
  const longMonth = new Intl.DateTimeFormat(pageLanguage, { year: 'numeric', month: 'long' });
  const tokens = (n) => usageModel.formatTokens(n);
  /** @type {any} */
  let data = null;
  let watching = false;
  let clock;
  // The column the keyboard is on, kept across redraws.
  let focusKey = '';
  /** @type {HTMLElement | null} */
  let focusTarget = null;

  const PART_NAMES = { cacheRead: () => t('Cache read'), cacheWrite: () => t('Cache write'), output: () => t('Output'), input: () => t('Input') };

  function node(tag, className = '', text = null) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== null) element.textContent = text;
    return element;
  }

  const chosen = (group) => /** @type {HTMLButtonElement | null} */ (group.querySelector('[aria-pressed=true]'))?.value;
  for (const group of Object.values(switches)) {
    for (const button of group.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        for (const other of group.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button));
        draw();
      });
    }
  }
  // overview.js marks the chosen scope first: its listener was added first.
  for (const button of scopes.querySelectorAll('button')) button.addEventListener('click', () => draw());

  function seriesName(item) {
    if (item.part) return PART_NAMES[item.part]();
    if (item.slot >= 4) return t('Other');
    return item.name === null ? t('Unknown folder') : item.name || t('Unknown model');
  }

  function tile(label, value, sub, unit = '') {
    const box = node('div', 'tile');
    const shown = node('div', 'value');
    shown.append(value, ...(unit ? [node('small', '', unit)] : []));
    box.append(node('div', 'label', label), shown, node('div', 'sub', sub));
    return box;
  }

  function drawTiles(view) {
    const { today, month, recent, hitRate } = view.tiles;
    const total = recent.agents.claude + recent.agents.codex;
    const part = (n) => share.format(total ? n / total : 0);
    tiles.replaceChildren(
      tile(t('Today'), tokens(today.total), t('Excluding cache reads {tokens}', { tokens: tokens(today.total - today.cacheRead) })),
      tile(t('This month ({from}–{to})', { from: shortDate.format(usageModel.dateOf(month.from)), to: shortDate.format(usageModel.dateOf(view.today)) }),
        tokens(month.total), t('Daily average {tokens}', { tokens: tokens(month.average) })),
      tile(view.monthly ? t('Last 12 months') : t('Last 30 days'), tokens(recent.total),
        t('Claude Code {claude} · Codex {codex}', { claude: part(recent.agents.claude), codex: part(recent.agents.codex) })),
      tile(t('Cache hit rate'), hitRate === null ? '—' : rate.format(hitRate * 100), t('Share of input read from the cache'), hitRate === null ? '' : '%'),
    );
  }

  const columnDate = (view, key) => (view.monthly ? longMonth : longDate).format(usageModel.dateOf(key));
  const rateText = (value) => (value === null ? '—' : percent.format(value));

  function columnLabel(view, column) {
    return [columnDate(view, column.key), ...view.series.map((item, i) => `${seriesName(item)} ${tokens(column.values[i])}`),
      t('Total {tokens}', { tokens: tokens(column.total) }), t('Cache hit rate {rate}', { rate: rateText(column.hitRate) })].join(', ');
  }

  // The details of one column beside it, on hover or keyboard focus.
  function showTip(plot, view, column, element) {
    plot.querySelector('.tip')?.remove();
    const tip = node('div', 'tip');
    tip.setAttribute('aria-hidden', 'true');
    tip.append(node('b', '', columnDate(view, column.key)));
    view.series.forEach((item, i) => {
      const line = node('div');
      const name = node('span');
      const swatch = node('i', `slot-${item.slot}`);
      name.append(swatch, seriesName(item));
      line.append(name, tokens(column.values[i]));
      tip.append(line);
    });
    tip.append(node('hr'));
    const total = node('div');
    total.append(node('span', '', t('Total')), node('strong', '', tokens(column.total)));
    const hit = node('div');
    hit.append(node('span', '', t('Cache hit rate')), rateText(column.hitRate));
    tip.append(total, hit);
    plot.append(tip);
    const box = plot.getBoundingClientRect();
    const at = element.getBoundingClientRect();
    const width = tip.offsetWidth || 180;
    let left = at.left - box.left - width - 8;
    if (left < 0) left = Math.min(at.right - box.left + 8, Math.max(0, box.width - width));
    tip.style.left = left + 'px';
    tip.style.top = '4px';
    for (const other of plot.querySelectorAll('.col.hover')) other.classList.remove('hover');
    element.classList.add('hover');
  }

  function hideTip(plot) {
    plot.querySelector('.tip')?.remove();
    for (const other of plot.querySelectorAll('.col.hover')) other.classList.remove('hover');
  }

  function drawChart(view) {
    legend.replaceChildren(...view.series.map((item) => {
      const entry = node('span');
      entry.append(node('i', `slot-${item.slot}`), seriesName(item));
      return entry;
    }));
    const yAxis = node('div', 'y-axis');
    yAxis.setAttribute('aria-hidden', 'true');
    const plot = node('div', 'plot');
    for (const value of view.ticks) {
      const height = view.top ? value / view.top * 100 : 0;
      const label = node('span', '', value ? tokens(value) : '0');
      label.style.bottom = height + '%';
      yAxis.append(label);
      if (value) {
        const line = node('div', 'grid');
        line.style.bottom = height + '%';
        plot.append(line);
      }
    }
    const columns = node('div', 'columns');
    columns.setAttribute('role', 'group');
    columns.setAttribute('aria-label', byId('usage-chart-title').textContent);
    const focusable = view.columns.some((column) => column.key === focusKey) ? focusKey : view.columns.at(-1).key;
    const elements = view.columns.map((column, index) => {
      const element = node('div', 'col');
      element.style.height = (view.top ? column.total / view.top * 100 : 0) + '%';
      element.tabIndex = column.key === focusable ? 0 : -1;
      element.setAttribute('role', 'img');
      element.setAttribute('aria-label', columnLabel(view, column));
      view.series.forEach((item, i) => {
        if (!column.values[i]) return;
        const part = node('div', `slot-${item.slot}`);
        part.style.flexGrow = String(column.values[i]);
        element.append(part);
      });
      element.addEventListener('pointerenter', () => showTip(plot, view, column, element));
      element.addEventListener('pointerleave', () => hideTip(plot));
      element.addEventListener('focus', () => {
        focusKey = column.key;
        showTip(plot, view, column, element);
      });
      element.addEventListener('blur', () => hideTip(plot));
      element.addEventListener('keydown', (event) => {
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: view.columns.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        const target = elements[Math.max(0, Math.min(elements.length - 1, next))];
        element.tabIndex = -1;
        target.tabIndex = 0;
        target.focus();
      });
      if (column.key === focusable) focusTarget = element;
      columns.append(element);
      return element;
    });
    plot.append(columns);
    const xAxis = node('div', 'x-axis');
    xAxis.setAttribute('aria-hidden', 'true');
    view.columns.forEach((column, index) => {
      const date = usageModel.dateOf(column.key);
      // Every other month back from this one, or each Monday and today.
      const last = view.columns.length - 1;
      if (view.monthly ? (last - index) % 2 !== 0 : date.getDay() !== 1 && index !== last) return;
      const label = node('span', '', view.monthly ? monthName.format(date) : shortDate.format(date));
      label.style.left = (index + 0.5) / view.columns.length * 100 + '%';
      xAxis.append(label);
    });
    chart.classList.toggle('monthly', view.monthly);
    chart.replaceChildren(yAxis, plot, node('div'), xAxis);
  }

  function drawRank(id, items, name) {
    const list = byId(id);
    const head = [node('span', 'head'), node('span', 'head'), node('span', 'head number', t('Tokens')), node('span', 'head number', t('Hit rate'))];
    const top = items[0]?.total || 1;
    const rows = items.flatMap((item) => {
      const track = node('span', 'meter');
      const fill = node('span', 'meter-fill');
      fill.style.width = item.total / top * 100 + '%';
      track.append(fill);
      const label = name(item);
      const amount = node('span', 'number');
      amount.append(tokens(item.total) + ' ', node('small', '', share.format(item.share)));
      return [Object.assign(node('span', 'name', label), { title: label }), track, amount, node('span', 'number muted', rateText(item.hitRate))];
    });
    list.replaceChildren(...(items.length ? [...head, ...rows] : [node('span', 'none', t('No token usage in this scope yet.'))]));
  }

  function draw() {
    if (panel.hidden || !data) return;
    if (data.error || !Array.isArray(data.rows)) {
      status.textContent = data.error ? t('Could not read token usage. {error}', { error: data.error }) : '';
      body.hidden = true;
      return;
    }
    const period = chosen(switches.period) === 'monthly' ? 'monthly' : 'daily';
    const breakdown = /** @type {'type' | 'model' | 'repo'} */ (chosen(switches.breakdown) || 'type');
    const view = usageModel.summarize(data, { scope: chosen(scopes) || 'all', period, breakdown });
    const span = view.monthly ? t('Last 12 months') : t('Last 30 days');
    byId('usage-chart-title').textContent = t('Tokens · {period}', { period: span });
    byId('usage-models-title').textContent = t('By model · {period}', { period: span });
    byId('usage-repos-title').textContent = t('By repository · {period}', { period: span });
    status.textContent = data.reading ? t('Reading agent logs…') : view.empty ? t('No token usage in this scope yet.') : '';
    body.hidden = false;
    // Keep keyboard focus on the chart when a live update redraws it.
    const refocus = chart.contains(document.activeElement);
    drawTiles(view);
    drawChart(view);
    drawRank('usage-models', view.models, (item) => item.name || t('Unknown model'));
    drawRank('usage-repos', view.repos, (item) => item.name === null ? t('Unknown folder') : item.name);
    if (refocus) focusTarget?.focus();
  }

  return {
    update(next) {
      data = next;
      draw();
    },
    // Ask for the data while the Dashboard is in view: now, and each minute for new usage.
    watch(on) {
      if (watching === on) return;
      watching = on;
      clearInterval(clock);
      if (!on) return;
      request();
      clock = setInterval(request, 60 * 1000);
      draw();
    },
  };
}
