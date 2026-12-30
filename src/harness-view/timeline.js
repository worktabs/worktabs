// All rows use the same instant. Clip only the drawing, so the inspector
// can report the full observed duration, including time before the axis.
const activityAxis = (() => {
  const minute = 60 * 1000;
  // Each period puts its ticks on round local times, `step` apart. A day has a whole number of
  // steps divisible by four, so every second or fourth tick lands on the same times each day.
  /** @type {Record<string, { duration: number, step: number }>} */
  const periods = {
    '30m': { duration: 30 * minute, step: 5 * minute },
    '2h': { duration: 120 * minute, step: 30 * minute },
    '8h': { duration: 480 * minute, step: 120 * minute },
    '24h': { duration: 1440 * minute, step: 240 * minute },
  };
  const defaultPeriod = '2h';
  const UNFINISHED = ['working', 'waiting', 'quiet'];

  /**
   * Bars as percentages of the axis. `minWidth`, also a percentage, keeps a short interval
   * visible; `short` marks one widened to it, which the page draws over its neighbours.
   * `start` and `until` stay the observed times for the inspector.
   * `unknown`: where a subagent not confirmed to end was last heard from (`unknownFrom`, #486), from
   * which its end is not known up to now; `heard` says whether that time is on the axis.
   * @param {{ spans?: { state: string, start: number, end: number | null }[], completedAt?: number | null, unknownFrom?: number } | null | undefined} history
   * @param {number} now
   * @param {number} duration
   * @param {number} [minWidth]
   */
  function layout(history, now, duration, minWidth = 0) {
    const from = now - duration;
    const percent = (at) => (at - from) / duration * 100;
    const bars = [];
    for (const { start, end, state } of history?.spans || []) {
      const until = end === null ? now : Math.min(end, now);
      if (!Number.isFinite(start) || !Number.isFinite(until) || until <= from || until <= start) continue;
      const left = percent(Math.max(from, start));
      bars.push({ state, start, until, left, width: percent(until) - left, open: end === null, short: false });
    }
    // Widen in place, so a dense stretch overlaps rather than shifting later bars off their times.
    for (const bar of bars) {
      if (bar.width >= minWidth) continue;
      bar.short = true;
      bar.width = minWidth;
      bar.left = Math.max(0, Math.min(bar.left, 100 - minWidth));
    }
    const completion = history?.completedAt;
    const check = Number.isFinite(completion) && completion >= from && completion <= now ? percent(completion) : null;
    const heard = history?.unknownFrom;
    const unknown = Number.isFinite(heard) && heard < now ? { left: percent(Math.max(from, heard)), heard: heard >= from } : null;
    return { bars, check, unknown };
  }

  /**
   * The subagents Activity folds away: ended, with nothing to draw on the axis. One with a
   * subagent of its own that stays is kept too, so no row loses the row it is indented under.
   * @template {{ depth: number, state?: string, display?: { state: string }, timeline?: Parameters<typeof layout>[0] }} Child
   * @param {Child[]} children in the order shown, each followed by its own subagents
   * @param {number} now
   * @param {number} duration
   * @returns {Set<Child>}
   */
  function foldedChildren(children, now, duration) {
    const folded = new Set();
    let keptDepth = 0;
    for (const child of children.toReversed()) {
      const { bars, check, unknown } = layout(child.timeline, now, duration);
      const drawn = bars.length > 0 || check !== null || unknown !== null;
      if (drawn || UNFINISHED.includes(child.display?.state || child.state) || child.depth < keptDepth) keptDepth = child.depth;
      else folded.add(child);
    }
    return folded;
  }

  /**
   * The round local times on the axis before `now`, with their place in percent and their
   * number of steps since midnight.
   * @param {number} now
   * @param {string} period
   * @returns {{ at: number, left: number, index: number }[]}
   */
  function ticks(now, period) {
    const { duration, step } = periods[period];
    if (!Number.isFinite(now)) return [];
    const from = now - duration;
    const start = new Date(from);
    const steps = step / minute;
    const sinceMidnight = start.getHours() * 60 + start.getMinutes() + (start.getSeconds() * 1000 + start.getMilliseconds()) / minute;
    const result = [];
    // Count wall-clock minutes, so a time zone offset or a daylight saving change keeps them round.
    for (let n = Math.ceil(sinceMidnight / steps); ; n++) {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, n * steps);
      const at = date.getTime();
      if (at >= now) break;
      if (at < from || at <= (result.at(-1)?.at ?? -Infinity)) continue;
      const index = Math.round((date.getHours() * 60 + date.getMinutes()) / steps);
      result.push({ at, left: (at - from) / duration * 100, index });
    }
    return result;
  }

  /**
   * Which tick labels to show on an axis `width` pixels wide whose labels measure `widths` and
   * whose "Now" label at the right end measures `nowWidth`: every tick, or every second or
   * fourth counted from midnight, so the same times keep their labels as the axis moves. No
   * label crosses an end of the axis or the "Now" label.
   * @param {{ left: number, index: number }[]} marks
   * @param {string} period
   * @param {number} width
   * @param {number[]} widths
   * @param {number} nowWidth
   */
  function fit(marks, period, width, widths, nowWidth, gap = 8) {
    const { duration, step } = periods[period];
    const spacing = width * step / duration;
    const widest = Math.max(0, ...widths);
    let stride = 1;
    while (stride * spacing < widest + gap && stride < 64) stride *= 2;
    const limit = width - nowWidth - gap;
    return marks.map((mark, i) => {
      const center = mark.left / 100 * width;
      return width > 0 && mark.index % stride === 0 && center - widths[i] / 2 >= 0 && center + widths[i] / 2 <= limit;
    });
  }

  function time(at, exact = false) {
    const date = new Date(at);
    const parts = [date.getHours(), date.getMinutes()];
    if (exact) parts.push(date.getSeconds());
    return parts.map((n) => String(n).padStart(2, '0')).join(':');
  }

  return { layout, foldedChildren, ticks, fit, time, periods, defaultPeriod };
})();

if (typeof module === 'object') module.exports = activityAxis;
