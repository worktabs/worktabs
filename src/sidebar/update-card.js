// The same update appears in the sidebar or in Extensions and updates.

// In the tests; a page has it from button-feedback.js, which it loads before this one.
if (typeof module === 'object') var { runPending } = require('../button-feedback');

// One sweep of the update card's progress bar (its animation in update-card.css).
const PROGRESS_CYCLE_MS = 1400;

// The bar of an update in progress, for this card and Worktabs' own (app-update-card.js).
// `progress`, the part done from 0 to 1, is known only while a download whose size is known
// runs, and fills the bar. Other steps report nothing (the installer reports no percentage), so
// the bar sweeps, showing only that the update is still going. When progress redraws the card,
// the sweep's phase follows the clock, so it does not jump back.
/** @param {{ el: Function, t: Function, progress?: number | null, clock?: () => number }} options */
function updateProgressBar({ el, t, progress = null, clock = Date.now }) {
  const known = typeof progress === 'number' && Number.isFinite(progress);
  const bar = el('div', known ? 'update-progress determinate' : 'update-progress');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', t('In progress'));
  if (known) {
    const percent = Math.round(Math.min(Math.max(progress, 0), 1) * 100);
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(percent));
    bar.style.setProperty('--done', `${percent}%`);
  } else {
    bar.style.setProperty('--phase', `${-(clock() % PROGRESS_CYCLE_MS)}ms`);
  }
  return bar;
}

function textButtonFor(el) {
  return function textButton(label, className, onClick) {
    const button = el('button', className, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  };
}

function createUpdateCard({ element, host, dom, t, listText, settings = false, clock = Date.now }) {
  const { el } = dom;
  const textButton = textButtonFor(el);
  const titles = {
    available: t('Update available'),
    preparing: t('Preparing the update'),
    waiting: t('Updates when the working tabs finish'),
    applying: t('Updating'),
    done: t('Updated'),
    failed: t('Could not update'),
  };

  function targetName(target) {
    if (target.startsWith('win32-')) return t('Windows');
    if (target.startsWith('darwin-')) return 'macOS';
    if (host.platform === 'linux') return 'Linux';
    return target.startsWith('linux-') ? `WSL ${target.slice(6)}` : target;
  }

  function itemRow(item, done) {
    const row = el('li', item.target ? 'target-update' : '');
    const name = item.target ? `${targetName(item.target)} · ${item.name}` : item.name;
    let version = item.from ? `${item.from} → ${item.to}` : item.to;
    if (done) {
      version = !item.target ? item.to : item.target.startsWith('linux-') && host.platform !== 'linux'
        ? t('Prepared: {version}', { version: item.to }) : t('Updated to {version}', { version: item.to });
    }
    row.append(el('span', 'name', name), el('span', done ? 'detail completed' : 'detail', version));
    return row;
  }

  let blocked = false;
  /** @type {HTMLButtonElement | null} */
  let apply = null;

  function render(update) {
    apply = null;
    element.hidden = !update || update.status === 'none';
    if (element.hidden) {
      element.replaceChildren();
      return;
    }
    const { status, items = [], completed = [] } = update;
    const retry = status === 'failed' && update.retryTarget ? targetName(update.retryTarget) : '';
    const head = el('div', 'update-head');
    head.append(el('span', 'update-title', retry ? t('Could not update {target}', { target: retry }) : titles[status]));
    if (['available', 'done', 'failed'].includes(status)) {
      const close = textButton('×', 'close', () => host.dismissUpdate());
      close.title = t('Close');
      head.append(close);
    }
    const list = el('ul', 'update-items');
    for (const item of completed) list.append(itemRow(item, true));
    for (const item of items) list.append(itemRow(item, status === 'done'));
    const parts = [head];
    if (['preparing', 'applying'].includes(status)) parts.push(updateProgressBar({ el, t, progress: update.progress, clock }));
    parts.push(list);
    const detail = status === 'waiting' ? [t('Waiting for: {tabs}', { tabs: listText(update.busy) }), update.detail].filter(Boolean).join('\n') : update.detail;
    if (retry && detail && settings) {
      const details = el('details', 'update-error');
      details.append(el('summary', '', t('Error details')), el('p', 'update-detail', detail));
      parts.push(details);
    } else if (detail) parts.push(el('p', 'update-detail', detail));
    // Link to extension management when an update needs attention.
    // Stays pressed until Settings shows.
    const extensions = () => {
      const button = textButton(t('Extensions and updates'), 'text-button', () => runPending(button, null, () => host.showExtensions()));
      return button;
    };
    if (status === 'available') {
      const actions = el('div', 'update-actions');
      apply = textButton(settings ? t('Apply updates') : t('Update'), 'text-button primary', () => host.startUpdate());
      apply.disabled = blocked;
      actions.append(apply, textButton(t('Later'), 'text-button', () => host.dismissUpdate()));
      if (!settings) actions.append(extensions());
      parts.push(actions);
    } else if (status === 'waiting') {
      const actions = el('div', 'update-actions');
      actions.append(textButton(t('Cancel the update'), 'text-button', () => host.cancelUpdate()));
      parts.push(actions);
    } else if (retry && settings) {
      const actions = el('div', 'update-actions');
      apply = textButton(t('Retry {target} only', { target: retry }), 'text-button primary', () => host.retryUpdate());
      apply.disabled = blocked;
      actions.append(apply);
      parts.push(actions);
    } else if (status === 'failed' && !settings) {
      const actions = el('div', 'update-actions');
      actions.append(extensions());
      parts.push(actions);
    }
    element.className = `update ${status}`;
    element.replaceChildren(...parts);
  }

  /** @param {boolean} value */
  function block(value) {
    blocked = value;
    if (apply) apply.disabled = value;
  }

  return { render, block };
}

if (typeof module === 'object') module.exports = { PROGRESS_CYCLE_MS, createUpdateCard, textButtonFor, updateProgressBar };
