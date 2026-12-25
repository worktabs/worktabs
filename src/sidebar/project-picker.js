function attachProjectPicker({ newChat, state, el, icon, logo, repoLogo }) {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('project-picker'));
  const title = document.getElementById('project-title');
  const filter = /** @type {HTMLInputElement} */ (document.getElementById('project-filter'));
  const list = document.getElementById('project-list');
  const back = document.getElementById('project-back');
  const browse = document.getElementById('project-browse');
  const { groups, projectChoices, foldersOf, branchOf, folderName, keyOf } = sidebarModel;
  let projectQuery = '';
  /** @typedef {{ name: string, path: string, kind: 'repo' | 'folder' | 'branch' }} Choice */
  /** @typedef {{ key?: 'withSessions' | 'recent' | 'other', label?: string, items: Choice[] }} Section */
  /** @type {Section[]} */
  let listing = [];
  // The sections the user folded or unfolded since New chat opened the picker.
  /** @type {Partial<Record<Section['key'], boolean>>} */
  let toggled = {};
  const discovering = () => !state.reposKnown || !state.tabsKnown || state.readingRepos;
  let waitingForProjects = false;
  let revision = 0;
  let shownProviders;

  function message(text) {
    const note = el('p', 'session-empty', text);
    note.setAttribute('role', 'status');
    list.replaceChildren(note);
  }

  function updateRepoIcon(button) {
    const name = repoLogo(button.dataset.repoKey) || '';
    if (button.dataset.logo === name) return;
    button.dataset.logo = name;
    const mark = name ? logo(name) : icon('repo');
    if (button.firstElementChild) button.firstElementChild.replaceWith(mark);
    else button.append(mark);
  }

  function projectRow({ name, path, kind }) {
    const button = el('button', 'project');
    button.type = 'button';
    button.title = path;
    if (kind === 'repo') {
      button.setAttribute('data-repo-key', keyOf(path));
      updateRepoIcon(button);
    } else button.append(icon(kind));
    button.append(el('span', '', name), el('small', '', path));
    button.addEventListener('click', () => kind === 'repo' ? selectProject(name, path) : start(path));
    return button;
  }

  /** @param {Section} group */
  function section({ key, label, items }) {
    const open = toggled[key] ?? (key === listing[0].key);
    const body = el('div');
    body.id = `${key}-projects`;
    body.hidden = !open;
    body.append(...items.map(projectRow));
    const toggle = el('button', 'section-label');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-controls', body.id);
    toggle.append(icon('chevron'), el('span', '', label), el('span', 'count', String(items.length)));
    // In place, so that the heading keeps the focus and the list its scroll position.
    toggle.addEventListener('click', () => {
      toggled[key] = body.hidden;
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded', String(!body.hidden));
    });
    const head = el('h3', 'section-head');
    head.append(toggle);
    const node = el('section');
    node.append(head, body);
    return node;
  }

  // The list's buttons that are not in a folded section, headings included.
  function shownButtons() {
    return [...list.querySelectorAll('button')].filter((button) => !/** @type {HTMLElement} */ (button.parentNode).hidden);
  }

  function render() {
    shownProviders = state.providers;
    const query = filter.value.trim().toLowerCase();
    const matching = ({ name, path }) => name.toLowerCase().includes(query) || path.toLowerCase().includes(query);
    // A search goes through every section and lists the matches without headings.
    const nodes = listing.flatMap((group) => {
      const items = group.items.filter(matching);
      if (!items.length) return [];
      return group.key && !query ? [section(group)] : items.map(projectRow);
    });
    if (nodes.length) list.replaceChildren(...nodes);
    else message(waitingForProjects ? t('Loading…') : t('No matches'));
    list.scrollTop = 0;
  }

  function showProjects() {
    revision++;
    waitingForProjects = discovering();
    title.textContent = t('Select a project');
    browse.hidden = false;
    back.hidden = true;
    filter.hidden = false;
    filter.value = projectQuery;
    const { withSessions, recent, other } = projectChoices(state);
    listing = [
      { key: 'withSessions', label: t('Projects with sessions'), items: withSessions },
      { key: 'recent', label: t('Used in the last 7 days'), items: recent },
      { key: 'other', label: t('Other projects'), items: other },
    ];
    listing = listing.filter((group) => group.items.length);
    render();
    filter.focus();
  }

  async function selectProject(name, path) {
    waitingForProjects = false;
    const request = ++revision;
    projectQuery = filter.value;
    title.textContent = name;
    browse.hidden = true;
    back.hidden = false;
    filter.hidden = true;
    message(t('Loading…'));
    back.focus();
    const items = await window.host.getWorktrees(path).catch((error) => ({ error: error.message }));
    // Escape, Back or reopening the picker while Git was reading cancels even a single match.
    if (!dialog.open || request !== revision) return;
    if (!Array.isArray(items)) return message(items.error);
    const current = groups(state).find((candidate) => candidate.key === keyOf(path) && candidate.git);
    const targets = current ? foldersOf(state, current, items) : [];
    if (!targets.length) return message(t('No worktrees'));
    if (targets.length === 1) return start(targets[0].path);
    title.textContent = t('Select a worktree');
    listing = [{ items: targets.map((folder) => ({
      name: branchOf(folder) || folderName(folder), path: folder.path, kind: 'branch',
    })) }];
    filter.hidden = false;
    filter.value = '';
    render();
    filter.focus();
  }

  function start(path) {
    if (!dialog.open) return;
    if (path && state.removing.has(keyOf(path))) return message(t('Removing…'));
    dialog.close();
    return runPending(newChat, null, () => window.host.newChat(path));
  }

  newChat.addEventListener('click', () => {
    if (newChat.getAttribute('aria-busy') === 'true') return;
    projectQuery = '';
    toggled = {};
    showProjects();
    dialog.showModal();
  });
  browse.addEventListener('click', () => start(null));
  back.addEventListener('click', showProjects);
  document.getElementById('project-cancel').addEventListener('click', () => dialog.close());
  filter.addEventListener('input', render);
  filter.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') shownButtons().find((button) => button.classList.contains('project'))?.click();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      dialog.close();
      return;
    }
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const rows = shownButtons();
    const index = rows.indexOf(/** @type {HTMLButtonElement} */ (event.target));
    if (index < 0 && event.target !== filter) return;
    event.preventDefault();
    // From the filter, past the headings to the first project, if one shows.
    const first = event.target === filter && rows.find((row) => row.classList.contains('project'));
    if (event.key === 'ArrowDown') (first || rows[index + 1])?.focus();
    else (rows[index - 1] || filter).focus();
  });

  return () => {
    if (!dialog.open) return;
    if (waitingForProjects && !discovering()) {
      projectQuery = filter.value;
      showProjects();
    } else if (shownProviders !== state.providers) {
      shownProviders = state.providers;
      for (const button of list.querySelectorAll('[data-repo-key]')) updateRepoIcon(button);
    }
  };
}

if (typeof module === 'object') module.exports = { attachProjectPicker };
