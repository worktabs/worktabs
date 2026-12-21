// What the Security view shows, worked out from the rows and open connections the main process
// sends (src/network/security-feed.js): the filters, the totals and the rows. One set of filters
// applies to the tiles and the rows alike, so a total never counts what its rows leave out. The
// filters belong to the view, not to a tab, so a later Report tab (#372) can share them.
// Shared by the page and the unit tests: no DOM here.
const securityModel = (() => {
  // The final outcomes, in the order of the tiles and of the signal colors: from fine to worst.
  // HANDOFF is apart: what the other app does next is outside Worktabs. PENDING is not final and
  // is shown with the open connections.
  const OUTCOMES = /** @type {const} */ (['ok', 'closed', 'rejected', 'error']);
  const FEED_OUTCOMES = /** @type {const} */ (['ok', 'closed', 'rejected', 'error', 'handoff']);
  const SOURCE_KEYS = /** @type {const} */ (['repository', 'worktree', 'agent', 'environment']);
  // A select's value for "none": an app request has no worktree, and no agent is known yet.
  const NONE = '-';

  /**
   * @typedef {{ repository: string, worktree: string, agent: string, environment: string,
   *   destination: string, outcomes: string[], search: string }} Filters
   * @typedef {{ kind: string, repository: string | null, worktree: string | null, environment: string,
   *   agent: string | null, process: string | null }} Source
   * @typedef {{ id: number, time: number, outcome: string, reason: string, rule: string | null, result: string | null,
   *   protocol: string, host: string | null, port: number | null, kind: string | null, source: Source,
   *   bytesUp: number | null, bytesDown: number | null, matched?: { action: string, reason: string, rule: string | null } | null }} Row
   * @typedef {{ key: string, since: number, protocol: string, host: string, port: number, kind: string | null, source: Source,
   *   up: number, down: number, upRate: number, downRate: number, pending: boolean, upstream: boolean }} Open
   */

  /** @returns {Filters} */
  function defaultFilters() {
    return { repository: '', worktree: '', agent: '', environment: '', destination: '', outcomes: [...FEED_OUTCOMES], search: '' };
  }

  // A link handed to another app keeps only its scheme (mailto:), with no host or port.
  /** @param {{ protocol: string, host: string | null, port: number | null }} row */
  const destinationText = (row) => row.host === null ? `${row.protocol}:` : `${row.host}:${row.port}`;

  /**
   * @param {{ source: Source }} row
   * @param {typeof SOURCE_KEYS[number]} key
   */
  const valueOf = (row, key) => row.source[key] || NONE;

  /**
   * Whether a row or an open connection passes the source filters, the destination and the text
   * search. The outcome toggles are left to `passes`, since open connections have no outcome yet.
   * @param {any} row
   * @param {Filters} filters
   */
  function inScope(row, filters) {
    for (const key of SOURCE_KEYS) {
      if (filters[key] && valueOf(row, key) !== filters[key]) return false;
    }
    const destination = filters.destination.trim().toLowerCase();
    if (destination && !destinationText(row).toLowerCase().includes(destination)) return false;
    const search = filters.search.trim().toLowerCase();
    return !search || searchText(row).includes(search);
  }

  // What the text search looks at: the destination, the source, the reason, the rule and the
  // core's result code.
  /** @param {any} row */
  const searchText = (row) => [destinationText(row), row.source.repository, row.source.worktree, row.source.process, row.source.agent,
    row.reason, row.rule, row.result, row.matched && row.matched.rule, row.kind,
  ].filter((value) => value !== null && value !== undefined).join(' ').toLowerCase();

  /**
   * @param {Row} row
   * @param {Filters} filters
   */
  function passes(row, filters) {
    return filters.outcomes.includes(row.outcome) && inScope(row, filters);
  }

  /** @param {Row[]} rows @param {Filters} filters */
  const filterRows = (rows, filters) => rows.filter((row) => passes(row, filters));
  /** @param {Open[]} open @param {Filters} filters */
  const filterOpen = (open, filters) => open.filter((item) => inScope(item, filters));

  /**
   * The choices of each select, from what the other source filters leave, so a choice never
   * leads to an empty view. The current choice stays listed.
   * @param {Array<Row | Open>} items
   * @param {Filters} filters
   */
  function filterOptions(items, filters) {
    /** @type {Record<string, string[]>} */
    const options = {};
    for (const key of SOURCE_KEYS) {
      const others = { ...filters, [key]: '', destination: '', search: '' };
      const values = new Set(items.filter((item) => inScope(item, others)).map((item) => valueOf(item, key)));
      if (filters[key]) values.add(filters[key]);
      options[key] = [...values].sort((a, b) => Number(a === NONE) - Number(b === NONE) || a.localeCompare(b));
    }
    return options;
  }

  /**
   * The tiles: counts per outcome of the rows, and the bytes of the rows and the open
   * connections. A row without bytes (an Electron request) is counted as not measured, never as
   * 0 B; a refused one sent nothing either way.
   * @param {Row[]} rows
   * @param {Open[]} open
   */
  function totals(rows, open) {
    const counts = { ok: 0, closed: 0, rejected: 0, error: 0, handoff: 0 };
    let up = 0, down = 0, measured = 0, unmeasured = 0;
    for (const row of rows) {
      if (row.outcome in counts) counts[/** @type {keyof typeof counts} */ (row.outcome)]++;
      if (row.bytesUp === null && row.bytesDown === null) {
        if (row.outcome !== 'rejected') unmeasured++;
        continue;
      }
      measured++;
      up += row.bytesUp || 0;
      down += row.bytesDown || 0;
    }
    let upRate = 0, downRate = 0, pending = 0;
    for (const item of open) {
      measured++;
      up += item.up;
      down += item.down;
      upRate += item.upRate;
      downRate += item.downRate;
      if (item.pending) pending++;
    }
    return { counts, up, down, measured, unmeasured, upRate, downRate, active: open.length, pending };
  }

  // "1.5 MB": binary steps, three significant digits at most, as wslproxy shows transfer.
  /** @param {number | null | undefined} n */
  function formatBytes(n) {
    if (n === null || n === undefined) return null;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = n, unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    const text = unit === 0 ? String(Math.round(value)) : value >= 100 ? String(Math.round(value)) : value.toFixed(value >= 10 ? 1 : 2).replace(/\.?0+$/, '');
    return { value: text, unit: units[unit] };
  }

  /** @param {number | null | undefined} ms */
  function formatDuration(ms) {
    if (ms === null || ms === undefined) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(ms / 60000);
    if (minutes < 60) return `${minutes}m${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s`;
    return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
  }

  return { OUTCOMES, FEED_OUTCOMES, SOURCE_KEYS, NONE, defaultFilters, destinationText, valueOf, inScope, passes, filterRows, filterOpen, filterOptions, totals, formatBytes, formatDuration };
})();
if (typeof module === 'object') module.exports = securityModel;
