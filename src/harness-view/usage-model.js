// What the Dashboard's Usage column shows, summed from the rows the main process sends
// (src/usage/usage-view.js) for a scope, a period and a breakdown. Shared by the page and the
// unit tests: no DOM here.
const usageModel = (() => {
  // Bottom to top in a column: the order of the chart's colors.
  const PARTS = ['cacheRead', 'cacheWrite', 'output', 'input'];
  // Where each field of a row is, as usageRows sends it: these, then the tokens of each part. The
  // Time and PR views' rows have other layouts.
  const ROW = { day: 0, repo: 1, model: 2, agent: 3, flags: 4 };
  const COLUMN = { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 };
  // The chart names four models or repositories at most. The rest share one "Other".
  const SLOTS = 4;
  // A model takes a shade of its provider's color (usage.css), and each provider with colors there
  // has two. A provider's further models, and those of a provider without colors, join "Other".
  const SHADES = { claude: 2, codex: 2 };

  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const dateOf = (day) => {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date || 1);
  };
  const shiftDay = (day, by) => {
    const date = dateOf(day);
    date.setDate(date.getDate() + by);
    return dayKey(date);
  };
  const monthOf = (day) => day.slice(0, 7);
  const shiftMonth = (month, by) => {
    const date = dateOf(month + '-01');
    date.setMonth(date.getMonth() + by);
    return dayKey(date).slice(0, 7);
  };

  // Scope flags come from repoIndex in usage-view.js. Each view stores them in its own column.
  const inScope = (flags, scope) => (scope === 'repo' ? (flags & 1) !== 0 : scope === 'worktree' ? (flags & 2) !== 0 : true);

  // The PR view draws a chart only for months. For days it needs just the start of the period.
  function periodRange(today, period, { dailyColumns = true } = {}) {
    const monthly = period === 'monthly';
    const keys = monthly
      ? Array.from({ length: 12 }, (_, i) => shiftMonth(monthOf(today), i - 11))
      : Array.from({ length: dailyColumns ? 30 : 1 }, (_, i) => shiftDay(today, i - 29));
    const first = monthly ? keys[0] + '-01' : keys[0];
    const inPeriod = (day) => day >= first && day <= today;
    return { monthly, keys, first, inPeriod };
  }

  function emptySum() {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  }

  const rowTotal = (row) => PARTS.reduce((total, part) => total + row[COLUMN[part]], 0);

  function addRow(sum, row) {
    for (const part of PARTS) sum[part] += row[COLUMN[part]];
    sum.total += rowTotal(row);
    return sum;
  }

  // The share of input read from the cache: cache reads over everything sent as input (reads,
  // writes and the rest). null without input.
  function hitRate(sum) {
    const input = sum.cacheRead + sum.cacheWrite + sum.input;
    return input ? sum.cacheRead / input : null;
  }

  // "1.5M", "819M", "2.25B": three significant digits at most, as the tiles and lists show them.
  function formatTokens(n) {
    for (const [size, unit] of /** @type {const} */ ([[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']])) {
      if (n < size) continue;
      const value = n / size;
      return String(value >= 100 ? Math.round(value) : Number(value.toFixed(value >= 10 ? 1 : 2))) + unit;
    }
    return String(Math.round(n));
  }

  /**
   * Round steps for a chart's axis: 1, 2, 2.5 or 5 times a power of ten, about four of them.
   * @param {number} max
   * @param {number} [least] the smallest step, for what is counted in whole numbers
   */
  function axis(max, least = 0) {
    if (!(max > 0)) return { top: 0, ticks: [0] };
    const rough = max / 4;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = Math.max(least, [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough) || 10 * power);
    const top = Math.ceil(max / step) * step;
    const ticks = [];
    for (let i = 0; i * step <= top + step / 2; i++) ticks.push(i * step);
    return { top, ticks };
  }

  /**
   * @param {{ today: string, repos: string[], models: string[], providers: string[], rows: any[][] }} data
   * @param {{ scope?: string, period?: 'daily' | 'monthly', breakdown?: 'type' | 'model' | 'repo' }} options
   */
  function summarize(data, { scope = 'all', period = 'daily', breakdown = 'type' } = {}) {
    const { today } = data;
    const { monthly, keys, inPeriod } = periodRange(today, period);
    const rows = data.rows.filter((row) => inScope(row[ROW.flags], scope));
    const recent = rows.filter((row) => inPeriod(row[ROW.day]));
    const columnOf = (row) => (monthly ? monthOf(row[ROW.day]) : row[ROW.day]);

    const todaySum = rows.filter((row) => row[ROW.day] === today).reduce(addRow, emptySum());
    const monthStart = monthOf(today) + '-01';
    const monthSum = rows.filter((row) => row[ROW.day] >= monthStart && row[ROW.day] <= today).reduce(addRow, emptySum());
    const elapsed = Number(today.slice(8, 10));
    const recentSum = recent.reduce(addRow, emptySum());
    // The agents the rows name by index (usage-view.js).
    const providers = data.providers;
    const byAgent = (index) => recent.filter((row) => row[ROW.agent] === index).reduce(addRow, emptySum()).total;
    const agents = Object.fromEntries(providers.map((name, i) => [name, byAgent(i)]));
    // A model's provider: the agent that spent most of its tokens in the period.
    const spent = new Map();
    for (const row of recent) {
      const byProvider = spent.get(row[ROW.model]) || new Map();
      byProvider.set(row[ROW.agent], (byProvider.get(row[ROW.agent]) || 0) + rowTotal(row));
      spent.set(row[ROW.model], byProvider);
    }
    const providerOf = (id) => {
      const [index] = [...(spent.get(id) || [])].sort((a, b) => b[1] - a[1])[0] || [];
      return providers[index] ?? null;
    };

    // A model or repository, with its tokens over the period.
    const rank = (column) => {
      const totals = new Map();
      for (const row of recent) totals.set(row[column], addRow(totals.get(row[column]) || emptySum(), row));
      return [...totals].map(([id, sum]) => ({ id, ...sum, share: recentSum.total ? sum.total / recentSum.total : 0, hitRate: hitRate(sum) }))
        .filter((item) => item.total > 0)
        .sort((a, b) => b.total - a.total || String(a.id).localeCompare(String(b.id)));
    };
    const models = rank(ROW.model).map((item) => ({ ...item, name: data.models[item.id] || '', provider: providerOf(item.id) }));
    const repos = rank(ROW.repo).map((item) => ({ ...item, name: item.id >= 0 ? data.repos[item.id] : null }));

    // The stacks: the token types; the largest models, grouped by provider in a shade of its color;
    // or the largest repositories, in colors of their own by rank. `color` names the class of a
    // model or repository; the others use their slot. Repositories keep no color of their own.
    /** @type {{ id: string, name: string | null, slot: number, color?: string, provider?: string | null, part?: string, match?: (row: any[]) => boolean }[]} */
    let series;
    if (breakdown === 'type') {
      series = PARTS.map((part, slot) => ({ id: part, name: part, part, slot }));
    } else {
      const model = breakdown === 'model';
      const ranked = model ? models : repos;
      const column = model ? ROW.model : ROW.repo;
      /** @type {{ item: any, color: string }[]} */
      let shown;
      if (model) {
        const used = new Map();
        shown = [];
        for (const item of ranked) {
          const shade = used.get(item.provider) || 0;
          if (shown.length === SLOTS || !(shade < (SHADES[item.provider] || 0))) continue;
          used.set(item.provider, shade + 1);
          shown.push({ item, color: `${item.provider}-${shade}` });
        }
        // A provider's models sit together, providers in their order; the sort keeps the ranks.
        shown.sort((a, b) => providers.indexOf(a.item.provider) - providers.indexOf(b.item.provider));
      } else {
        shown = ranked.slice(0, SLOTS).map((item, i) => ({ item, color: `repo-${i}` }));
      }
      const named = new Set(shown.map(({ item }) => item.id));
      series = shown.map(({ item, color }, slot) => ({
        id: String(item.id), name: item.name, slot, color, ...(model ? { provider: item.provider } : {}),
        match: (row) => row[column] === item.id,
      }));
      if (ranked.length > shown.length) series.push({ id: 'other', name: 'other', slot: SLOTS, match: (row) => !named.has(row[column]) });
    }

    const byColumn = Map.groupBy(recent, columnOf);
    const columns = keys.map((key) => {
      const sum = emptySum();
      const values = series.map(() => 0);
      for (const row of byColumn.get(key) || []) {
        addRow(sum, row);
        series.forEach((item, i) => {
          if (item.part) values[i] += row[COLUMN[item.part]];
          else if (item.match(row)) values[i] += rowTotal(row);
        });
      }
      return { key, ...sum, hitRate: hitRate(sum), values };
    });
    const { top, ticks } = axis(Math.max(0, ...columns.map((column) => column.total)));

    return {
      today, monthly, keys,
      tiles: {
        today: todaySum,
        month: { ...monthSum, from: monthStart, average: monthSum.total / elapsed },
        recent: { ...recentSum, agents },
        hitRate: hitRate(recentSum),
      },
      series, columns, top, ticks, models, repos,
      empty: recentSum.total === 0 && todaySum.total === 0,
    };
  }

  return { PARTS, summarize, hitRate, formatTokens, axis, shiftDay, shiftMonth, dateOf, inScope, periodRange };
})();
if (typeof module === 'object') module.exports = usageModel;
