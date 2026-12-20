// What the Security view shows, worked out from the history records the main process sends
// (src/network/history.js): the filters, the totals, the charts and the rows. One set of filters
// applies to all of them, on both tabs, so a total never counts what its rows leave out.
// Shared by the page and the unit tests: no DOM here.
const securityModel = (() => {
  // The final outcomes, in the order of the charts' stacks and of the signal colors: from fine to
  // worst. `handoff` and `pending` are shown apart: a handoff's end is outside Worktabs, and a
  // pending connection has not ended.
  const OUTCOMES = /** @type {const} */ (['ok', 'closed', 'rejected', 'error']);
  const FEED_OUTCOMES = /** @type {const} */ (['ok', 'closed', 'rejected', 'error', 'handoff']);

  // A link handed to another app keeps only its scheme (mailto:), with no host or port.
  /** @param {{ protocol: string, host: string | null, port: number | null }} record */
  const destinationText = (record) => record.host === null ? `${record.protocol}:` : `${record.host}:${record.port}`;
  /** @param {{ protocol: string, host: string | null }} record */
  const hostKey = (record) => record.host === null ? `${record.protocol}:` : record.host;
  const DAY = 24 * 60 * 60 * 1000;

  /**
   * @typedef {{ repository: string, worktree: string, agent: string, environment: string,
   *   destination: string, outcomes: string[], search: string }} Filters
   */

  /** @returns {Filters} */
  function defaultFilters() {
    return { repository: '', worktree: '', agent: '', environment: '', destination: '', outcomes: [...FEED_OUTCOMES], search: '' };
  }

  // The values a select offers; `-` stands for "none" (an app request has no worktree).
  const NONE = '-';
  const valueOf = (record, key) => {
    const value = key === 'repository' ? record.source.repository : key === 'worktree' ? record.source.worktree
      : key === 'agent' ? (record.source.kind === 'unknown' ? 'unknown' : record.source.agent) : record.source.environment;
    return value || NONE;
  };

  /**
   * Whether a record passes the source filters and the destination. The outcome toggles and the
   * text search are left to `passes`, so the chips can show counts for what the others leave.
   * @param {any} record
   * @param {Filters} filters
   */
  function inSources(record, filters) {
    for (const key of /** @type {const} */ (['repository', 'worktree', 'agent', 'environment'])) {
      if (filters[key] && valueOf(record, key) !== filters[key]) return false;
    }
    const destination = filters.destination.trim().toLowerCase();
    return !destination || destinationText(record).includes(destination);
  }

  // What the text search looks at: the destination, the source, the reason and the rule.
  const searchText = (record) => [destinationText(record), record.source.repository, record.source.worktree, record.source.process,
    record.source.agent, record.reason, record.rule, record.violation && record.violation.reason, record.violation && record.violation.rule,
  ].filter((value) => value !== null && value !== undefined).join(' ').toLowerCase();

  /**
   * @param {any} record
   * @param {Filters} filters
   */
  function passes(record, filters) {
    if (!inSources(record, filters)) return false;
    if (record.outcome !== 'pending' && !filters.outcomes.includes(record.outcome)) return false;
    const search = filters.search.trim().toLowerCase();
    return !search || searchText(record).includes(search);
  }

  /** @param {any[]} records @param {Filters} filters */
  function filterRecords(records, filters) {
    return records.filter((record) => passes(record, filters));
  }

  /**
   * The choices of each select, from the records the other source filters leave, so a choice
   * never leads to an empty view. The current choice stays listed.
   * @param {any[]} records
   * @param {Filters} filters
   */
  function filterOptions(records, filters) {
    /** @type {Record<string, string[]>} */
    const options = {};
    for (const key of ['repository', 'worktree', 'agent', 'environment']) {
      const others = { ...filters, [key]: '', destination: filters.destination };
      const values = new Set(records.filter((record) => inSources(record, others)).map((record) => valueOf(record, key)));
      if (filters[key]) values.add(filters[key]);
      options[key] = [...values].sort((a, b) => Number(a === NONE) - Number(b === NONE) || a.localeCompare(b));
    }
    return options;
  }

  /** @param {any[]} records */
  function totals(records) {
    const counts = { ok: 0, closed: 0, rejected: 0, error: 0, handoff: 0, pending: 0 };
    let up = 0, down = 0, unmeasured = 0, violations = 0;
    const hosts = new Set();
    for (const record of records) {
      counts[record.outcome]++;
      hosts.add(hostKey(record));
      if (record.violation) violations++;
      if (record.bytesUp === null && record.bytesDown === null) {
        if (record.outcome !== 'rejected' && record.outcome !== 'pending') unmeasured++;
        continue;
      }
      up += record.bytesUp || 0;
      down += record.bytesDown || 0;
    }
    const final = OUTCOMES.reduce((sum, outcome) => sum + counts[outcome], 0);
    return { total: records.length, final, counts, hosts: hosts.size, up, down, unmeasured, violations };
  }

  const startOfDay = (time) => {
    const date = new Date(time);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  };

  const emptyCounts = () => ({ ok: 0, closed: 0, rejected: 0, error: 0 });

  /**
   * Counts per day of the period (oldest first), per hour of the day, per weekday (Monday first)
   * and per weekday and hour, each by outcome. Handoffs and pending connections are not in them.
   * @param {any[]} records
   * @param {{ since: number, until: number }} period
   */
  function charts(records, { since, until }) {
    const first = startOfDay(since);
    const days = [];
    for (let day = first; day <= until; day = startOfDay(day + DAY + 3600 * 1000)) days.push({ day, ...emptyCounts(), total: 0 });
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, ...emptyCounts(), total: 0 }));
    const weekdays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, ...emptyCounts(), total: 0 }));
    const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const record of records) {
      if (!OUTCOMES.includes(record.outcome)) continue;
      const date = new Date(record.time);
      const weekday = (date.getDay() + 6) % 7;
      const day = days.find((item) => item.day === startOfDay(record.time));
      for (const bucket of [day, hours[date.getHours()], weekdays[weekday]]) {
        if (!bucket) continue;
        bucket[record.outcome]++;
        bucket.total++;
      }
      heat[weekday][date.getHours()]++;
    }
    return { days, hours, weekdays, heat, heatMax: Math.max(0, ...heat.flat()) };
  }

  /**
   * The destinations with the most connections: their outcomes, transfer and who used them.
   * @param {any[]} records
   * @param {number} [limit]
   */
  function topDestinations(records, limit = 10) {
    /** @type {Map<string, any>} */
    const byHost = new Map();
    for (const record of records) {
      const key = hostKey(record);
      const item = byHost.get(key) || { host: key, total: 0, ...emptyCounts(), handoff: 0, pending: 0, up: 0, down: 0, measured: false, sources: new Set() };
      item.total++;
      item[record.outcome]++;
      if (record.bytesUp !== null || record.bytesDown !== null) {
        item.measured = true;
        item.up += record.bytesUp || 0;
        item.down += record.bytesDown || 0;
      }
      item.sources.add(record.source.kind === 'workload' ? record.source.repository || record.source.worktree : record.source.kind);
      byHost.set(key, item);
    }
    const all = [...byHost.values()].sort((a, b) => b.total - a.total || a.host.localeCompare(b.host));
    return { count: all.length, items: all.slice(0, limit).map((item) => ({ ...item, sources: [...item.sources].filter(Boolean).slice(0, 3) })) };
  }

  /**
   * Connections by agent and by environment.
   * @param {any[]} records
   */
  function breakdowns(records) {
    const count = (key) => {
      const counts = new Map();
      for (const record of records) counts.set(valueOf(record, key), (counts.get(valueOf(record, key)) || 0) + 1);
      return [...counts].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    };
    return { agents: count('agent'), environments: count('environment') };
  }

  const COLUMNS = {
    time: (record) => record.time,
    source: (record) => `${record.source.repository || ''} ${record.source.worktree || ''}`,
    environment: (record) => record.source.environment,
    destination: (record) => record.host === null ? destinationText(record) : `${record.host}:${String(record.port).padStart(5, '0')}`,
    outcome: (record) => FEED_OUTCOMES.indexOf(record.outcome),
    reason: (record) => record.rule || record.reason,
    up: (record) => record.bytesUp ?? -1,
    down: (record) => record.bytesDown ?? -1,
  };

  /**
   * One page of the detail table, sorted by a column.
   * @param {any[]} records
   * @param {{ key: keyof typeof COLUMNS, descending: boolean }} sort
   * @param {number} pageIndex
   * @param {number} size
   */
  function tablePage(records, sort, pageIndex, size) {
    const value = COLUMNS[sort.key] || COLUMNS.time;
    const sorted = records.slice().sort((a, b) => {
      const x = value(a), y = value(b);
      const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return (sort.descending ? -order : order) || b.id - a.id;
    });
    const pages = Math.max(1, Math.ceil(sorted.length / size));
    const index = Math.min(Math.max(0, pageIndex), pages - 1);
    return { rows: sorted.slice(index * size, (index + 1) * size), page: index, pages, total: sorted.length, from: sorted.length ? index * size + 1 : 0 };
  }

  // "1.5 MB": binary steps, three significant digits at most, as wslproxy shows transfer.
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

  // Round steps for a chart's axis: 1, 2, 2.5 or 5 times a power of ten, about four of them.
  function axis(max) {
    if (!(max > 0)) return { top: 1, ticks: [0, 1] };
    const rough = max / 4;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = Math.max(1, [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough) || 10 * power);
    const top = Math.ceil(max / step) * step;
    const ticks = [];
    for (let i = 0; i * step <= top + step / 2; i++) ticks.push(i * step);
    return { top, ticks };
  }

  /**
   * The coverage chips in the header: one per group of paths (Worktabs' pages, its commands, each
   * environment of the tabs), from the paths the main process reports
   * (src/network/security-service.js), each with the lowest level among its paths.
   * @param {{ group?: string, environment: string, level: string, state: string, effective: string, requested: string, handoff: string | null, path: string }[]} paths
   */
  function coverageChips(paths) {
    const rank = { none: 0, observe: 1, enforce: 2 };
    /** @type {Map<string, any>} */
    const chips = new Map();
    const handoffs = [];
    for (const item of paths) {
      if (item.handoff) {
        handoffs.push(item);
        continue;
      }
      const key = item.group || item.environment;
      const chip = chips.get(key);
      if (!chip) {
        chips.set(key, { ...item, unavailable: item.effective === 'unavailable' });
        continue;
      }
      if (rank[item.level] < rank[chip.level]) Object.assign(chip, { level: item.level, path: item.path, effective: item.effective });
      if (item.state !== 'active') chip.state = item.state;
      if (item.effective === 'unavailable') chip.unavailable = true;
    }
    return { chips: [...chips.values()], handoffs };
  }

  return { OUTCOMES, FEED_OUTCOMES, NONE, destinationText, defaultFilters, filterRecords, filterOptions, passes, inSources, totals, charts, topDestinations, breakdowns, tablePage, formatBytes, axis, coverageChips, valueOf };
})();
if (typeof module === 'object') module.exports = securityModel;
