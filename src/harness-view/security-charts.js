// The charts of the Security view's Report tab. Each function draws what security-model.js counted
// into the element it is given, in place of what was there. What the rows are and when they are
// drawn is up to security.js.

/**
 * @param {{ el: (tag: string, className?: string | null, text?: unknown) => HTMLElement,
 *   bytesNode: (value: number, className: string) => HTMLElement, whole: Intl.NumberFormat, percent: Intl.NumberFormat,
 *   weekday: (index: number) => string }} options
 * `weekday`: the name of a day, from Monday.
 */
function createSecurityCharts({ el, bytesNode, whole, percent, weekday }) {
  const model = securityModel;
  const SVG = 'http://www.w3.org/2000/svg';

  /**
   * @param {string} tag
   * @param {Record<string, string | number>} [attributes]
   */
  function svg(tag, attributes = {}) {
    const node = /** @type {SVGElement} */ (document.createElementNS(SVG, tag));
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    return node;
  }

  // A chart is drawn at the width of its card, so its text keeps its size.
  const widthOf = (/** @type {HTMLElement} */ node) => Math.max(280, Math.round(node.clientWidth || 0) || 720);

  /**
   * A stacked bar per bucket, by final outcome. Each bar is named by its counts.
   * @template {{ ok: number, closed: number, rejected: number, error: number, total: number }} T
   * @param {HTMLElement} target
   * @param {T[]} items
   * @param {(item: T) => string} label
   * @param {string} title
   * @param {number} height
   * @param {number} [every] label every nth bar; by default as many as fit
   */
  function bars(target, items, label, title, height, every = 0) {
    const { top: max, ticks } = model.axis(Math.max(0, ...items.map((item) => item.total)));
    // Room for the longest number of the axis, at about 7 px a character.
    const left = Math.max(36, 8 + 7 * Math.max(...ticks.map((tick) => whole.format(tick).length)));
    const width = widthOf(target), bottom = 20, top = 8;
    const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': title });
    const plot = height - bottom - top;
    for (const tick of ticks) {
      const y = top + plot - (tick / max) * plot;
      chart.append(svg('line', { x1: left, x2: width, y1: y, y2: y, class: 'sec-grid-line' }));
      const text = svg('text', { x: left - 6, y: y + 3, 'text-anchor': 'end' });
      text.textContent = whole.format(tick);
      chart.append(text);
    }
    const step = (width - left) / Math.max(1, items.length);
    const gap = Math.min(step * 0.28, 14);
    const labelEvery = every || Math.max(1, Math.ceil(items.length / Math.max(1, Math.floor((width - left) / 48))));
    items.forEach((item, i) => {
      const x = left + i * step + gap / 2;
      const name = label(item);
      const counts = model.OUTCOMES.map((outcome) => `${outcome.toUpperCase()} ${whole.format(item[outcome])}`).join(', ');
      const group = svg('g', { tabindex: 0, role: 'img', 'aria-label': `${name}: ${counts}` });
      let y = top + plot;
      for (const outcome of model.OUTCOMES) {
        if (!item[outcome]) continue;
        const h = (item[outcome] / max) * plot;
        y -= h;
        group.append(svg('rect', { x, y, width: Math.max(1, step - gap), height: Math.max(h, 0.5), class: `sec-col ${outcome}` }));
      }
      const tip = svg('title');
      tip.textContent = `${name}: ${counts}`;
      group.append(tip);
      chart.append(group);
      if (i % labelEvery === 0) {
        const text = svg('text', { x: x + (step - gap) / 2, y: height - 5, 'text-anchor': 'middle' });
        text.textContent = name;
        chart.append(text);
      }
    });
    target.replaceChildren(chart);
  }

  /** @param {HTMLElement} target @param {ReturnType<typeof model.charts>} charts */
  function heatmap(target, { heat, heatMax }) {
    const width = widthOf(target), left = 30, top = 14, rowHeight = 19;
    const cell = (width - left) / 24;
    const height = top + 7 * rowHeight;
    const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': t('Connections by weekday and hour') });
    heat.forEach((row, day) => {
      const name = svg('text', { x: left - 6, y: top + day * rowHeight + rowHeight * 0.68, 'text-anchor': 'end' });
      name.textContent = weekday(day);
      chart.append(name);
      row.forEach((value, hour) => {
        const rect = svg('rect', {
          x: left + hour * cell + 1, y: top + day * rowHeight + 1, width: Math.max(1, cell - 2), height: rowHeight - 2, rx: 2, class: 'sec-heat',
          'fill-opacity': heatMax ? 0.07 + 0.93 * (value / heatMax) : 0.07,
        });
        const tip = svg('title');
        tip.textContent = `${weekday(day)} ${hour}:00 · ${whole.format(value)}`;
        rect.append(tip);
        chart.append(rect);
      });
    });
    for (const hour of [0, 6, 12, 18]) {
      const text = svg('text', { x: left + hour * cell + cell / 2, y: 10, 'text-anchor': 'middle' });
      text.textContent = String(hour);
      chart.append(text);
    }
    target.replaceChildren(chart);
  }

  // The share of each final outcome. HANDOFF is counted beside it: how it ended is not known.
  /** @param {HTMLElement} target @param {ReturnType<typeof model.reportTotals>} sum */
  function donut(target, sum) {
    const chart = svg('svg', { viewBox: '0 0 120 120', width: 120, height: 120, role: 'img', 'aria-label': t('Outcomes') });
    const r = 46, length = 2 * Math.PI * r;
    let offset = 0;
    chart.append(svg('circle', { cx: 60, cy: 60, r, class: 'sec-ring' }));
    for (const outcome of model.OUTCOMES) {
      if (!sum.final || !sum.counts[outcome]) continue;
      const part = (sum.counts[outcome] / sum.final) * length;
      chart.append(svg('circle', {
        cx: 60, cy: 60, r, class: `sec-arc ${outcome}`, 'stroke-dasharray': `${part} ${length - part}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 60 60)',
      }));
      offset += part;
    }
    const total = svg('text', { x: 60, y: 62, 'text-anchor': 'middle', class: 'sec-total' });
    total.textContent = whole.format(sum.final);
    const unit = svg('text', { x: 60, y: 77, 'text-anchor': 'middle', class: 'sec-unit' });
    unit.textContent = t('connections');
    chart.append(total, unit);
    const list = el('ul', 'sec-legend');
    for (const outcome of model.OUTCOMES) {
      const item = el('li', outcome);
      item.append(el('span', null, outcome.toUpperCase()), el('b', null, sum.final ? percent.format(sum.counts[outcome] / sum.final) : '—'));
      list.append(item);
    }
    const handoff = el('li', 'handoff');
    handoff.title = t('Handed to another app, whose next step is outside Worktabs. Not in the shares.');
    handoff.append(el('span', null, t('HANDOFF (apart)')), el('b', null, whole.format(sum.counts.handoff)));
    list.append(handoff);
    target.replaceChildren(chart, list);
  }

  /**
   * A bar per name, against the longest.
   * @param {HTMLElement} target
   * @param {{ name: string, total: number }[]} items
   * @param {(name: string) => string} label
   * @param {(name: string) => string} className
   * @param {string} empty what to say without items
   */
  function shares(target, items, label, className, empty) {
    const list = el('ul', 'sec-bars');
    const max = Math.max(1, ...items.map((item) => item.total));
    for (const item of items) {
      const row = el('li');
      const name = el('span', item.name === model.NONE ? 'sec-na' : null, label(item.name));
      const track = el('i');
      const fill = el('s', className(item.name));
      fill.style.width = `${(item.total / max) * 100}%`;
      track.append(fill);
      row.append(name, track, el('b', null, whole.format(item.total)));
      list.append(row);
    }
    if (!items.length) list.append(el('li', 'sec-empty', empty));
    target.replaceChildren(list);
  }

  /**
   * The destinations with the most connections, each with its outcomes stacked.
   * @param {HTMLElement} list
   * @param {ReturnType<typeof model.topDestinations>['items']} items
   * @param {(name: string) => string} sourceName
   * @param {string} empty what to say without items
   */
  function destinations(list, items, sourceName, empty) {
    list.replaceChildren();
    const max = Math.max(1, ...items.map((item) => item.total));
    for (const item of items) {
      const row = el('li');
      const name = el('span', 'sec-dest');
      name.append(item.host);
      if (item.sources.length) {
        name.append(el('em', null, item.sources.map(sourceName).join(' · ')));
      }
      const stats = el('span', 'sec-stats');
      stats.append(whole.format(item.total));
      // Electron reports no bytes: a destination only it reached says so, never 0 B.
      if (item.measured) {
        stats.append(' · ↑', bytesNode(item.up, 'up'), ' ↓', bytesNode(item.down, 'dl'));
        // The bytes are of the measured ones only: say how many are missing.
        if (item.unmeasured) stats.append(' · ', el('span', 'sec-na', t('{count} not measured', { count: whole.format(item.unmeasured) })));
      } else stats.append(' · ', el('span', 'sec-na', t('Not measured')));
      const stack = el('span', 'sec-stack');
      stack.style.width = `${(item.total / max) * 100}%`;
      stack.setAttribute('role', 'img');
      stack.setAttribute('aria-label', model.FEED_OUTCOMES.filter((outcome) => item[outcome]).map((outcome) => `${outcome.toUpperCase()} ${whole.format(item[outcome])}`).join(', '));
      for (const outcome of model.FEED_OUTCOMES) {
        if (!item[outcome]) continue;
        const part = el('s', outcome);
        part.style.flex = String(item[outcome]);
        stack.append(part);
      }
      row.append(name, stats, stack);
      list.append(row);
    }
    if (!items.length) list.append(el('li', 'sec-empty', empty));
  }

  return { bars, heatmap, donut, shares, destinations };
}

if (typeof module === 'object') module.exports = { createSecurityCharts };
