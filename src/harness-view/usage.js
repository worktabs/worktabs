// The Dashboard's Usage column: Usage (tokens), Time (work and waits) or PRs (tokens per merged
// pull request), each with tiles, a column chart and lists, drawn from usageModel, timeModel and
// pullModel for the scope above both columns. `request` asks the main process for the data, which
// arrives through update(); `send` sends the PR view's actions (open a pull request, ask GitHub
// again).
/**
 * @param {() => void} request
 * @param {(message: { type: string, key?: string }) => void} send
 */
function createUsagePanel(request, send) {
  const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const panel = byId('overview');
  const column = byId('usage');
  const status = byId('usage-status');
  const views = byId('usage-views');
  const scopes = byId('overview-scope');
  const switches = { period: byId('usage-period'), breakdown: byId('usage-breakdown') };
  const percent = new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 1 });
  const share = new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 0 });
  const rate = new Intl.NumberFormat(pageLanguage, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const whole = new Intl.NumberFormat(pageLanguage, { maximumFractionDigits: 0 });
  const shortDate = new Intl.DateTimeFormat(pageLanguage, { month: 'numeric', day: 'numeric' });
  const longDate = new Intl.DateTimeFormat(pageLanguage, { month: 'long', day: 'numeric', weekday: 'short' });
  const monthName = new Intl.DateTimeFormat(pageLanguage, { month: 'short' });
  const longMonth = new Intl.DateTimeFormat(pageLanguage, { year: 'numeric', month: 'long' });
  const tokens = (n) => usageModel.formatTokens(n);
  const clockTime = new Intl.DateTimeFormat(pageLanguage, { hour: 'numeric', minute: '2-digit' });
  const { icon, agentIcon } = createIcons({ document });
  /** @type {any} */
  let data = null;
  let watching = false;
  let clock;

  const PART_NAMES = { cacheRead: () => t('Cache read'), cacheWrite: () => t('Cache write'), output: () => t('Output'), input: () => t('Input') };
  const TIME_NAMES = { work: () => t('Work'), approval: () => t('Waiting for approval or answer'), prompt: () => t('Waiting for the next prompt') };
  // Each view draws its own [data-view] part of the column; the period and the scope apply to all
  // of them. Another view needs a button in #usage-views, a part and an entry here.
  const VIEWS = { usage: () => drawUsage(), time: () => drawTime(), pulls: () => drawPulls() };

  function node(tag, className = '', text = null) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== null) element.textContent = text;
    return element;
  }

  const chosen = (group) => /** @type {HTMLButtonElement | null} */ (group.querySelector('[aria-pressed=true]'))?.value;
  function press(group, value) {
    for (const button of group.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.value === value));
  }
  for (const group of Object.values(switches)) {
    for (const button of group.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        press(group, button.value);
        draw();
      });
    }
  }
  // The view is a per-viewer convenience, like Activity's period; storage may be unavailable.
  function storedView() {
    try {
      const value = JSON.parse(localStorage.getItem('usageView'));
      return typeof value === 'string' && Object.hasOwn(VIEWS, value) ? value : 'usage';
    } catch {
      return 'usage';
    }
  }
  byId('usage-settings').addEventListener('click', () => send({ type: 'usage-settings' }));
  press(views, storedView());
  for (const button of views.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      press(views, button.value);
      try {
        localStorage.setItem('usageView', JSON.stringify(button.value));
      } catch {
        // Not remembered; the column still follows the choice.
      }
      draw();
    });
  }

  function seriesName(item) {
    if (item.part) return PART_NAMES[item.part]();
    if (item.id === 'other') return t('Other');
    return item.name === null ? t('Unknown folder') : item.name || t('Unknown model');
  }

  // A series' color class: a model's or repository's own (usage.css), else its slot.
  const tone = (item) => (item.color ? `tone-${item.color}` : `slot-${item.slot}`);
  const swatch = (item) => node('i', tone(item));
  // The provider's mark before a model's name. Other and the other charts have none.
  const mark = (item) => (item.provider ? [agentIcon(item.provider)] : []);

  function tile(label, value, sub, unit = '') {
    const box = node('div', 'tile');
    const shown = node('div', 'value');
    shown.append(value, ...(unit ? [node('small', '', unit)] : []));
    box.append(node('div', 'label', label), shown, node('div', 'sub', sub));
    return box;
  }

  const columnDate = (view, key) => (view.monthly ? longMonth : longDate).format(usageModel.dateOf(key));
  const rateText = (value) => (value === null ? '—' : percent.format(value));
  const periodText = (view) => (view.monthly ? t('Last 12 months') : t('Last 30 days'));

  /**
   * A stacked column chart with a legend, a tip on hover or keyboard focus, and arrow keys between
   * its columns. The keyboard stays on its column across redraws.
   * @param {string} id the chart's element, `<name>-chart`, beside `<name>-legend` and `<name>-chart-title`
   */
  function columnChart(id) {
    const chart = byId(id);
    const legend = byId(id.replace(/-chart$/, '-legend'));
    let focusKey = '';
    /** @type {HTMLElement | null} */
    let focusTarget = null;

    /**
     * @param {any} view columns with `key`, `total` and `values` by series; `series` with `slot` or `color`, and
     *   models with `provider`; `top` and `ticks`
     * @param {{ name: (item: any) => string, amount: (value: number) => string, axis: (value: number) => string,
     *   totals: (column: any) => [string, string][] }} format `totals`: the lines under the series in the tip
     */
    function draw(view, format) {
      const refocus = chart.contains(document.activeElement);
      const entry = (item) => {
        const element = node('span');
        element.append(swatch(item), format.name(item));
        return element;
      };
      // Models are grouped by provider behind its mark, so each provider's shades read together.
      const grouped = view.series.some((item) => item.provider);
      legend.classList.toggle('grouped', grouped);
      if (grouped) {
        /** @type {HTMLElement[]} */
        const groups = [];
        let last;
        for (const item of view.series) {
          const provider = item.provider || '';
          if (!groups.length || provider !== last) {
            const group = node('span', 'group');
            if (provider) group.append(agentIcon(provider));
            groups.push(group);
            last = provider;
          }
          groups.at(-1).append(entry(item));
        }
        legend.replaceChildren(...groups);
      } else {
        legend.replaceChildren(...view.series.map(entry));
      }
      const columnLabel = (column) => [columnDate(view, column.key),
        ...view.series.map((item, i) => `${format.name(item)} ${format.amount(column.values[i])}`),
        ...format.totals(column).map(([name, text]) => `${name} ${text}`)].join(', ');

      const yAxis = node('div', 'y-axis');
      yAxis.setAttribute('aria-hidden', 'true');
      const plot = node('div', 'plot');
      for (const value of view.ticks) {
        const height = view.top ? value / view.top * 100 : 0;
        const label = node('span', '', value ? format.axis(value) : '0');
        label.style.bottom = height + '%';
        yAxis.append(label);
        if (value) {
          const line = node('div', 'grid');
          line.style.bottom = height + '%';
          plot.append(line);
        }
      }

      // The details of one column beside it.
      function showTip(column, element) {
        plot.querySelector('.tip')?.remove();
        const tip = node('div', 'tip');
        tip.setAttribute('aria-hidden', 'true');
        tip.append(node('b', '', columnDate(view, column.key)));
        view.series.forEach((item, i) => {
          const line = node('div');
          const name = node('span');
          name.append(swatch(item), ...mark(item), format.name(item));
          line.append(name, format.amount(column.values[i]));
          tip.append(line);
        });
        tip.append(node('hr'));
        format.totals(column).forEach(([name, text], i) => {
          const line = node('div');
          line.append(node('span', '', name), i ? text : node('strong', '', text));
          tip.append(line);
        });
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

      function hideTip() {
        plot.querySelector('.tip')?.remove();
        for (const other of plot.querySelectorAll('.col.hover')) other.classList.remove('hover');
      }

      const columns = node('div', 'columns');
      columns.setAttribute('role', 'group');
      columns.setAttribute('aria-label', byId(id + '-title').textContent);
      const focusable = view.columns.some((item) => item.key === focusKey) ? focusKey : view.columns.at(-1).key;
      const elements = view.columns.map((item, index) => {
        const element = node('div', 'col');
        element.style.height = (view.top ? item.total / view.top * 100 : 0) + '%';
        element.tabIndex = item.key === focusable ? 0 : -1;
        element.setAttribute('role', 'img');
        element.setAttribute('aria-label', columnLabel(item));
        view.series.forEach((series, i) => {
          if (!item.values[i]) return;
          const part = node('div', tone(series));
          part.style.flexGrow = String(item.values[i]);
          element.append(part);
        });
        element.addEventListener('pointerenter', () => showTip(item, element));
        element.addEventListener('pointerleave', () => hideTip());
        element.addEventListener('focus', () => {
          focusKey = item.key;
          showTip(item, element);
        });
        element.addEventListener('blur', () => hideTip());
        element.addEventListener('keydown', (event) => {
          const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: view.columns.length - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          const target = elements[Math.max(0, Math.min(elements.length - 1, next))];
          element.tabIndex = -1;
          target.tabIndex = 0;
          target.focus();
        });
        if (item.key === focusable) focusTarget = element;
        columns.append(element);
        return element;
      });
      plot.append(columns);
      const xAxis = node('div', 'x-axis');
      xAxis.setAttribute('aria-hidden', 'true');
      view.columns.forEach((item, index) => {
        const date = usageModel.dateOf(item.key);
        // Every other month back from this one, or each Monday and today.
        const last = view.columns.length - 1;
        if (view.monthly ? (last - index) % 2 !== 0 : date.getDay() !== 1 && index !== last) return;
        const label = node('span', '', view.monthly ? monthName.format(date) : shortDate.format(date));
        label.style.left = (index + 0.5) / view.columns.length * 100 + '%';
        xAxis.append(label);
      });
      chart.classList.toggle('monthly', view.monthly);
      chart.replaceChildren(yAxis, plot, node('div'), xAxis);
      // Keep keyboard focus on the chart when a live update redraws it.
      if (refocus) focusTarget?.focus();
    }
    return { draw };
  }

  /**
   * A ranked list: a name, a bar for `value(item)`, then the `columns`: the first an amount, the
   * rest muted. A list with three columns takes the `wide` class (usage.css).
   * @param {string} id @param {any[]} items
   * @param {{ name: (item: any) => string, value: (item: any) => number,
   *   columns: { head: string, cell: (item: any) => string | Node }[],
   *   none: string, before?: (item: any) => Node[] }} options `none`: shown without items;
   *   `before`: shown before the name, such as a provider's mark
   */
  function drawRank(id, items, { name, value, columns, none, before = () => [] }) {
    const list = byId(id);
    const head = [node('span', 'head'), node('span', 'head'), ...columns.map((column) => node('span', 'head number', column.head))];
    const top = (items.length && value(items[0])) || 1;
    const rows = items.flatMap((item) => {
      const track = node('span', 'meter');
      const fill = node('span', 'meter-fill');
      fill.style.width = value(item) / top * 100 + '%';
      track.append(fill);
      const label = name(item);
      const title = node('span', 'name');
      title.title = label;
      title.append(...before(item), label);
      const cells = columns.map(({ cell }, i) => {
        const element = node('span', i ? 'number muted' : 'number');
        element.append(cell(item));
        return element;
      });
      return [title, track, ...cells];
    });
    list.classList.toggle('wide', columns.length > 2);
    list.replaceChildren(...(items.length ? [...head, ...rows] : [node('span', 'none', none)]));
  }

  // ---- Usage --------------------------------------------------------------------------------

  const tokenChart = columnChart('usage-chart');

  function drawUsageTiles(view) {
    const { today, month, recent, hitRate } = view.tiles;
    const total = Object.values(recent.agents).reduce((sum, n) => sum + n, 0);
    const part = (n) => share.format(total ? n / total : 0);
    // Claude Code's and Codex's shares are one string to translate; another agent's follows it.
    const { claude, codex, ...others } = recent.agents;
    const shares = [t('Claude Code {claude} · Codex {codex}', { claude: part(claude), codex: part(codex) }),
      ...Object.entries(others).map(([agent, n]) => `${AGENT_NAMES[agent].label} ${part(n)}`)].join(' · ');
    byId('usage-tiles').replaceChildren(
      tile(t('Today'), tokens(today.total), t('Excluding cache reads {tokens}', { tokens: tokens(today.total - today.cacheRead) })),
      tile(t('This month ({from}–{to})', { from: shortDate.format(usageModel.dateOf(month.from)), to: shortDate.format(usageModel.dateOf(view.today)) }),
        tokens(month.total), t('Daily average {tokens}', { tokens: tokens(month.average) })),
      tile(periodText(view), tokens(recent.total), shares),
      tile(t('Cache hit rate'), hitRate === null ? '—' : rate.format(hitRate * 100), t('Share of input read from the cache'), hitRate === null ? '' : '%'),
    );
  }

  function drawTokenRank(id, items, name) {
    const amount = (item) => {
      const element = node('span');
      element.append(tokens(item.total) + ' ', node('small', '', share.format(item.share)));
      return element;
    };
    drawRank(id, items, {
      name, value: (item) => item.total, before: mark, none: t('No token usage in this scope yet.'),
      columns: [
        { head: t('Tokens'), cell: amount },
        { head: t('Hit rate'), cell: (item) => rateText(item.hitRate) },
      ],
    });
  }

  function drawUsage() {
    const body = byId('usage-body');
    const error = data.error || data.usageError;
    if (error || !Array.isArray(data.rows)) {
      status.textContent = error ? t('Could not read token usage. {error}', { error }) : '';
      body.hidden = true;
      return;
    }
    const period = chosen(switches.period) === 'monthly' ? 'monthly' : 'daily';
    const breakdown = /** @type {'type' | 'model' | 'repo'} */ (chosen(switches.breakdown) || 'type');
    const view = usageModel.summarize(data, { scope: chosen(scopes) || 'all', period, breakdown });
    const span = periodText(view);
    byId('usage-chart-title').textContent = t('Tokens · {period}', { period: span });
    byId('usage-models-title').textContent = t('By model · {period}', { period: span });
    byId('usage-repos-title').textContent = t('By repository · {period}', { period: span });
    status.textContent = data.reading ? t('Reading agent logs…') : view.empty ? t('No token usage in this scope yet.') : '';
    body.hidden = false;
    drawUsageTiles(view);
    tokenChart.draw(view, {
      name: seriesName, amount: tokens, axis: tokens,
      totals: (item) => [[t('Total'), tokens(item.total)], [t('Cache hit rate'), rateText(item.hitRate)]],
    });
    drawTokenRank('usage-models', view.models, (item) => item.name || t('Unknown model'));
    drawTokenRank('usage-repos', view.repos, (item) => item.name === null ? t('Unknown folder') : item.name);
  }

  // ---- Time ---------------------------------------------------------------------------------

  const timeChart = columnChart('time-chart');
  const HOUR = timeModel.HOUR;
  const hours = (ms) => rate.format(ms / HOUR);
  // A duration for the tip and the list: minutes under an hour, else hours to a tenth.
  const duration = (ms) => (ms < HOUR ? t('{minutes} min', { minutes: whole.format(ms / 60000) }) : t('{hours} h', { hours: hours(ms) }));
  // Minutes from seconds, to a tenth under ten minutes.
  const minutes = (seconds) => (seconds < 600 ? rate : whole).format(seconds / 60);
  // The y-axis in hours, or in minutes below one hour.
  const axisHours = (value) => (value >= 1 ? t('{hours}h', { hours: String(value) }) : t('{minutes}m', { minutes: String(Math.round(value * 60)) }));

  function drawTimeTiles(view) {
    const { work, workPerDay, waiting, waitingShare, approvalMedian, approvalsPerDay, promptMedian } = view.tiles;
    byId('time-tiles').replaceChildren(
      tile(t('Work · {period}', { period: periodText(view) }), hours(work), t('{hours} h a day on average', { hours: hours(workPerDay) }), t('h')),
      tile(t('Time waiting for you'), hours(waiting), waitingShare === null ? '—' : t('{share} of work time', { share: share.format(waitingShare) }), t('h')),
      tile(t('Reply to approvals and questions'), approvalMedian === null ? '—' : minutes(approvalMedian),
        t('Median · {count} a day', { count: rate.format(approvalsPerDay) }), approvalMedian === null ? '' : t('min')),
      tile(t('Until the next prompt'), promptMedian === null ? '—' : minutes(promptMedian),
        t('Median · after a finished turn'), promptMedian === null ? '' : t('min')),
    );
  }

  function drawTime() {
    const body = byId('time-body');
    const time = data.time;
    if (data.error || !time || !Array.isArray(time.rows)) {
      status.textContent = data.error ? t('Could not read token usage. {error}', { error: data.error }) : '';
      body.hidden = true;
      return;
    }
    const period = chosen(switches.period) === 'monthly' ? 'monthly' : 'daily';
    const view = timeModel.summarize(time, data.today, { scope: chosen(scopes) || 'all', period });
    const span = periodText(view);
    byId('time-chart-title').textContent = t('Time · {period}', { period: span });
    byId('time-repos-title').textContent = t('Waiting by repository · {period}', { period: span });
    status.textContent = data.timeError ? t('Could not read the saved times. {error}', { error: data.timeError })
      : view.empty ? t('No observed time in this scope yet.') : '';
    body.hidden = false;
    drawTimeTiles(view);
    timeChart.draw(view, {
      name: (item) => TIME_NAMES[item.id](), amount: (value) => duration(value * HOUR), axis: axisHours,
      totals: (item) => [[t('Total'), duration(item.total * HOUR)],
        [t('Waiting share'), item.work ? share.format((item.approval + item.prompt) / item.work) : '—']],
    });
    drawRank('time-repos', view.repos, {
      name: (item) => item.name === null ? t('Unknown folder') : item.name,
      value: (item) => item.waiting, none: t('No waiting time in this scope yet.'),
      columns: [
        { head: t('Wait time'), cell: (item) => duration(item.waiting) },
        { head: t('Share of work'), cell: (item) => item.share === null ? '—' : share.format(item.share) },
      ],
    });
  }

  // ---- PRs ----------------------------------------------------------------------------------

  const pullChart = columnChart('pull-chart');
  // The list shows this many until "Show all".
  const SHOWN_PULLS = 10;
  let allPulls = false;
  const pullCount = (count) => (count === 1 ? t('1 PR') : t('{count} PRs', { count }));
  byId('pull-refresh').addEventListener('click', () => {
    byId('pull-status-text').textContent = t('Asking GitHub for merged PRs…');
    send({ type: 'usage-pulls' });
  });
  byId('pull-more').addEventListener('click', () => {
    allPulls = !allPulls;
    draw();
  });

  // What GitHub said for the scope's repositories, then when it was asked.
  function pullStatus(view, asking) {
    const names = (status) => view.status.filter((item) => item.status === status)
      .map((item) => item.name === null ? t('Unknown folder') : item.name).join(', ');
    const lines = [];
    if (asking) lines.push(t('Asking GitHub for merged PRs…'));
    const said = {
      'no-gh': (repos) => t('gh is not installed for {repos}. Their tokens count as not in a merged PR.', { repos }),
      'signed-out': (repos) => t('gh is not signed in for {repos}. Their tokens count as not in a merged PR.', { repos }),
      'not-github': (repos) => t('Not on GitHub: {repos}. Their tokens count as not in a merged PR.', { repos }),
      error: (repos) => t('Could not reach GitHub for {repos}. Showing saved answers.', { repos }),
    };
    for (const [status, text] of Object.entries(said)) {
      const repos = names(status);
      if (repos) lines.push(text(repos));
    }
    const checked = view.status.filter((item) => item.status === 'ok').map((item) => item.checkedAt);
    if (!asking && checked.length) lines.push(t('Merged PRs as of {time}.', { time: clockTime.format(Math.min(...checked)) }));
    byId('pull-status-text').textContent = lines.join(' ');
  }

  // The fix rounds tile: the mean of the PRs whose fix rounds are known, and how many those are
  // when not all.
  function roundsSub(view, roundsFrom) {
    const { count, rounds, roundsKnown } = view.tiles;
    if (rounds === null) {
      return roundsFrom ? t('Counted from {date}', { date: shortDate.format(usageModel.dateOf(roundsFrom)) }) : t('Average per PR');
    }
    return roundsKnown < count ? t('Average of {known} of {count} PRs', { known: whole.format(roundsKnown), count: whole.format(count) })
      : t('Average per PR');
  }

  function drawPullTiles(view, roundsFrom) {
    const { count, median, max, outside, outsideShare, rounds } = view.tiles;
    const ofAll = (value) => (value === null ? '—' : t('{share} of all tokens', { share: share.format(value) }));
    byId('pull-tiles').replaceChildren(
      tile(t('Merged PRs'), whole.format(count), periodText(view)),
      tile(t('Per PR'), median === null ? '—' : tokens(median), max === null ? t('Median') : t('Median · max {tokens}', { tokens: tokens(max) })),
      tile(t('Not in a merged PR'), tokens(outside), ofAll(outsideShare)),
      tile(t('Fix rounds'), rounds === null ? '—' : rate.format(rounds), roundsSub(view, roundsFrom)),
    );
  }

  // A chip of a PR's rework (pullModel.chips): amber or red with its icon when it stands out,
  // quiet otherwise. The words say what it counts, so the color is never all there is.
  const CHIPS = {
    rounds: { icon: 'refresh', tone: 'many', text: (count) => (count === 1 ? t('1 fix round') : t('{count} fix rounds', { count })) },
    ci: { icon: 'checkFailed', tone: 'failed', text: (count) => (count === 1 ? t('1 CI failure') : t('{count} CI failures', { count })) },
    pushes: { icon: 'unpushed', tone: 'many', text: (count) => (count === 1 ? t('1 push after opening') : t('{count} pushes after opening', { count })) },
  };
  function reworkChip({ kind, count, alert }) {
    const { icon: name, tone, text } = CHIPS[kind];
    const chip = node('span', `hold rework ${alert ? tone : 'quiet'}`);
    // No CI failure is a pass, not a quiet cross.
    chip.append(icon(kind === 'ci' && count === 0 ? 'checkPassed' : name), text(count));
    return chip;
  }

  // A merged pull request: its number and title, which open it on GitHub, its tokens, a bar, and
  // its repository, day and rework under them. Rework that is not known has no chip.
  function pullRow(pull, top) {
    const row = node('div', 'pull');
    const first = node('div', 'pull-line');
    const link = /** @type {HTMLButtonElement} */ (node('button', 'pull-link'));
    link.type = 'button';
    link.title = t('Open PR #{number} on GitHub', { number: pull.number });
    const number = node('span', 'pull-number');
    number.append(icon('pullMerged'), `#${pull.number}`);
    link.append(number, node('span', 'pull-title', pull.title));
    link.addEventListener('click', () => send({ type: 'usage-pull', key: pull.key }));
    first.append(link, node('span', 'pull-tokens', tokens(pull.tokens)));
    const track = node('span', 'meter');
    const fill = node('span', 'meter-fill');
    fill.style.width = pull.tokens / top * 100 + '%';
    track.append(fill);
    const second = node('div', 'pull-line pull-meta');
    second.append(node('span', '', pull.name === null ? t('Unknown folder') : pull.name),
      node('span', '', t('Merged {date}', { date: shortDate.format(usageModel.dateOf(pull.merged)) })),
      ...pullModel.chips(pull).filter((chip) => chip.count !== null).map(reworkChip));
    row.append(first, track, second);
    return row;
  }

  function drawPulls() {
    const body = byId('pull-body');
    const pulls = data.pulls;
    byId('pull-status').hidden = true;
    const error = data.error || data.usageError;
    if (error || !pulls || !Array.isArray(pulls.rows)) {
      status.textContent = error ? t('Could not read token usage. {error}', { error }) : '';
      body.hidden = true;
      return;
    }
    const period = chosen(switches.period) === 'monthly' ? 'monthly' : 'daily';
    const view = pullModel.summarize(pulls, data.today, { scope: chosen(scopes) || 'all', period });
    const span = periodText(view);
    status.textContent = data.reading ? t('Reading agent logs…') : view.empty ? t('No token usage in this scope yet.') : '';
    byId('pull-status').hidden = view.empty;
    pullStatus(view, pulls.asking);
    body.hidden = false;
    drawPullTiles(view, pulls.roundsFrom || '');
    byId('pull-chart-card').hidden = !view.monthly;
    if (view.monthly) {
      byId('pull-chart-title').textContent = t('Tokens per PR · {period}', { period: span });
      pullChart.draw(view, {
        name: () => t('Median per PR'), amount: tokens, axis: tokens,
        totals: (item) => [[t('Merged PRs'), whole.format(item.count)]],
      });
    }
    byId('pull-list-title').textContent = t('PRs with the most tokens · {period}', { period: span });
    const shown = allPulls ? view.merged : view.merged.slice(0, SHOWN_PULLS);
    const top = view.merged[0]?.tokens || 1;
    byId('pull-list').replaceChildren(...(shown.length ? shown.map((pull) => pullRow(pull, top))
      : [node('span', 'none', t('No merged PRs with tokens in this scope yet.'))]));
    const more = byId('pull-more');
    more.hidden = view.merged.length <= SHOWN_PULLS;
    more.textContent = allPulls ? t('Show fewer') : t('Show all {count}', { count: view.merged.length });
    byId('pull-repos-title').textContent = t('Per PR by repository · {period}', { period: span });
    drawRank('pull-repos', view.repos, {
      name: (item) => item.name === null ? t('Unknown folder') : item.name,
      value: (item) => item.median || 0, none: t('No token usage in this scope yet.'),
      columns: [
        { head: t('Median'), cell: (item) => item.median === null ? '—' : tokens(item.median) },
        { head: t('PRs'), cell: (item) => pullCount(item.count) },
        { head: t('Fix rounds'), cell: (item) => item.rounds === null ? '—' : rate.format(item.rounds) },
      ],
    });
  }

  function draw() {
    if (panel.hidden || !data) return;
    const view = chosen(views) || 'usage';
    const off = data.usageFromLogs === false && view !== 'time';
    byId('usage-consent').hidden = !off;
    switches.period.hidden = off;
    for (const part of /** @type {NodeListOf<HTMLElement>} */ (column.querySelectorAll('[data-view]'))) part.hidden = off || part.dataset.view !== view;
    if (off) {
      status.textContent = '';
      return;
    }
    VIEWS[view]();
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
