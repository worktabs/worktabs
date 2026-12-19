// What the Dashboard's Usage column shows, summed from the rows the main process sends
// (src/usage/usage-view.js) for a scope, a period and a breakdown. Shared by the page and the
// unit tests: no DOM here.
const usageModel = (() => {
  // Bottom to top in a column: the order of the chart's colors.
  const PARTS = ['cacheRead', 'cacheWrite', 'output', 'input'];
  // Where each part is in a row: [day, repository, model, agent, flags, input, output, cache read, cache write].
  const COLUMN = { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 };
  // The chart has four colors. More models or repositories than that share one "Other".
  const SLOTS = 4;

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

  function emptySum() {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  }

  function addRow(sum, row) {
    for (const part of PARTS) sum[part] += row[COLUMN[part]];
    sum.total += PARTS.reduce((total, part) => total + row[COLUMN[part]], 0);
    return sum;
  }

  // The share of input read from the cache: cache reads over everything sent as input (reads,
  // writes and the rest). null without input.
  function hitRate(sum) {
    const input = sum.cacheRead + sum.cacheWrite + sum.input;
    return input ? sum.cacheRead / input : null;
  }

  const inScope = (row, scope) => (scope === 'repo' ? (row[4] & 1) !== 0 : scope === 'worktree' ? (row[4] & 2) !== 0 : true);

  // "1.5M", "819M", "2.25B": three significant digits at most, as the tiles and lists show them.
  function formatTokens(n) {
    for (const [size, unit] of /** @type {const} */ ([[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']])) {
      if (n < size) continue;
      const value = n / size;
      return String(value >= 100 ? Math.round(value) : Number(value.toFixed(value >= 10 ? 1 : 2))) + unit;
    }
    return String(Math.round(n));
  }

  // Round steps for the y-axis: 1, 2, 2.5 or 5 times a power of ten, about four of them.
  function axis(max) {
    if (!(max > 0)) return { top: 0, ticks: [0] };
    const rough = max / 4;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough) || 10 * power;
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
    const rows = data.rows.filter((row) => inScope(row, scope));
    const monthly = period === 'monthly';
    // The columns: the last 30 days, or the last 12 months, oldest first.
    const keys = monthly
      ? Array.from({ length: 12 }, (_, i) => shiftMonth(monthOf(today), i - 11))
      : Array.from({ length: 30 }, (_, i) => shiftDay(today, i - 29));
    const first = monthly ? keys[0] + '-01' : keys[0];
    const recent = rows.filter((row) => row[0] >= first && row[0] <= today);
    const columnOf = (row) => (monthly ? monthOf(row[0]) : row[0]);

    const todaySum = rows.filter((row) => row[0] === today).reduce(addRow, emptySum());
    const monthStart = monthOf(today) + '-01';
    const monthSum = rows.filter((row) => row[0] >= monthStart && row[0] <= today).reduce(addRow, emptySum());
    const elapsed = Number(today.slice(8, 10));
    const recentSum = recent.reduce(addRow, emptySum());
    const byAgent = (index) => recent.filter((row) => row[3] === index).reduce(addRow, emptySum()).total;
    const agents = Object.fromEntries((data.providers || ['claude', 'codex']).map((name, i) => [name, byAgent(i)]));

    // A model or repository, with its tokens over the period.
    const rank = (column) => {
      const totals = new Map();
      for (const row of recent) totals.set(row[column], addRow(totals.get(row[column]) || emptySum(), row));
      return [...totals].map(([id, sum]) => ({ id, ...sum, share: recentSum.total ? sum.total / recentSum.total : 0, hitRate: hitRate(sum) }))
        .filter((item) => item.total > 0)
        .sort((a, b) => b.total - a.total || String(a.id).localeCompare(String(b.id)));
    };
    const models = rank(2).map((item) => ({ ...item, name: data.models[item.id] || '' }));
    const repos = rank(1).map((item) => ({ ...item, name: item.id >= 0 ? data.repos[item.id] : null }));

    // The stacks: the token types, or the largest models or repositories in their order.
    /** @type {{ id: string, name: string | null, slot: number, part?: string, match?: (row: any[]) => boolean }[]} */
    let series;
    if (breakdown === 'type') {
      series = PARTS.map((part, slot) => ({ id: part, name: part, part, slot }));
    } else {
      const ranked = breakdown === 'model' ? models : repos;
      const column = breakdown === 'model' ? 2 : 1;
      const shown = ranked.length > SLOTS ? ranked.slice(0, SLOTS) : ranked;
      const named = new Set(shown.map((item) => item.id));
      series = shown.map((item, slot) => ({ id: String(item.id), name: item.name, slot, match: (row) => row[column] === item.id }));
      if (ranked.length > shown.length) series.push({ id: 'other', name: 'other', slot: SLOTS, match: (row) => !named.has(row[column]) });
    }

    const columns = keys.map((key) => {
      const sum = emptySum();
      const values = series.map(() => 0);
      for (const row of recent) {
        if (columnOf(row) !== key) continue;
        addRow(sum, row);
        series.forEach((item, i) => {
          if (item.part) values[i] += row[COLUMN[item.part]];
          else if (item.match(row)) values[i] += PARTS.reduce((total, part) => total + row[COLUMN[part]], 0);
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

  return { PARTS, summarize, hitRate, formatTokens, axis, shiftDay, shiftMonth, dateOf };
})();
if (typeof module === 'object') module.exports = usageModel;
