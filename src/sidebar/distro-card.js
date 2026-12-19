// The card that asks whether to scan a WSL distribution found installed but not chosen yet
// (newDistros in repository-service.js). It asks about one at a time; the next shows once that
// one is answered. "Scan" adds it to repoSources and "Don't scan" to ignoredRepoSources, so that
// it is not asked about again; × asks again at the next start.

/**
 * @param {{ element: HTMLElement, host: { answerDistro: (name: string, scan: boolean) => unknown, putOffDistros: () => unknown }, dom: { el: Function }, t: Function }} options
 */
function createDistroCard({ element, host, dom, t }) {
  const { el } = dom;

  function textButton(label, className, onClick) {
    const button = el('button', className, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  /** @param {string[] | null | undefined} names */
  function render(names) {
    element.hidden = !names || !names.length;
    if (element.hidden) {
      element.replaceChildren();
      return;
    }
    const [name] = names;
    const head = el('div', 'update-head');
    head.append(el('span', 'update-title', t('New WSL distribution')));
    const close = textButton('×', 'close', () => host.putOffDistros());
    close.title = t('Ask again at the next start');
    close.setAttribute('aria-label', close.title);
    head.append(close);
    const list = el('ul', 'update-items distro-items');
    const row = el('li');
    row.append(el('span', 'name', name));
    if (names.length > 1) row.append(el('span', 'detail', t('{count} more', { count: names.length - 1 })));
    list.append(row);
    const actions = el('div', 'update-actions');
    actions.append(
      textButton(t('Scan'), 'text-button primary', () => host.answerDistro(name, true)),
      textButton(t("Don't scan"), 'text-button', () => host.answerDistro(name, false)),
    );
    element.className = 'update distro';
    element.replaceChildren(head, list, el('p', 'update-detail', t('Scan for repositories and list them?')), actions);
  }

  return { render };
}

if (typeof module === 'object') module.exports = { createDistroCard };
