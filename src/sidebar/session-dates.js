// Both pages receive one row per conversation family. Only a user prompt
// changes its date. A restored session may have no recorded prompt at all.
if (typeof module === 'object') var { t } = require('../i18n');

function createSessionDates(language, overrides = []) {
  const month = new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric' });
  const shortDate = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric' });
  const clock = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const toggled = new Set(overrides);

  // Compare calendar dates even on a 23- or 25-hour day.
  function day(date) {
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
  }

  function groups(rows, today) {
    const result = new Map();
    // A stable sort preserves tab and creation order for undated conversations.
    for (const row of [...rows].sort((a, b) => (b.lastPromptAt || 0) - (a.lastPromptAt || 0))) {
      const date = new Date(row.lastPromptAt);
      const age = row.lastPromptAt > 0 ? Math.max(0, today - day(date)) : NaN;
      const key = !Number.isFinite(age) ? 'unknown' : age === 0 ? 'today'
        : age <= 7 ? 'week' : age <= 30 ? 'month' : date.getFullYear() + '-' + date.getMonth();
      if (!result.has(key)) {
        const label = key === 'unknown' ? t('Date unknown') : key === 'today' ? t('Today')
          : key === 'week' ? t('Past 7 days') : key === 'month' ? t('Past 30 days') : month.format(date);
        const expanded = (key === 'today' || key === 'week') !== toggled.has(key);
        result.set(key, { key, label, expanded, rows: [], working: 0, waiting: 0, done: 0 });
      }
      const group = result.get(key);
      group.rows.push(row);
      if (row.state === 'working') group.working++;
      else if (row.state === 'waiting') group.waiting++;
      else if (row.unread || row.state === 'done') group.done++;
    }
    return [...result.values()];
  }

  function stamp(at, today) {
    const date = new Date(at);
    const age = today - day(date);
    if (!at || !Number.isFinite(age)) return '—';
    if (age <= 0) return clock.format(date);
    if (age === 1) return t('Yesterday');
    return age <= 30 ? t('{count} days ago', { count: age }) : shortDate.format(date);
  }

  function toggle(key) {
    if (!toggled.delete(key)) toggled.add(key);
    return [...toggled];
  }

  function heading(button, group, filtering = false) {
    const expanded = filtering || group.expanded;
    button.disabled = filtering;
    button.setAttribute('aria-expanded', String(expanded));
    const title = group.label + ' (' + group.rows.length + ')';
    const labels = [title];
    button.replaceChildren((expanded ? '▾ ' : '▸ ') + title);
    if (!expanded) {
      for (const [state, label] of [['waiting', t('Waiting for input')], ['working', t('Working')], ['done', t('Unread')]]) {
        if (!group[state]) continue;
        const count = button.ownerDocument.createElement('span');
        count.className = 'group-count';
        count.title = label + ' ' + group[state];
        labels.push(count.title);
        const dot = button.ownerDocument.createElement('span');
        dot.className = 'dot ' + state;
        count.append(dot, String(group[state]));
        button.append(count);
      }
    }
    button.setAttribute('aria-label', labels.join(' · '));
    return expanded;
  }

  return { day, groups, stamp, toggle, heading };
}

if (typeof module === 'object') module.exports = { createSessionDates };
