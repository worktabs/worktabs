// The Locations page in Settings (#367): where the side bar lists repositories from. Its
// checkboxes are part of the draft that Save writes (repoSources and ignoredRepoSources in the
// settings file); "Add root" changes git's ghq.root at once, after showing the command. Below
// them (#484), the repositories added by hand, the GitHub owners hidden from "Repositories not
// cloned", that section itself and the GitHub Enterprise Server hosts are part of the draft too
// (repos, hiddenGithubOwners, unclonedRepos, githubHosts): what is taken out stays listed, struck
// through with Undo, until Save. "Add…" adds a repository at once, as "Add repository…" does.

/** @typedef {{ name: string, state: 'chosen' | 'ignored' | 'new', installed: boolean | null, count: number }} SourceDistro */
/** @typedef {{ alias: string, chosen: boolean, inConfig: boolean, count: number }} SourceHost */
/** @typedef {{ platform: string, ghq: boolean, wslError: string | null,
 *   roots: { from: 'env' | 'config' | 'default', rows: { path: string, primary: boolean, count: number }[] } | { error: string },
 *   view: { local: { chosen: boolean, count: number }, wsl: { known: boolean, distros: SourceDistro[] } | null, ssh: SourceHost[], unknown: string[] },
 * } & import('./sources-choice.js').LocationLists} SourcesState */

const SOURCE_CHECK = 'M3.5 8.5 6.5 11.5 12.5 4.75';

const sourcesPage = {
  root: /** @type {HTMLElement} */ (document.getElementById('settings-repos')),
  /** @type {SourcesState | null} */
  state: null,
  /** @type {string | null} */
  error: null,
  loading: false,
  /** The platform the dialog was opened on, for the sections shown while the page loads. */
  platform: '',
  /** What the user checked, by row: 'ghq', 'wsl:<name>', 'ssh:<alias>'. */
  /** @type {Map<string, boolean>} */
  checks: new Map(),
  /** The folder picked with "Add a root…", waiting for "Add root". */
  /** @type {{ root: string, command: string } | null} */
  adding: null,
  /** @type {string | null} */
  addError: null,
  /** The lists below the sources, as edited. */
  /** @type {import('./sources-choice.js').LocationDraft} */
  draft: { removedRepos: new Set(), shownOwners: new Set(), uncloned: null, githubHosts: null },
  /** What "Add…" under "Repositories added by hand" could not do. */
  /** @type {string | null} */
  repoError: null,
  /** The host being typed, and why "Add" did not take it. */
  hostText: '',
  /** @type {string | null} */
  hostError: null,
  run: 0,
};

function resetRepoSources(platform = '') {
  sourcesPage.state = null;
  sourcesPage.error = null;
  sourcesPage.loading = false;
  sourcesPage.platform = platform;
  sourcesPage.checks.clear();
  sourcesPage.adding = null;
  sourcesPage.addError = null;
  sourcesPage.draft = { removedRepos: new Set(), shownOwners: new Set(), uncloned: null, githubHosts: null };
  sourcesPage.repoError = null;
  sourcesPage.hostText = '';
  sourcesPage.hostError = null;
  sourcesPage.run++;
  sourcesPage.root.replaceChildren();
}

// Read once each time the dialog opens; switching tabs keeps what was checked.
async function showRepoSources() {
  renderRepoSources();
  if (sourcesPage.state || sourcesPage.loading) return;
  sourcesPage.loading = true;
  const run = sourcesPage.run;
  const reply = await window.host.sources.state().catch((error) => ({ error: error.message }));
  if (run !== sourcesPage.run) return;
  sourcesPage.loading = false;
  if (reply?.error) sourcesPage.error = reply.error;
  else sourcesPage.state = reply;
  renderRepoSources();
}

/** @param {SourcesState} state @returns {import('./sources-choice.js').SourceChecks} */
function initialSourceChecks(state) {
  const { view } = state;
  return {
    ghq: view.local.chosen,
    wsl: Object.fromEntries((view.wsl?.distros || []).map(({ name, state: answer }) => [name, answer === 'chosen'])),
    ssh: Object.fromEntries(view.ssh.map(({ alias, chosen }) => [alias, chosen])),
  };
}

