// Worktabs releases in the sidebar and Settings share the main process updater.

// In the tests; a page has it from update-card.js, which it loads before this one.
if (typeof module === 'object') var { updateProgressBar } = require('./update-card');
if (typeof module === 'object') var { runPending } = require('../button-feedback');

function createAppUpdateCard({ element, host, dom, t, listText, settings = false, clock = Date.now }) {
  const { el } = dom;

  function title(update) {
    const { version } = update;
    if (update.returnToStable && update.status === 'available') return t('Return to stable v{version}?', { version });
    switch (update.status) {
      case 'available': return t('Worktabs {version} is available', { version });
      case 'downloading': return t('Downloading Worktabs {version}', { version });
      case 'ready': return t('Worktabs {version} is ready', { version });
      case 'waiting': return t('Restarts when the working tabs finish');
      case 'done': return t('Updated to Worktabs {version}', { version });
      default: return t('Could not update Worktabs');
    }
  }

  function textButton(label, className, onClick) {
    const button = el('button', className, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  function detailText(update) {
    if (update.status === 'waiting') return [t('Waiting for: {tabs}', { tabs: listText(update.busy) }), update.detail].filter(Boolean).join('\n');
    if (update.status === 'ready' && update.deferred) return t('Scheduled to install when Worktabs quits.');
    if (update.status === 'ready') return t('It installs when Worktabs quits.');
    if (update.status === 'available' && !update.canApply) {
      return [update.detail, t('Download it from the release page.')].filter(Boolean).join('\n');
    }
    if (update.returnToStable && update.status === 'available') return t('Back up your data first. Older versions may not read settings or data saved by this preview.');
    return update.detail;
  }

  function buttons(update) {
    const notes = (label = t('Release notes')) => textButton(label, 'text-button', () => host.openAppReleaseNotes());
    if (update.returnToStable) {
      const install = textButton(t('Install stable v{version}', { version: update.version }), 'text-button primary', () => host.startAppUpdate(update.version));
      return [...(update.canApply ? [install] : []), notes(), textButton(t('Cancel'), 'text-button', () => host.dismissAppUpdate())];
    }
    switch (update.status) {
      case 'available':
        return update.canApply
          ? [textButton(t('Update'), 'text-button primary', () => host.startAppUpdate()), notes(),
            ...(settings ? [textButton(t('Later'), 'text-button', () => host.dismissAppUpdate())] : []), textButton(t('Skip this version'), 'text-button', () => host.skipAppUpdate())]
          : [notes(t('Release page')), textButton(t('Skip this version'), 'text-button', () => host.skipAppUpdate())];
      case 'ready': {
        // Checking the tabs takes a moment before the window closes or the card says what it waits for.
        const restart = textButton(t('Restart now'), 'text-button primary', () => runPending(restart, t('Checking tabs…'), () => host.restartAppUpdate()));
        return [restart,
          ...(settings && !update.deferred ? [textButton(t('Install on quit'), 'text-button', () => host.installOnQuit())] : []), notes()];
      }
      case 'waiting':
        return [textButton(t('Cancel the restart'), 'text-button', () => host.cancelAppUpdate())];
      case 'done':
        return [notes()];
      case 'failed':
        return update.canApply
          ? [textButton(t('Try again'), 'text-button primary', () => host.startAppUpdate()), notes(t('Release page'))]
          : [notes(t('Release page'))];
      default:
        return [];
    }
  }

  function render(update) {
    element.hidden = !update || update.status === 'none';
    if (element.hidden) {
      element.replaceChildren();
      return;
    }
    const { status } = update;
    const head = el('div', 'update-head');
    head.append(el('span', 'update-title', title(update)));
    if (['available', 'done', 'failed'].includes(status)) {
      const close = textButton('×', 'close', () => host.dismissAppUpdate());
      close.title = t('Close');
      head.append(close);
    }
    const parts = [head];
    if (status === 'downloading') parts.push(updateProgressBar({ el, t, progress: update.progress, clock }));
    if (update.from && status !== 'done') {
      const list = el('ul', 'update-items');
      const row = el('li');
      row.append(el('span', 'name', 'Worktabs'), el('span', 'detail', `${update.from} → ${update.version}`));
      list.append(row);
      parts.push(list);
    }
    const detail = detailText(update);
    if (detail) parts.push(el('p', 'update-detail', detail));
    const actions = buttons(update);
    if (actions.length) {
      const row = el('div', 'update-actions');
      row.append(...actions);
      parts.push(row);
    }
    element.className = `update ${status === 'downloading' ? 'preparing' : status === 'ready' ? 'available' : status}`;
    element.replaceChildren(...parts);
  }

  return { render };
}

if (typeof module === 'object') module.exports = { createAppUpdateCard };
