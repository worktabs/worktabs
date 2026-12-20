// What the Dashboard's PR view shows, summed from the rows the main process sends (pullRows in
// src/usage/usage-view.js) for a scope and a period. Shared by the page and the unit tests: no
// DOM here.
const pullModel = (() => {
  // The page has usageModel and timeModel from the scripts before this one; the tests load them.
  const { axis, shiftDay, shiftMonth } = typeof module === 'object' ? require('./usage-model') : usageModel;
  const { median } = typeof module === 'object' ? require('./time-model') : timeModel;

  // A row: [day, repository, flags, pull request (-1 for none), tokens].
  const inScope = (row, scope) => (scope === 'repo' ? (row[2] & 1) !== 0 : scope === 'worktree' ? (row[2] & 2) !== 0 : true);

  /**
   * @param {{ repos: string[], list: { key: string, repo: number, number: number, title: string, merged: string }[],
   *   rows: any[][], status: { repo: number, status: string, checkedAt: number }[] }} pulls
   * @param {string} today
   * @param {{ scope?: string, period?: 'daily' | 'monthly' }} options
   */
  function summarize(pulls, today, { scope = 'all', period = 'daily' } = {}) {
    const monthly = period === 'monthly';
    // Pull requests merged in the last 30 days, or the last 12 months, as the other views' periods.
    const keys = monthly
      ? Array.from({ length: 12 }, (_, i) => shiftMonth(today.slice(0, 7), i - 11))
      : [shiftDay(today, -29)];
    const first = monthly ? keys[0] + '-01' : keys[0];
    const inPeriod = (day) => day >= first && day <= today;
    const rows = pulls.rows.filter((row) => inScope(row, scope));

    // Each pull request's tokens in the scope, from all its days: work on it can start before
    // the period.
    const tokens = new Map();
    for (const row of rows) if (row[3] >= 0) tokens.set(row[3], (tokens.get(row[3]) || 0) + row[4]);
    const merged = pulls.list
      .map((pull, i) => ({ ...pull, name: pulls.repos[pull.repo] ?? null, tokens: tokens.get(i) || 0 }))
      .filter((pull) => pull.tokens > 0 && inPeriod(pull.merged))
      .sort((a, b) => b.tokens - a.tokens || b.merged.localeCompare(a.merged) || a.number - b.number);

    // The period's tokens: in a merged pull request, or in none (yet).
    let total = 0;
    let outside = 0;
    const periodRepos = new Set();
    for (const row of rows) {
      if (!inPeriod(row[0])) continue;
      total += row[4];
      if (row[3] < 0) outside += row[4];
      periodRepos.add(row[1]);
    }
    const amounts = merged.map((pull) => pull.tokens);

    // Each repository's median per pull request; those with tokens in the period but no merged
    // pull request come last.
    const byRepo = new Map();
    for (const pull of merged) byRepo.set(pull.repo, [...(byRepo.get(pull.repo) || []), pull.tokens]);
    const repos = [...new Set([...byRepo.keys(), ...periodRepos])]
      .map((id) => ({ id, name: id >= 0 ? pulls.repos[id] : null, count: (byRepo.get(id) || []).length, median: median(byRepo.get(id) || []) }))
      .sort((a, b) => (b.median ?? -1) - (a.median ?? -1) || String(a.name).localeCompare(String(b.name)));

    // Monthly: the median of the pull requests merged in each month.
    const series = [{ id: 'median', slot: 0 }];
    const columns = monthly ? keys.map((key) => {
      const values = merged.filter((pull) => pull.merged.slice(0, 7) === key).map((pull) => pull.tokens);
      const value = median(values) || 0;
      return { key, total: value, count: values.length, values: [value] };
    }) : [];
    const { top, ticks } = axis(Math.max(0, ...columns.map((column) => column.total)));

    // What GitHub said for the repositories in the scope's period.
    const status = pulls.status.filter((item) => periodRepos.has(item.repo))
      .map((item) => ({ ...item, name: pulls.repos[item.repo] ?? null }));

    return {
      today, monthly, keys, merged, repos, series, columns, top, ticks, status,
      tiles: {
        count: merged.length,
        median: median(amounts),
        max: amounts.length ? Math.max(...amounts) : null,
        outside, outsideShare: total ? outside / total : null,
        inside: total - outside, insideShare: total ? (total - outside) / total : null,
      },
      empty: total === 0 && merged.length === 0,
    };
  }

  return { summarize };
})();
if (typeof module === 'object') module.exports = pullModel;
