// Times as the side bar shows them, apart from the page so they can be tested: when the usage
// windows reset and how far into them we are (usage.js and codex-usage.js, in the main process),
// and how long each conversation has been in its state (sidebar.js). The page loads this as a plain script; the main process and the
// tests require it.

// In the main process and the tests, the UI language's `t`; a page has its own (src/i18n/page.js).
if (typeof module === 'object') var { t } = require('../i18n');

function weekdayName(day) {
  return [t('Sun'), t('Mon'), t('Tue'), t('Wed'), t('Thu'), t('Fri'), t('Sat')][day];
}

// A local time, short, for the middle of a phrase: "15:00" today, "tomorrow 9:00" or "yesterday
// 9:00" next to it, "10/3 9:00" otherwise ("10/3 (Fri) 9:00" with the weekday).
function timeText(date, now, { weekday = false } = {}) {
  const time = `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
  // Rounded: a day with a daylight saving change is not 24 hours long.
  const days = Math.round((startOfDay(date) - startOfDay(new Date(now))) / 86400000);
  if (days === 0) return time;
  if (days === 1) return t('tomorrow {time}', { time });
  if (days === -1) return t('yesterday {time}', { time });
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return weekday ? t('{date} ({weekday}) {time}', { date: day, weekday: weekdayName(date.getDay()), time }) : `${day} ${time}`;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

// The states whose time a conversation row tells: how long it has worked or waited, or how long
// ago its turn ended. Not idle: such a conversation was opened again (after a restart, say) or
// interrupted, and when the app saw that says little.
const ONGOING = ['working', 'waiting'];
const ENDED = ['done', 'error'];

// How long a conversation has been in its state (`since`, in ms), short enough for its row:
// "12 min", "3 h", "2 d" while it works or waits, "5 min ago" once its turn has ended. Empty in
// its first minute.
function elapsedText(state, since, now) {
  const ended = ENDED.includes(state);
  if (!ended && !ONGOING.includes(state)) return '';
  const minutes = Math.floor((now - since) / 60000);
  // Also without a time (NaN).
  if (!(minutes >= 1)) return '';
  const hours = Math.floor(minutes / 60);
  const amount =
    hours < 1 ? t('{count} min', { count: minutes }) : hours < 24 ? t('{count} h', { count: hours }) : t('{count} d', { count: Math.floor(hours / 24) });
  return ended ? t('{amount} ago', { amount }) : amount;
}

// Since when a conversation has been in its state, for its row's title: "since 14:03", "since
// yesterday 9:00". Empty for the states elapsedText leaves out.
function sinceText(state, since, now) {
  if (![...ONGOING, ...ENDED].includes(state) || !Number.isFinite(since)) return '';
  return t('since {time}', { time: timeText(new Date(since), now) });
}

// How much of a usage window has passed at `now`, in percent to a tenth: where its usage would be
// if it went up evenly and reached 100% at the reset. A window starts its length (`minutes`)
// before its reset (`resetsAt`, unix seconds). null when the length is unknown, or when `now` is
// not inside the window: it has reset, or the reset is further away than the window is long.
function windowPace(resetsAt, minutes, now) {
  const length = minutes * 60000;
  const left = resetsAt * 1000 - now;
  if (!(length > 0) || !(left > 0) || left > length) return null;
  return Math.round((1 - left / length) * 1000) / 10;
}

// All three views use the same words and clock. Silence is an estimate,
// never a request or a failed result.
function activityText(display, now) {
  const { state, since, questions, approvals, children, background, progress, possibleStall, outcome, unread } = display;
  let label = t('Idle');
  const extra = [];
  let elapsed = elapsedText(state, since, now);
  const quiet = display.quietChildren || 0;
  if (state === 'quiet') {
    // A Claude subagent's own row in Activity (#486): silent for the stall window, or no longer
    // counted as running, and no record confirmed its end.
    const age = Number.isFinite(progress) ? elapsedText('working', progress, now) : '';
    return { label: t('Not confirmed to end'), elapsed: age ? t('Last heard {age} ago', { age }) : '', detail: t('Whether they succeeded is unknown.') };
  }
  if (display.settled) {
    // The parent's turn ended while children it started were never heard to end (#457), or a
    // subagent's row whose end a record confirmed (#486).
    label = state === 'error' ? (display.subagent ? t('Failed') : t('Error')) : t('Done');
    if (quiet) {
      const age = Number.isFinite(progress) ? elapsedText('working', progress, now) : '';
      extra.push(age ? t('Subagents not confirmed to end: {count} (last heard {age} ago)', { count: quiet, age })
        : t('Subagents not confirmed to end: {count}', { count: quiet }), t('Whether they succeeded is unknown.'));
    }
  } else if (state === 'waiting') {
    label = questions && approvals ? t('Approval and question') : questions ? t('Question') : t('Approval');
    if (questions + approvals > 1) extra.push(t('Pending decisions: {count}', { count: questions + approvals }));
  } else if (state === 'working') {
    const kinds = {
      command: t('Running command'), edit: t('Editing'), mcp: t('Using MCP'), tool: t('Using tool'), reply: t('Writing reply'),
    };
    label = possibleStall ? t('Possible stall') : kinds[display.kind] || t('Working');
    if (Number.isFinite(progress)) {
      const age = elapsedText('working', progress, now);
      extra.push(age ? t('Last progress {age} ago', { age }) : t('Recent progress'));
    }
  } else if (state === 'error') {
    label = unread ? t('Error · unread') : t('Error');
  } else if (state === 'done') {
    label = t('Done · unread');
  } else if (outcome === 'interrupted') {
    label = t('Interrupted');
  } else if (outcome === 'completed') {
    label = t('Completed · read');
  } else if (outcome === 'failed') label = t('Last turn failed');
  if (state === 'idle' && outcome) elapsed = elapsedText('done', display.outcomeAt, now);
  // Children: active ones, those not heard from in the stall window, and the failures a record
  // confirmed. Silence counts as neither a success nor a failure.
  const kids = [
    children ? t('Active subagents: {count}', { count: children }) : '',
    quiet && !display.settled ? t('Subagents not responding: {count}', { count: quiet }) : '',
    display.failedChildren ? t('Failed subagents: {count}', { count: display.failedChildren }) : '',
    display.hiddenChildren ? t('Dismissed subagents: {count} (shown again on new activity)', { count: display.hiddenChildren }) : '',
  ].filter(Boolean);
  extra.unshift(...kids);
  // Commands that outlive the turn: the row keeps its outcome and says they still run.
  if (background) extra.push(t('Background commands: {count}', { count: background }));
  if (!elapsed && ['waiting', 'working'].includes(state) && Number.isFinite(since) && since <= now) elapsed = t('<1 min');
  return { label, elapsed, detail: extra.join(' · ') };
}

if (typeof module === 'object') module.exports = { activityText, elapsedText, sinceText, timeText, windowPace };
