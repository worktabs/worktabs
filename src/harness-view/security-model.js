// What the Security view shows, worked out from the rows and open connections the main process
// sends (src/network/security-feed.js) and the history of a period (src/network/history.js): the
// filters, the totals, the Report's charts and the rows. One set of filters applies to the tiles,
// the charts and the rows alike, so a total never counts what its rows leave out. The filters
// belong to the view, not to a tab, so the Live and Report tabs share them.
// Shared by the page and the unit tests: no DOM here.
const securityModel = (() => {
  // The page has usageModel from a script before this one; the tests load it.
  const { axis: roundAxis } = typeof module === 'object' ? require('./usage-model') : usageModel;
  // The final outcomes, in the order of the tiles and of the signal colors: from fine to worst.
  // HANDOFF is apart: what the other app does next is outside Worktabs. PENDING is not final and
  // is shown with the open connections.
  const OUTCOMES = /** @type {const} */ (['ok', 'closed', 'rejected', 'error']);
  const FEED_OUTCOMES = /** @type {const} */ (['ok', 'closed', 'rejected', 'error', 'handoff']);
  const SOURCE_KEYS = /** @type {const} */ (['repository', 'worktree', 'agent', 'environment']);
  // What sent a connection, by the path it took: the programs in a tab (agents, terminals,
  // extensions) through the core, the VS Code page of a tab, Worktabs itself, or a link.
  const ORIGINS = /** @type {const} */ (['tools', 'editor', 'app', 'links']);
  // A select's value for "none": an app request has no worktree, and no agent is known yet.
  const NONE = '-';

  /**
   * @typedef {{ repository: string, worktree: string, agent: string, environment: string,
   *   origin: string, destination: string, outcomes: string[], search: string }} Filters
   * @typedef {{ kind: string, repository: string | null, worktree: string | null, environment: string,
   *   agent: string | null, process: string | null, direct?: { parents: string[], command: string | null, sameAs: string | null } }} Source
   * @typedef {{ id: number, time: number, outcome: string, reason: string, rule: string | null, result: string | null,
   *   protocol: string, host: string | null, port: number | null, kind: string | null, source: Source,
   *   bytesUp: number | null, bytesDown: number | null, matched?: { action: string, reason: string, rule: string | null } | null }} Row
   * @typedef {{ key: string, since: number, protocol: string, host: string | null, port: number | null, path: string, kind: string | null, source: Source,
   *   up: number, down: number, upRate: number, downRate: number, pending: boolean, upstream: boolean }} Open
   */

  /** @returns {Filters} */
  function defaultFilters() {
    return { repository: '', worktree: '', agent: '', environment: '', origin: '', destination: '', outcomes: [...FEED_OUTCOMES], search: '' };
  }

  // A tab's program that connected around the core (docs/outbound.md#connections-around-the-core).
  /** @param {any} row */
  const isDirect = (row) => row.path === 'core-bypass';
  // What a row's badge says: how it ended, or that it went around the core, where that is not known.
  /** @param {any} row */
  const badgeOf = (row) => isDirect(row) ? 'direct' : row.outcome;

  // A link handed to another app keeps only its scheme (mailto:), with no host or port. A UDP socket
  // around the core may have no known peer.
  /** @param {{ protocol: string, host: string | null, port: number | null }} row */
  const destinationText = (row) => row.host === null ? (row.protocol === 'udp' ? 'UDP' : `${row.protocol}:`) : `${row.host}:${row.port}`;

  /**
   * @param {{ source: Source }} row
   * @param {typeof SOURCE_KEYS[number]} key
   */
  const valueOf = (row, key) => row.source[key] || NONE;

  // The paths are listed in electron-outbound.js. Every Electron path but the tabs' pages is one of
  // Worktabs' own. The rest are the core's, those that go around it too.
  /** @param {any} row @returns {typeof ORIGINS[number]} */
  const originOf = (row) => row.path === 'electron-tabs' ? 'editor' : row.path === 'external-links' ? 'links'
    : row.path?.startsWith('electron-') ? 'app' : 'tools';

  /**
   * How many connections each origin has under the other filters, for the origin buttons.
   * @param {any[]} items
   * @param {Filters} filters
   */
  function originCounts(items, filters) {
    const counts = { all: 0, tools: 0, editor: 0, app: 0, links: 0 };
    for (const item of items) {
      if (!inScope(item, { ...filters, origin: '' }) || (item.outcome && !filters.outcomes.includes(item.outcome))) continue;
      counts.all++;
      counts[originOf(item)]++;
    }
    return counts;
  }

  /**
   * A row with nothing to explain: Monitor let it through, no rule names it, and it ended as
   * connections do. Many programs (gh, for one) reset the connection once they have their answer.
   * One that ended with nothing received still gets its explanation, however it ended; Electron's
   * requests are not measured, so nothing is known there.
   * @param {any} row
   */
  function routine(row) {
    const ended = row.outcome === 'ok' ? !row.result && row.bytesDown !== 0
      : row.outcome === 'closed' && row.result === 'client_reset' && row.bytesUp > 0 && row.bytesDown > 0;
    return ended && row.reason === 'monitor' && row.mode === 'monitor' && !row.via && !row.handoff && !row.prompt
      && row.matched?.reason === 'default-allow';
  }

  // Rows of one source and destination no further apart than this are drawn as one.
  const GROUP_GAP = 60_000;

  /**
   * The programs that led to a connection around the core, the outermost first, up to its own.
   * @param {any} row
   * @returns {string[]}
   */
  const programs = (row) => [...(row.source.direct?.parents || []), row.source.process].filter(Boolean);

  /**
   * The rows as the feed draws them: routine ones that repeat within a minute together, at the
   * place of their newest, and so those one command made around the core. A row with something
   * else to explain, or the first to its host, always stands alone.
   * @param {any[]} rows newest first
   * @returns {any[][]} each group newest first
   */
  function groupRows(rows) {
    /** @type {any[][]} */
    const groups = [];
    /** @type {Map<string, any[]>} */
    const latest = new Map();
    for (const row of rows) {
      const alone = row.first || !(routine(row) || isDirect(row));
      const key = alone ? '' : JSON.stringify([row.path, row.source, row.protocol, row.host, row.port]);
      const group = alone ? null : latest.get(key);
      if (group && group[group.length - 1].time - row.time <= GROUP_GAP) {
        group.push(row);
        continue;
      }
      const next = [row];
      groups.push(next);
      if (!alone) latest.set(key, next);
    }
    return groups;
  }

  /**
   * A group as one row: its newest, with the bytes of all and the longest duration.
   * @param {any[]} group
   */
  function groupRow(group) {
    /** @param {string} key @param {(a: number, b: number) => number} join */
    const over = (key, join) => group.map((row) => row[key]).filter((value) => value !== null).reduce((sum, value) => sum === null ? value : join(sum, value), null);
    const add = (/** @type {number} */ a, /** @type {number} */ b) => a + b;
    return { ...group[0], bytesUp: over('bytesUp', add), bytesDown: over('bytesDown', add), duration: over('duration', Math.max) };
  }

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
    if (filters.origin && originOf(row) !== filters.origin) return false;
    const destination = filters.destination.trim().toLowerCase();
    if (destination && !destinationText(row).toLowerCase().includes(destination)) return false;
    const search = filters.search.trim().toLowerCase();
    return !search || searchText(row).includes(search);
  }

  // What the text search looks at: the destination, the source, the reason, the rule and the
  // core's result code.
  /** @param {any} row */
  const searchText = (row) => [destinationText(row), row.source.repository, row.source.worktree, row.source.agent, ...programs(row),
    row.source.direct?.command, row.source.direct?.sameAs,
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
      if (isDirect(item)) unmeasured++;
      else measured++;
      up += item.up;
      down += item.down;
      upRate += item.upRate;
      downRate += item.downRate;
      if (item.pending) pending++;
    }
    return { counts, up, down, measured, unmeasured, upRate, downRate, active: open.length, pending };
  }

  /**
   * Makes equal texts and sources of the rows it is given one value. Each part of the history
   * arrives with its own copies, and a period can have hundreds of thousands of rows that name a
   * few hundred hosts.
   */
  function sharer() {
    /** @type {Map<string, any>} */
    const known = new Map();
    /** @template T @param {string} key @param {T} value @returns {T} */
    const share = (key, value) => {
      if (!known.has(key)) known.set(key, value);
      return known.get(key);
    };
    return (/** @type {any[]} */ rows) => {
      for (const row of rows) {
        for (const key of Object.keys(row)) {
          const value = row[key];
          if (typeof value === 'string') row[key] = share(value, value);
          else if (value && typeof value === 'object') row[key] = share(JSON.stringify(value), value);
        }
      }
      return rows;
    };
  }

  const DAY = 24 * 60 * 60 * 1000;
  // The Report's periods, in days.
  const PERIODS = /** @type {Record<string, number>} */ ({ '1d': 1, '7d': 7, '30d': 30, '90d': 90 });

  // A destination as the Report groups it: its host, whatever the port; a link handed to
  // another app by its scheme alone.
  /** @param {{ protocol: string, host: string | null }} row */
  const hostKey = (row) => row.host ?? destinationText({ ...row, port: null });

  /**
   * The Report's tiles: the tiles' counts and bytes, the number of connections, the final ones
   * (HANDOFF apart: what the other app does next is outside Worktabs) and the destinations.
   * @param {Row[]} rows
   */
  function reportTotals(rows) {
    const sum = totals(rows, []);
    const final = OUTCOMES.reduce((total, outcome) => total + sum.counts[outcome], 0);
    return { ...sum, total: rows.length, final, hosts: new Set(rows.map(hostKey)).size };
  }

  /** @param {number} time */
  function startOfDay(time) {
    const date = new Date(time);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  }

  /**
   * Where a period starts: 24 hours back, or the start of the first of its calendar days (today
   * included), so the daily chart has as many days as the period.
   * @param {string} period
   * @param {number} until
   */
  function periodStart(period, until) {
    const days = PERIODS[period] || 7;
    if (days === 1) return until - DAY;
    const date = new Date(startOfDay(until));
    date.setDate(date.getDate() - (days - 1));
    return date.getTime();
  }

  const emptyCounts = () => ({ ok: 0, closed: 0, rejected: 0, error: 0, total: 0 });

  /**
   * Counts per day of the period (oldest first), per hour of the day, per weekday (Monday first)
   * and per weekday and hour, each by final outcome. Handoffs are not in them, as in the donut.
   * Days and hours are local time.
   * @param {Row[]} rows
   * @param {{ since: number, until: number }} period
   */
  function charts(rows, { since, until }) {
    /** @type {Array<{ day: number } & ReturnType<typeof emptyCounts>>} */
    const days = [];
    // A day is not always 24 hours (daylight saving time), so step by the calendar.
    for (const date = new Date(startOfDay(since)); date.getTime() <= until; date.setDate(date.getDate() + 1)) {
      days.push({ day: date.getTime(), ...emptyCounts() });
    }
    const byDay = new Map(days.map((item) => [item.day, item]));
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, ...emptyCounts() }));
    const weekdays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, ...emptyCounts() }));
    const heat = Array.from({ length: 7 }, () => /** @type {number[]} */ (Array(24).fill(0)));
    for (const row of rows) {
      const outcome = /** @type {typeof OUTCOMES[number]} */ (row.outcome);
      if (!OUTCOMES.includes(outcome)) continue;
      const date = new Date(row.time);
      const weekday = (date.getDay() + 6) % 7;
      for (const bucket of [byDay.get(startOfDay(row.time)), hours[date.getHours()], weekdays[weekday]]) {
        if (!bucket) continue;
        bucket[outcome]++;
        bucket.total++;
      }
      heat[weekday][date.getHours()]++;
    }
    return { days, hours, weekdays, heat, heatMax: Math.max(0, ...heat.flat()) };
  }

  /**
   * The destinations with the most connections: their outcomes, their transfer where it was
   * measured, and the repositories (or Worktabs) that used them.
   * @param {Row[]} rows
   * @param {number} [limit]
   */
  function topDestinations(rows, limit = 8) {
    /** @type {Map<string, any>} */
    const byHost = new Map();
    for (const row of rows) {
      const key = hostKey(row);
      const item = byHost.get(key) || { host: key, total: 0, ...emptyCounts(), handoff: 0, up: 0, down: 0, measured: 0, unmeasured: 0, sources: new Set() };
      item.total++;
      if (row.outcome in item) item[row.outcome]++;
      if (row.bytesUp !== null || row.bytesDown !== null) {
        item.measured++;
        item.up += row.bytesUp || 0;
        item.down += row.bytesDown || 0;
      } else if (row.outcome !== 'rejected') {
        item.unmeasured++;
      }
      item.sources.add(row.source.kind === 'workload' ? row.source.repository || row.source.worktree : row.source.kind);
      byHost.set(key, item);
    }
    const all = [...byHost.values()].sort((a, b) => b.total - a.total || a.host.localeCompare(b.host));
    return { count: all.length, items: all.slice(0, limit).map((item) => ({ ...item, sources: [...item.sources].filter(Boolean).slice(0, 3) })) };
  }

  /**
   * Connections by agent and by environment, most first.
   * @param {Row[]} rows
   */
  function breakdowns(rows) {
    /** @param {'agent' | 'environment'} key */
    const count = (key) => {
      /** @type {Map<string, number>} */
      const counts = new Map();
      for (const row of rows) counts.set(valueOf(row, key), (counts.get(valueOf(row, key)) || 0) + 1);
      return [...counts].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    };
    const origins = ORIGINS.map((name) => ({ name, total: rows.filter((row) => originOf(row) === name).length })).filter((item) => item.total);
    return { agents: count('agent'), environments: count('environment'), origins };
  }

  // What each sortable column of the detail table sorts by. Unmeasured bytes sort below 0 B.
  /** @type {Record<string, (row: Row) => number | string>} */
  const COLUMNS = {
    time: (row) => row.time,
    source: (row) => `${row.source.kind === 'workload' ? '' : row.source.kind} ${row.source.repository || ''} ${row.source.worktree || ''}`,
    environment: (row) => row.source.environment,
    destination: (row) => row.host === null ? destinationText(row) : `${row.host}:${String(row.port).padStart(5, '0')}`,
    outcome: (row) => FEED_OUTCOMES.indexOf(/** @type {any} */ (row.outcome)),
    reason: (row) => `${row.reason} ${row.rule || ''}`,
    up: (row) => row.bytesUp ?? -1,
    down: (row) => row.bytesDown ?? -1,
  };

  /**
   * One page of the detail table, sorted by a column, newest first among equals.
   * @param {Row[]} rows
   * @param {{ key: string, descending: boolean }} sort
   * @param {number} pageIndex
   * @param {number} size
   */
  function tablePage(rows, sort, pageIndex, size) {
    const value = COLUMNS[sort.key] || COLUMNS.time;
    const sorted = rows.slice().sort((a, b) => {
      const x = value(a), y = value(b);
      const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return (sort.descending ? -order : order) || b.time - a.time || b.id - a.id;
    });
    const pages = Math.max(1, Math.ceil(sorted.length / size));
    const index = Math.min(Math.max(0, pageIndex), pages - 1);
    return { rows: sorted.slice(index * size, (index + 1) * size), page: index, pages, total: sorted.length, from: sorted.length ? index * size + 1 : 0 };
  }

  /**
   * The Usage chart's round steps, in whole connections. An empty chart keeps a line at 1.
   * @param {number} max
   */
  function axis(max) {
    return max > 0 ? roundAxis(max, 1) : { top: 1, ticks: [0, 1] };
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

  return {
    OUTCOMES, FEED_OUTCOMES, SOURCE_KEYS, ORIGINS, isDirect, badgeOf, originOf, originCounts, routine, programs, groupRows, groupRow, NONE, DAY, PERIODS, defaultFilters, destinationText, valueOf, inScope, passes, filterRows, filterOpen, filterOptions, totals,
    sharer, reportTotals, periodStart, charts, topDestinations, breakdowns, tablePage, axis, formatBytes, formatDuration,
  };
})();
if (typeof module === 'object') module.exports = securityModel;
