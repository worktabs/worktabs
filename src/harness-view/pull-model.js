// What the Dashboard's PR view shows, summed from the rows the main process sends (pullRows in
// src/usage/usage-view.js) for a scope and a period. Shared by the page and the unit tests: no
// DOM here.
const pullModel = (() => {
  // The page has usageModel and timeModel from the scripts before this one; the tests load them.
  const { axis, shiftDay, shiftMonth } = typeof module === 'object' ? require('./usage-model') : usageModel;
  const { median } = typeof module === 'object' ? require('./time-model') : timeModel;

  // A row: [day, repository, flags, pull request (-1 for none), tokens, fix rounds].
  const inScope = (row, scope) => (scope === 'repo' ? (row[2] & 1) !== 0 : scope === 'worktree' ? (row[2] & 2) !== 0 : true);

  // When a pull request's rework stands out: fix rounds, CI failures and pushes after it opened at
  // or above these.
  const ALERTS = { rounds: 3, ci: 1, pushes: 5 };

  /**
   * The chips of a pull request's rework: each measure with its count, null when not known, and
   * whether it stands out (ALERTS).
   * @param {{ rounds: number | null, ci: number | null, pushes: number | null }} pull
   * @returns {{ kind: 'rounds' | 'ci' | 'pushes', count: number | null, alert: boolean }[]}
   */
  function chips(pull) {
    return /** @type {const} */ (['rounds', 'ci', 'pushes']).map((kind) => {
      const count = Number.isFinite(pull[kind]) ? pull[kind] : null;
      return { kind, count, alert: count !== null && count >= ALERTS[kind] };
    });
  }

  // The mean of the known values, or null.
  const mean = (values) => {
    const known = values.filter((value) => value !== null);
    return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : null;
  };
  const sumOf = (values) => {
    const known = values.filter((value) => value !== null);
    return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  };

  /**
   * @param {{ repos: string[], list: { key: string, repo: number, number: number, title: string, merged: string,
   *   counted?: boolean, ci?: number | null, pushes?: number | null }[],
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
    const rounds = new Map();
    for (const row of rows) {
      if (row[3] < 0) continue;
      tokens.set(row[3], (tokens.get(row[3]) || 0) + row[4]);
      rounds.set(row[3], (rounds.get(row[3]) || 0) + (Number(row[5]) || 0));
    }
    // Rework that is not known stays null: a PR from before fix rounds were counted, or one
    // GitHub has not told about.
    const merged = pulls.list
      .map((pull, i) => ({
        ...pull, name: pulls.repos[pull.repo] ?? null, tokens: tokens.get(i) || 0,
        rounds: pull.counted ? rounds.get(i) || 0 : null, ci: pull.ci ?? null, pushes: pull.pushes ?? null,
      }))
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
    for (const pull of merged) byRepo.set(pull.repo, [...(byRepo.get(pull.repo) || []), pull]);
    const repos = [...new Set([...byRepo.keys(), ...periodRepos])]
      .map((id) => {
        const its = byRepo.get(id) || [];
        return {
          id, name: id >= 0 ? pulls.repos[id] : null, count: its.length,
          median: median(its.map((pull) => pull.tokens)), rounds: mean(its.map((pull) => pull.rounds)),
        };
      })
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
        // The mean fix rounds of the PRs with them known, and the rework totals that are known.
        rounds: mean(merged.map((pull) => pull.rounds)),
        roundsKnown: merged.filter((pull) => pull.rounds !== null).length,
        ci: sumOf(merged.map((pull) => pull.ci)),
        pushes: sumOf(merged.map((pull) => pull.pushes)),
      },
      empty: total === 0 && merged.length === 0,
    };
  }

  return { summarize, chips, ALERTS };
})();
if (typeof module === 'object') module.exports = pullModel;
