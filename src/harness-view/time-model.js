// What the Dashboard's Time view shows, summed from the rows the main process sends
// (timeRows in src/usage/usage-view.js) for a scope and a period. Shared by the page and the unit
// tests: no DOM here.
const timeModel = (() => {
  // The page has usageModel from the script before this one; the tests load it.
  const { axis, dateOf, inScope, periodRange } = typeof module === 'object' ? require('./usage-model') : usageModel;
  // The positions timeRows writes. The page does not read 7, the number of prompt waits. The Usage
  // and PR views' rows have other layouts. Times are in milliseconds, but approvalTimes and
  // promptTimes list seconds.
  const ROW = { day: 0, repo: 1, flags: 2, approvals: 6, approvalTimes: 8, promptTimes: 9 };
  // The chart stacks the three times in this order.
  const PARTS = ['work', 'approval', 'prompt'];
  const COLUMN = { work: 3, approval: 4, prompt: 5 };
  // The colors of Usage's chart: work, then the two waits in contrasting slots.
  const SLOTS = { work: 0, approval: 1, prompt: 3 };
  const HOUR = 60 * 60 * 1000;

  // Calendar days from `from` to `to`, both included.
  const daysBetween = (from, to) => Math.round((dateOf(to).getTime() - dateOf(from).getTime()) / (24 * HOUR)) + 1;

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
    const { monthly, keys, first, inPeriod } = periodRange(today, period);
    const rows = time.rows.filter((row) => inScope(row[ROW.flags], scope) && inPeriod(row[ROW.day]));
    const days = daysBetween(first, today);
    const total = sum(rows);
    const waiting = total.approval + total.prompt;
    const approvals = rows.reduce((count, row) => count + row[ROW.approvals], 0);
    const series = PARTS.map((part) => ({ id: part, slot: SLOTS[part] }));

    const byColumn = Map.groupBy(rows, (row) => (monthly ? row[ROW.day].slice(0, 7) : row[ROW.day]));
    const columns = keys.map((key) => {
      const times = sum(byColumn.get(key) || []);
      const values = PARTS.map((part) => times[part] / HOUR);
      return { key, ...times, total: values.reduce((a, b) => a + b, 0), values };
    });
    const { top, ticks } = axis(Math.max(0, ...columns.map((column) => column.total)));

    // Each repository's waits over the period, the longest first.
    const byRepo = new Map();
    for (const row of rows) {
      const item = byRepo.get(row[ROW.repo]) || { id: row[ROW.repo], work: 0, approval: 0, prompt: 0 };
      for (const part of PARTS) item[part] += row[COLUMN[part]];
      byRepo.set(row[ROW.repo], item);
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
        approvalMedian: median(rows.flatMap((row) => row[ROW.approvalTimes])), approvalsPerDay: approvals / days,
        promptMedian: median(rows.flatMap((row) => row[ROW.promptTimes])),
      },
      empty: total.work + waiting === 0,
    };
  }

  return { PARTS, HOUR, summarize, median };
})();
if (typeof module === 'object') module.exports = timeModel;