/** @param {SourcesState} state @returns {import('./sources-choice.js').SourceChecks} */
function currentSourceChecks(state) {
  const initial = initialSourceChecks(state);
  const read = (key, fallback) => sourcesPage.checks.get(key.toLowerCase()) ?? fallback;
  return {
    ghq: read('ghq', initial.ghq),
    wsl: Object.fromEntries(Object.entries(initial.wsl).map(([name, on]) => [name, read(`wsl:${name}`, on)])),
    ssh: Object.fromEntries(Object.entries(initial.ssh).map(([alias, on]) => [alias, read(`ssh:${alias}`, on)])),
  };
}

// What Save sends: the rows changed, or null when the page was not read or nothing changed.
function repoSourceChoices() {
  const { state } = sourcesPage;
  return state ? changedSources(initialSourceChecks(state), currentSourceChecks(state)) : null;
}

// What Save sends for the lists below the sources, or null (changedLocations).
function repoLocationChanges() {
  const { state } = sourcesPage;
  return state ? changedLocations(state, sourcesPage.draft) : null;
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function srcEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** @param {string} label @param {(event: MouseEvent) => any} onClick @param {string} [className] */
function srcButton(label, onClick, className = 'button') {
  const button = /** @type {HTMLButtonElement} */ (srcEl('button', className, label));
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

/**
 * @param {string} key
 * @param {boolean} checked
 * @param {(checked: boolean) => void} [onChange] in place of keeping the check by `key`
 */
function srcCheckbox(key, checked, onChange) {
  const box = srcEl('span', 'checkbox');
  const input = /** @type {HTMLInputElement} */ (srcEl('input'));
  input.type = 'checkbox';
  input.checked = checked;
  input.dataset.source = key;
  input.addEventListener('change', () => {
    if (onChange) onChange(input.checked);
    else sourcesPage.checks.set(key.toLowerCase(), input.checked);
    input.closest('.src-row')?.classList.toggle('off', !input.checked);
  });
  box.innerHTML = `<svg class="check" viewBox="0 0 16 16" aria-hidden="true"><path d="${SOURCE_CHECK}" /></svg>`;
  box.prepend(input);
  return box;
}

/** @param {number} count */
function srcCount(count) {
  return count === 1 ? t('1 repo') : t('{count} repos', { count });
}

/** @param {string} title @param {HTMLElement} [action] */
function srcSection(title, action) {
  const head = srcEl('div', 'src-section');
  head.append(srcEl('strong', '', title));
  if (action) head.append(action);
  return head;
}

/** @param {(HTMLElement | string)[]} rows */
function srcList(rows) {
  const list = srcEl('div', 'src-list');
  list.append(...rows);
  return list;
}

/**
 * A row with a checkbox.
 * @param {{ key: string, name: string, checked: boolean, badges?: [string, string][], why?: string, count?: number }} row
 */
function srcCheckRow({ key, name, checked, badges = [], why, count }) {
  const row = srcEl('label', checked ? 'src-row' : 'src-row off');
  row.append(srcCheckbox(key, checked), srcEl('span', 'name', name));
  for (const [kind, text] of badges) row.append(srcEl('span', `badge ${kind}`, text));
  if (why) row.append(srcEl('span', 'why', why));
  if (count) row.append(srcEl('span', 'count', srcCount(count)));
  return row;
}

/** @param {string} text */
const srcEmpty = (text) => srcEl('div', 'src-empty', text);
/** @param {string} text */
const srcError = (text) => srcEl('div', 'src-error', text);

/** @param {string} platform */
function srcPlaceTitle(platform) {
  if (platform === 'win32') return t('This PC (Windows)');
  if (platform === 'darwin') return t('This Mac');
  return t('This PC');
}

/** @param {'env' | 'config' | 'default'} from @param {boolean} ghq */
function srcRootsNote(from, ghq) {
  if (from === 'env') return ghq ? t('Read from GHQ_ROOT. Change it in your environment variables.') : t('Read from GHQ_ROOT. Change it in your environment variables. Without ghq, Worktabs scans them.');
  if (from === 'config') return ghq ? t("Read from ghq.root in git's settings.") : t("Read from ghq.root in git's settings. Without ghq, Worktabs scans them.");
  return ghq ? t('ghq.root is not set, so ~/ghq is used.') : t('ghq.root is not set, so ~/ghq is used. Without ghq, Worktabs scans it.');
}

async function browseSourceRoot() {
  const run = sourcesPage.run;
  const reply = await window.host.sources.browseRoot().catch((error) => ({ error: error.message }));
  if (run !== sourcesPage.run) return;
  sourcesPage.addError = reply?.error || null;
  if (reply?.root) sourcesPage.adding = { root: reply.root, command: reply.command };
  renderRepoSources();
}

/** @param {HTMLButtonElement} button */
async function addSourceRoot(button) {
  const { adding } = sourcesPage;
  if (!adding) return;
  const run = sourcesPage.run;
  await runPending(button, t('Adding…'), async () => {
    const reply = await window.host.sources.addRoot(adding.root).catch((error) => ({ error: error.message }));
    if (run !== sourcesPage.run) return;
    if (reply?.error) sourcesPage.addError = reply.error;
    else {
      // Added, but a ghq.root read after it still decides where clones go.
      sourcesPage.addError = reply?.warning || null;
      sourcesPage.adding = null;
      sourcesPage.state = reply;
    }
  });
  if (run === sourcesPage.run) renderRepoSources();
}

function srcLocalSection(/** @type {SourcesState | null} */ state, /** @type {string} */ platform) {
  const roots = state?.roots;
  const fixed = Boolean(roots && ('error' in roots || roots.from === 'env'));
  const add = srcButton(t('Add a root…'), browseSourceRoot);
  add.disabled = !state || fixed;
  const nodes = [srcSection(srcPlaceTitle(platform), add)];
  const toggle = srcEl('label', 'src-check');
  toggle.append(srcCheckbox('ghq', sourcesPage.checks.get('ghq') ?? state?.view.local.chosen ?? true), srcEl('span', '', t('List repositories under these roots')));
  if (!state) toggle.querySelector('input').disabled = true;
  nodes.push(toggle);
  if (!roots) nodes.push(srcList([srcEmpty(t('Loading…'))]));
  else if ('error' in roots) nodes.push(srcList([srcError(roots.error)]));
  else {
    nodes.push(srcList(roots.rows.map(({ path, primary, count }) => {
      const row = srcEl('div', 'src-row');
      row.append(srcEl('span', 'path', path));
      if (primary) row.append(srcEl('span', 'badge here', t('New clones go here')));
      row.append(srcEl('span', 'count', srcCount(count)));
      return row;
    })));
    nodes.push(srcEl('div', 'hint src-note', srcRootsNote(roots.from, state.ghq)));
  }
  if (sourcesPage.adding) {
    const { root, command } = sourcesPage.adding;
    const confirm = srcEl('div', 'src-confirm');
    const actions = srcEl('div', 'actions');
    actions.append(srcButton(t('Add root'), (event) => addSourceRoot(/** @type {HTMLButtonElement} */ (event.currentTarget)), 'button primary'),
      srcButton(t('Cancel'), () => { sourcesPage.adding = null; sourcesPage.addError = null; renderRepoSources(); }));
    confirm.append(srcEl('div', '', t('{path} becomes where new clones go. The current roots are still read; nothing is moved.', { path: root })),
      srcEl('div', 'command', t('Runs: {command}', { command })), actions);
    nodes.push(confirm);
  }
  if (sourcesPage.addError) nodes.push(srcEl('div', 'hint error', sourcesPage.addError));
  return nodes;
}

function srcWslSection(/** @type {SourcesState | null} */ state) {
  const nodes = [srcSection(t('WSL distributions'))];
  const wsl = state?.view.wsl;
  if (!state || !wsl) {
    nodes.push(srcList([srcEmpty(t('Loading…'))]));
    return nodes;
  }
  const rows = [];
  if (state.wslError) rows.push(srcError(t('Could not list the WSL distributions: {error}', { error: state.wslError })));
  for (const distro of wsl.distros) {
    const key = `wsl:${distro.name}`;
    /** @type {[string, string][]} */
    const badges = [];
    let why;
    if (distro.installed === false) {
      badges.push(['warn', t('Not installed')]);
      why = t('Read once it is installed');
    } else if (distro.state === 'new') badges.push(['new', t('Not answered')]);
    else if (distro.state === 'ignored') why = t("Don't scan");
    rows.push(srcCheckRow({ key, name: distro.name, checked: sourcesPage.checks.get(key.toLowerCase()) ?? distro.state === 'chosen', badges, why, count: distro.count }));
  }
  if (!rows.length) rows.push(srcEmpty(t('No WSL distributions on this PC.')));
  nodes.push(srcList(rows));
  if (state.wslError) nodes.push(srcEl('div', 'hint src-note', t('Showing only the distributions in the settings.')));
  else if (wsl.distros.length) nodes.push(srcEl('div', 'hint src-note', t('Checked distributions are scanned. Unchecked ones are not asked about in the sidebar.')));
  return nodes;
}

function srcSshSection(/** @type {SourcesState | null} */ state) {
  const nodes = [srcSection(t('SSH hosts'))];
  if (!state) {
    nodes.push(srcList([srcEmpty(t('Loading…'))]));
    return nodes;
  }
  const rows = state.view.ssh.map((host) => {
    const key = `ssh:${host.alias}`;
    return srcCheckRow({ key, name: host.alias, checked: sourcesPage.checks.get(key.toLowerCase()) ?? host.chosen, badges: host.inConfig ? [] : [['warn', t('Not in ~/.ssh/config')]], count: host.count });
  });
  nodes.push(srcList(rows.length ? rows : [srcEmpty(t('No Host entries in ~/.ssh/config.'))]));
  nodes.push(srcEl('div', 'hint src-note', t('Chosen from Host entries in ~/.ssh/config. Only checked hosts are connected to.')));
  return nodes;
}

/**
 * A row of one of the lists, with its button at the end. A row taken out stays, struck through,
 * with Undo in place of the button.
 * @param {{ text: string, className: string, removed: boolean, action: string, onToggle: () => void }} row
 */
function srcListRow({ text, className, removed, action, onToggle }) {
  const row = srcEl('div', removed ? 'src-row removed' : 'src-row');
  const button = srcButton(removed ? t('Undo') : action, onToggle);
  button.setAttribute('aria-label', `${removed ? t('Undo') : action}: ${text}`);
  row.append(srcEl('span', className, text), button);
  return row;
}

/** @param {Set<string>} set @param {string} entry */
function srcToggle(set, entry) {
  if (set.has(entry)) set.delete(entry);
  else set.add(entry);
  renderRepoSources();
}

/** @param {HTMLButtonElement} button */
async function addRepoFromSettings(button) {
  const run = sourcesPage.run;
  await runPending(button, t('Adding…'), async () => {
    const reply = await window.host.sources.addRepo().catch((error) => ({ error: error.message }));
    if (run !== sourcesPage.run || !sourcesPage.state) return;
    sourcesPage.repoError = reply?.error || null;
    if (typeof reply?.root === 'string') {
      // Already listed: adding it again takes back a removal not saved yet.
      sourcesPage.draft.removedRepos.delete(reply.root);
      if (!sourcesPage.state.repos.includes(reply.root)) sourcesPage.state.repos = [...sourcesPage.state.repos, reply.root];
    }
  });
  if (run === sourcesPage.run) renderRepoSources();
}

function srcReposSection(/** @type {SourcesState | null} */ state) {
  const add = srcButton(t('Add…'), (event) => addRepoFromSettings(/** @type {HTMLButtonElement} */ (event.currentTarget)));
  add.disabled = !state;
  const nodes = [srcSection(t('Repositories added by hand'), add)];
  if (!state) {
    nodes.push(srcList([srcEmpty(t('Loading…'))]));
    return nodes;
  }
  const { removedRepos } = sourcesPage.draft;
  const rows = state.repos.map((repo) => srcListRow({
    text: repo, className: 'path', removed: removedRepos.has(repo), action: t('Remove from list'),
    onToggle: () => srcToggle(removedRepos, repo),
  }));
  nodes.push(srcList(rows.length ? rows : [srcEmpty(t('No repositories added by hand.'))]));
  if (sourcesPage.repoError) nodes.push(srcEl('div', 'hint error', sourcesPage.repoError));
  nodes.push(srcEl('div', 'hint src-note', t('Added with “+ > Add repository…”. Removing one from the list does not delete its folder.')));
  return nodes;
}

// Takes the host typed in the field into the draft. Returns false, with the reason shown under
// the field, when it is not a host name or is listed already.
function takeGithubHost() {
  const { state, draft } = sourcesPage;
  if (!state) return true;
  const hosts = draft.githubHosts ?? state.githubHosts;
  const entry = githubHostEntry(sourcesPage.hostText, hosts);
  if ('error' in entry) {
    sourcesPage.hostError = entry.error === 'duplicate' ? t('{host} is already in the list.', { host: sourcesPage.hostText.trim() })
      : t('Enter a host name, such as git.example.co.jp.');
    return false;
  }
  draft.githubHosts = [...hosts, entry.host];
  sourcesPage.hostText = '';
  sourcesPage.hostError = null;
  return true;
}

function addGithubHost() {
  takeGithubHost();
  renderRepoSources();
  /** @type {HTMLInputElement | null} */ (sourcesPage.root.querySelector('.src-host-field'))?.focus();
}

// Save with a host typed but not added: it is added first, rather than lost. A host listed
// already needs nothing more; one that is not a host name stops Save (false).
function takeTypedGithubHost() {
  const { state, draft } = sourcesPage;
  if (!state || !sourcesPage.hostText.trim()) return true;
  const entry = githubHostEntry(sourcesPage.hostText, draft.githubHosts ?? state.githubHosts);
  if ('error' in entry && entry.error === 'duplicate') return true;
  const taken = takeGithubHost();
  renderRepoSources();
  return taken;
}

function srcGithubSection(/** @type {SourcesState | null} */ state) {
  const nodes = [srcSection(t('GitHub'))];
  if (!state) {
    nodes.push(srcList([srcEmpty(t('Loading…'))]));
    return nodes;
  }
  const { draft } = sourcesPage;
  const toggle = srcEl('label', 'src-check');
  toggle.append(srcCheckbox('uncloned', draft.uncloned ?? state.uncloned, (on) => { draft.uncloned = on; }),
    srcEl('span', '', t('Show repositories not cloned')));
  nodes.push(toggle, srcEl('div', 'hint src-note', t('Lists the repositories of the accounts and organizations gh is signed in to under “Repositories not cloned” in the sidebar. When off, gh is not asked.')));

  nodes.push(srcEl('div', 'label src-label', t('Hidden owners')));
  const owners = state.hiddenOwners.map((owner) => srcListRow({
    text: owner, className: 'name', removed: draft.shownOwners.has(owner), action: t('Show'),
    onToggle: () => srcToggle(draft.shownOwners, owner),
  }));
  nodes.push(srcList(owners.length ? owners : [srcEmpty(t('No owners hidden. “Hide this owner” on an owner row adds one.'))]));

  nodes.push(srcEl('div', 'label src-label', t('GitHub Enterprise Server hosts')));
  const hosts = draft.githubHosts ?? state.githubHosts;
  const rows = hosts.map((host) => srcListRow({
    text: host, className: 'name', removed: false, action: t('Remove'),
    onToggle: () => {
      draft.githubHosts = hosts.filter((entry) => entry !== host);
      renderRepoSources();
    },
  }));
  nodes.push(srcList(rows.length ? rows : [srcEmpty(t('No hosts added.'))]));
  const add = srcEl('div', 'field-row src-add');
  const input = /** @type {HTMLInputElement} */ (srcEl('input', 'field src-host-field'));
  input.type = 'text';
  input.spellcheck = false;
  input.placeholder = 'git.example.co.jp';
  input.value = sourcesPage.hostText;
  input.setAttribute('aria-label', t('GitHub Enterprise Server hosts'));
  input.addEventListener('input', () => { sourcesPage.hostText = input.value; });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    addGithubHost();
  });
  add.append(input, srcButton(t('Add'), () => addGithubHost()));
  nodes.push(add);
  if (sourcesPage.hostError) nodes.push(srcEl('div', 'hint error', sourcesPage.hostError));
  nodes.push(srcEl('div', 'hint src-note', t("Add only GitHub Enterprise Server hosts gh is not signed in to. github.com and gh's hosts need no entry.")));
  return nodes;
}

function renderRepoSources() {
  const { state, error } = sourcesPage;
  const platform = state?.platform || sourcesPage.platform;
  const nodes = [srcEl('div', 'note', t('Choose where the sidebar lists repositories from.'))];
  if (error) nodes.push(srcEl('div', 'hint error', error));
  nodes.push(...srcLocalSection(state, platform));
  if (platform === 'win32') nodes.push(...srcWslSection(state));
  nodes.push(...srcSshSection(state));
  if (state?.view.unknown.length) {
    const strip = srcEl('div', 'src-unknown', t('Entries not recognized (kept in the settings file):'));
    for (const entry of state.view.unknown) strip.append(' ', srcEl('code', '', entry));
    nodes.push(strip);
  }
  nodes.push(...srcReposSection(state), ...srcGithubSection(state));
  const scroll = sourcesPage.root.scrollTop;
  sourcesPage.root.replaceChildren(...nodes);
  sourcesPage.root.scrollTop = scroll;
}
