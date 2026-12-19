// The card of the configured extensions that could not be installed (#400; failedInstalls in
// extension-management.js), in the look of a failed update. Tabs open without them; the card
// links to Settings, where each one has its error and "Retry". × hides it until the next failure.

// In the tests; a page has it from button-feedback.js, which it loads before this one.
if (typeof module === 'object') var { runPending } = require('../button-feedback');

/**
 * @param {{ element: HTMLElement, host: { showExtensions: () => unknown, dismissInstallFailures: () => unknown }, dom: { el: Function }, t: Function }} options
 */
function createInstallFailuresCard({ element, host, dom, t }) {
  const { el } = dom;

  function textButton(label, className, onClick) {
    const button = el('button', className, label);
    button.type = 'button';
    button.addEventListener('click', () => onClick(button));
    return button;
  }

  /** @param {{ id: string, target: string, local: boolean, distros?: string[] }[] | null | undefined} items */
  function render(items) {
    element.hidden = !items || !items.length;
    if (element.hidden) {
      element.replaceChildren();
      return;
    }
    const head = el('div', 'update-head');
    head.append(el('span', 'update-title', t('Could not install extensions')));
    const close = textButton('×', 'close', () => host.dismissInstallFailures());
    close.title = t('Close');
    close.setAttribute('aria-label', close.title);
    head.append(close);
    const list = el('ul', 'update-items distro-items');
    for (const item of items) {
      const row = el('li');
      const where = el('span', 'detail', item.local ? t('This computer') : 'WSL');
      where.title = item.local ? t('This computer ({target})', { target: item.target })
        : item.distros?.length ? t('WSL ({target}): {distros}', { target: item.target, distros: item.distros.join(', ') }) : t('WSL ({target})', { target: item.target });
      row.append(el('span', 'name', item.id), where);
      list.append(row);
    }
    const actions = el('div', 'update-actions');
    // Stays pressed until Settings shows.
    actions.append(textButton(t('Extensions and updates'), 'text-button', (button) => runPending(button, null, () => host.showExtensions())));
    element.className = 'update failed';
    element.replaceChildren(head, list, actions);
  }

  return { render };
}

if (typeof module === 'object') module.exports = { createInstallFailuresCard };
