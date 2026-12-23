function attachProjectPicker({ newChat, state, el, icon }) {
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('project-picker'));
  const title = document.getElementById('project-title');
  const filter = /** @type {HTMLInputElement} */ (document.getElementById('project-filter'));
  const list = document.getElementById('project-list');
  const back = document.getElementById('project-back');
  const browse = document.getElementById('project-browse');
  const { groups, basename, foldersOf, branchOf, folderName, keyOf } = sidebarModel;
  let projectQuery = '';
  /** @type {{ name: string, path: string, kind: 'repo' | 'folder' | 'branch' }[]} */
  let choices = [];
  const discovering = () => !state.reposKnown || !state.tabsKnown || state.readingRepos;
  let waitingForProjects = false;
  let revision = 0;

  function message(text) {
    const note = el('p', 'session-empty', text);
    note.setAttribute('role', 'status');
    list.replaceChildren(note);
  }

  function render() {
    const query = filter.value.trim().toLowerCase();
    const buttons = [];
    for (const { name, path, kind } of choices) {
      if (query && !name.toLowerCase().includes(query) && !path.toLowerCase().includes(query)) continue;
      const button = el('button');
      button.type = 'button';
      button.title = path;
      button.append(icon(kind), el('span', '', name), el('small', '', path));
      button.addEventListener('click', () => kind === 'repo' ? selectProject(name, path) : start(path));
      buttons.push(button);
    }
    if (buttons.length) list.replaceChildren(...buttons);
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
    choices = [];
    const projects = groups(state).sort((a, b) => Number(Boolean(b.tabs.length)) - Number(Boolean(a.tabs.length)));
    for (const group of projects) {
      if (group.git) {
        choices.push({ name: group.name, path: group.path, kind: 'repo' });
      } else {
        for (const { path } of foldersOf(state, group)) choices.push({ name: basename(path), path, kind: 'folder' });
      }
    }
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
    choices = targets.map((folder) => ({
      name: branchOf(folder) || folderName(folder), path: folder.path, kind: 'branch',
    }));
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
    showProjects();
    dialog.showModal();
  });
  browse.addEventListener('click', () => start(null));
  back.addEventListener('click', showProjects);
  document.getElementById('project-cancel').addEventListener('click', () => dialog.close());
  filter.addEventListener('input', render);
  filter.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') list.querySelector('button')?.click();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      dialog.close();
      return;
    }
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const rows = [...list.querySelectorAll('button')];
    const index = rows.indexOf(/** @type {HTMLButtonElement} */ (event.target));
    if (index < 0 && event.target !== filter) return;
    event.preventDefault();
    if (event.key === 'ArrowDown') rows[index + 1]?.focus();
    else (rows[index - 1] || filter).focus();
  });

  return () => {
    if (!dialog.open || !waitingForProjects || discovering()) return;
    projectQuery = filter.value;
    showProjects();
  };
}

if (typeof module === 'object') module.exports = { attachProjectPicker };
