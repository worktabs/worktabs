// What the Dashboard's Time view shows, summed from the rows the main process sends
// (timeRows in src/usage/usage-view.js) for a scope and a period. Shared by the page and the unit
// tests: no DOM here.
const timeModel = (() => {
  // The page has usageModel from the script before this one; the tests load it.
  const { axis } = typeof module === 'object' ? require('./usage-model') : usageModel;
  // A row: [day, repository, flags, work, approval wait, prompt wait (ms), approvals, prompts,
  // approval durations, prompt durations (s)]. The chart stacks the three times in this order.
  const PARTS = ['work', 'approval', 'prompt'];
  const COLUMN = { work: 3, approval: 4, prompt: 5 };
  // The colors of Usage's chart: work, then the two waits in contrasting slots.
  const SLOTS = { work: 0, approval: 1, prompt: 3 };
  const HOUR = 60 * 60 * 1000;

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
  const shiftMonth = (month, by) => {
    const date = dateOf(month + '-01');
    date.setMonth(date.getMonth() + by);
    return dayKey(date).slice(0, 7);
  };
  // Calendar days from `from` to `to`, both included.
  const daysBetween = (from, to) => Math.round((dateOf(to).getTime() - dateOf(from).getTime()) / (24 * HOUR)) + 1;

  const inScope = (row, scope) => (scope === 'repo' ? (row[2] & 1) !== 0 : scope === 'worktree' ? (row[2] & 2) !== 0 : true);

  /** @param {number[]} values @returns {number | null} */
  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  // The times of some rows, in milliseconds.
  function sum(rows) {
    const total = { work: 0, approval: 0, prompt: 0 };
    for (const row of rows) for (const part of PARTS) total[part] += row[COLUMN[part]];
    return total;
  }

  /**
   * @param {{ repos: string[], rows: any[][] }} time
   * @param {string} today
   * @param {{ scope?: string, period?: 'daily' | 'monthly' }} options
   */
  function summarize(time, today, { scope = 'all', period = 'daily' } = {}) {
    const monthly = period === 'monthly';
    // The columns: the last 30 days, or the last 12 months, oldest first (as usageModel).
    const keys = monthly
      ? Array.from({ length: 12 }, (_, i) => shiftMonth(today.slice(0, 7), i - 11))
      : Array.from({ length: 30 }, (_, i) => shiftDay(today, i - 29));
    const first = monthly ? keys[0] + '-01' : keys[0];
    const rows = time.rows.filter((row) => inScope(row, scope) && row[0] >= first && row[0] <= today);
    const days = daysBetween(first, today);
    const total = sum(rows);
    const waiting = total.approval + total.prompt;
    const approvals = rows.reduce((count, row) => count + row[6], 0);
    const series = PARTS.map((part) => ({ id: part, slot: SLOTS[part] }));

    const columns = keys.map((key) => {
      const times = sum(rows.filter((row) => (monthly ? row[0].slice(0, 7) : row[0]) === key));
      const values = PARTS.map((part) => times[part] / HOUR);
      return { key, ...times, total: values.reduce((a, b) => a + b, 0), values };
    });
    const { top, ticks } = axis(Math.max(0, ...columns.map((column) => column.total)));

    // Each repository's waits over the period, the longest first.
    const byRepo = new Map();
    for (const row of rows) {
      const item = byRepo.get(row[1]) || { id: row[1], work: 0, approval: 0, prompt: 0 };
      for (const part of PARTS) item[part] += row[COLUMN[part]];
      byRepo.set(row[1], item);
    }
    const repos = [...byRepo.values()]
      .map((item) => ({ ...item, name: item.id >= 0 ? time.repos[item.id] : null, waiting: item.approval + item.prompt,
        share: item.work ? (item.approval + item.prompt) / item.work : null }))
      .filter((item) => item.waiting > 0)
      .sort((a, b) => b.waiting - a.waiting || String(a.name).localeCompare(String(b.name)));

    return {
      today, monthly, keys, series, columns, top, ticks, repos,
      tiles: {
        work: total.work, workPerDay: total.work / days,
        waiting, waitingShare: total.work ? waiting / total.work : null,
        approvalMedian: median(rows.flatMap((row) => row[8])), approvalsPerDay: approvals / days,
        promptMedian: median(rows.flatMap((row) => row[9])),
      },
      empty: total.work + waiting === 0,
    };
  }

  return { PARTS, HOUR, summarize, median };
})();
if (typeof module === 'object') module.exports = timeModel;
