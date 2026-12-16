// All rows use the same instant. Clip only the drawing, so the inspector
// can report the full observed duration, including time before the axis.
const activityAxis = (() => {
  const duration = 30 * 60 * 1000;

  function layout(history, now) {
    const from = now - duration;
    const percent = (at) => (at - from) / duration * 100;
    const bars = [];
    for (const { start, end, state } of history?.spans || []) {
      const until = end === null ? now : Math.min(end, now);
      if (!Number.isFinite(start) || !Number.isFinite(until) || until <= from || until <= start) continue;
      const left = percent(Math.max(from, start));
      bars.push({ state, start, until, left, width: percent(until) - left, open: end === null });
    }
    const completion = history?.completedAt;
    const check = Number.isFinite(completion) && completion >= from && completion <= now ? percent(completion) : null;
    return { bars, check };
  }

  function ticks(now) {
    return Array.from({ length: 7 }, (_, i) => now - duration + i * duration / 6);
  }

  function time(at, exact = false) {
    const date = new Date(at);
    const parts = [date.getHours(), date.getMinutes()];
    if (exact) parts.push(date.getSeconds());
    return parts.map((n) => String(n).padStart(2, '0')).join(':');
  }

  return { layout, ticks, time, duration };
})();

if (typeof module === 'object') module.exports = activityAxis;
