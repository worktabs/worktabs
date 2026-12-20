// Observed half-open intervals, indexed by the store's in-memory row
// sequence. Never hold a session object or a provider payload here.
// Keep the longest period Activity offers whatever it shows, so switching
// needs no new data. Memory stays under MAX_ROWS × MAX_INTERVALS small
// objects; a row holds a change every minute for about 17 hours.
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS = 512;
const MAX_INTERVALS = 1024;

function trim(track, cutoff) {
  while (track.spans.length && track.spans[0].end !== null && track.spans[0].end <= cutoff) track.spans.shift();
  if (track.completedAt !== null && track.completedAt < cutoff) track.completedAt = null;
  return track.spans.length || track.completedAt !== null;
}

class ActivityHistory {
  constructor() {
    this.tracks = new Map();
    this.nextSweep = 0;
  }

  forget(seq) {
    this.tracks.delete(seq);
  }

  // Bound stale rows even if Activity is never opened. Avoid walking
  // unrelated rows on every state change or every card read.
  sweep(now) {
    if (now < this.nextSweep) return;
    this.nextSweep = now + 60000;
    for (const [seq, track] of this.tracks) {
      if (!trim(track, now - WINDOW_MS)) this.forget(seq);
    }
  }

  observe(seq, state, at) {
    if (!Number.isFinite(at)) return;
    this.sweep(at);
    const active = state === 'working' || state === 'waiting';
    const track = this.tracks.get(seq) || { spans: [], at, completedAt: null };
    if (at < track.at) return;
    track.at = at;
    trim(track, at - WINDOW_MS);
    const last = track.spans.at(-1);
    if (last?.end === null && last.state !== state) {
      if (last.start === at) track.spans.pop();
      else last.end = at;
    }
    if (active) {
      const previous = track.spans.at(-1);
      if (previous?.state === state && previous.end === at) previous.end = null;
      else if (!previous || previous.end !== null) track.spans.push({ state, start: at, end: null });
      if (track.spans.length > MAX_INTERVALS) track.spans.shift();
    } else if (state === 'done') track.completedAt = at;

    // Retain the most recently observed rows under pressure. Eviction
    // means unknown history, never a reason to infer a state.
    this.tracks.delete(seq);
    if (track.spans.length || track.completedAt !== null) this.tracks.set(seq, track);
    if (this.tracks.size > MAX_ROWS) this.tracks.delete(this.tracks.keys().next().value);
  }

  // Intervals from before a restart (activity-log.js), for a row that has none yet. They are
  // closed: nothing was observed between the last record and now.
  restore(seq, history, now) {
    if (!history || this.tracks.has(seq)) return;
    const spans = history.spans
      .filter((span) => Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start && span.end <= now)
      .slice(-MAX_INTERVALS)
      .map(({ state, start, end }) => ({ state, start, end }));
    const completedAt = Number.isFinite(history.completedAt) && history.completedAt <= now ? history.completedAt : null;
    const track = { spans, at: Math.max(completedAt ?? 0, ...spans.map((span) => span.end)), completedAt };
    if (!trim(track, now - WINDOW_MS)) return;
    this.tracks.set(seq, track);
    if (this.tracks.size > MAX_ROWS) this.tracks.delete(this.tracks.keys().next().value);
  }

  read(seq, now) {
    this.sweep(now);
    const track = this.tracks.get(seq);
    if (!track) return { spans: [], completedAt: null };
    if (!trim(track, now - WINDOW_MS)) this.forget(seq);
    // Leave the known start intact for elapsed text and the end open for
    // the visible clock. Clip to the shared axis only when drawing.
    return { spans: track.spans.map((span) => ({ ...span })), completedAt: track.completedAt };
  }
}

module.exports = { ActivityHistory, WINDOW_MS, MAX_ROWS, MAX_INTERVALS };
