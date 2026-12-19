const extensionInstalledEl = document.getElementById('extension-installed');
const extensionCandidatesEl = document.getElementById('extension-candidates');
const extensionTargetEl = /** @type {HTMLSelectElement} */ (document.getElementById('extension-target'));
const extensionStatusEl = document.getElementById('extension-status');
const extensionImportEl = /** @type {HTMLButtonElement} */ (document.getElementById('extension-import'));
const extensionPermissionEl = /** @type {HTMLInputElement} */ (document.getElementById('extension-permission'));
const extensionProgressEl = document.getElementById('extension-progress');
const extensionCheckEl = /** @type {HTMLButtonElement} */ (document.getElementById('extension-check'));
// The actions that wait for another one to finish (extensionAction). They are disabled meanwhile,
// so none looks available while it would drop the click. The table's own are made again with it.
const extensionToolButtons = ['extension-refresh', 'extension-open-code', 'extension-browse', 'extension-vsix']
  .map((id) => /** @type {HTMLButtonElement} */ (document.getElementById(id)));
/** @type {(HTMLButtonElement | HTMLInputElement)[]} */
let extensionRowButtons = [];
// Others that wait for these actions, such as "Apply updates" on the update card (settings-updates.js).
/** @type {((busy: boolean) => void)[]} */
const extensionBusyListeners = [];
let extensionVisible = false;
let extensionBusy = false;
// A code-server or extension update is being prepared or applied.
let extensionUpdating = false;
let extensionRead = 0;
let availableImports = [];

function extensionNode(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// `pending`: the label the button shows, busy, until the action ends (runPending).
function extensionButton(label, action, pending = '') {
  const button = /** @type {HTMLButtonElement} */ (extensionNode('button', label, 'button'));
  button.type = 'button';
  button.disabled = extensionBusy;
  button.addEventListener('click', () => pending ? runPending(button, pending, () => extensionAction(action)) : extensionAction(action));
  extensionRowButtons.push(button);
  return button;
}

function extensionSelection() {
  return [.../** @type {NodeListOf<HTMLInputElement>} */ (extensionCandidatesEl.querySelectorAll('input:checked'))].map((input) => input.value);
}

function extensionControls() {
  extensionProgressEl.classList.toggle('busy', extensionBusy);
  extensionProgressEl.setAttribute('aria-hidden', String(!extensionBusy));
  extensionTargetEl.disabled = extensionBusy;
  extensionImportEl.disabled = extensionBusy || !extensionPermissionEl.checked || !extensionSelection().length;
  // A button pending its own result keeps the focus (runPending); the others are disabled.
  for (const button of [...extensionToolButtons, ...extensionRowButtons]) button.disabled = extensionBusy && button.getAttribute('aria-busy') !== 'true';
  extensionCheckEl.disabled = extensionUpdating || (extensionBusy && extensionCheckEl.getAttribute('aria-busy') !== 'true');
  for (const listener of extensionBusyListeners) listener(extensionBusy);
}

// Packing a large extension folder (Codex is over 1 GB) takes a while before the update starts.
function importExtensions(keys, target = extensionTargetEl.value) {
  extensionStatusEl.textContent = t('Preparing extension imports');
  extensionStatusEl.classList.remove('error');
  return window.host.extensions.import(keys, target);
}

function renderImports(items) {
  availableImports = items;
  extensionCandidatesEl.replaceChildren(...items.map((item) => {
    const label = extensionNode('label', '', 'extension-candidate');
    const input = extensionNode('input');
    input.type = 'checkbox';
    input.value = item.key;
    const name = extensionNode('span', item.name);
    const version = extensionNode('span', `${item.version} / ${item.targetPlatform}`, 'extension-version');
    label.title = item.location;
    label.append(input, name, version);
    return label;
  }));
  if (!items.length) extensionCandidatesEl.append(extensionNode('div', t('No local extension source found.'), 'hint'));
  extensionControls();
}

const EXTENSION_SVG = 'http://www.w3.org/2000/svg';
// A clock for an extension that waits for the minimum release age, a minus for one Open VSX lacks,
// a cross for one whose install failed.
const MISSING_ICONS = { held: [['circle', { cx: 6, cy: 6, r: 5 }], ['path', { d: 'M6 3.2V6l1.9 1.3' }]],
  unavailable: [['circle', { cx: 6, cy: 6, r: 5 }], ['path', { d: 'M3.5 6h5' }]],
  failed: [['circle', { cx: 6, cy: 6, r: 5 }], ['path', { d: 'M4.2 4.2l3.6 3.6M7.8 4.2 4.2 7.8' }]] };
const extensionDate = new Intl.DateTimeFormat(pageLanguage, { month: 'short', day: 'numeric' });

function stateIcon(reason) {
  const icon = document.createElementNS(EXTENSION_SVG, 'svg');
  icon.setAttribute('class', 'icon');
  icon.setAttribute('viewBox', '0 0 12 12');
  icon.setAttribute('aria-hidden', 'true');
  for (const [tag, attributes] of MISSING_ICONS[reason]) {
    const part = document.createElementNS(EXTENSION_SVG, tag);
    for (const [key, value] of Object.entries(attributes)) part.setAttribute(key, String(value));
    icon.append(part);
  }
  return icon;
}

// Why a configured extension is not installed, in place of "Not installed" (#396, #400).
function missingLines(item, target) {
  const missing = item.missing;
  if (!['held', 'unavailable', 'failed'].includes(missing?.reason)) return [extensionNode('div', t('Not installed'), 'extension-muted')];
  const held = missing.reason === 'held';
  const state = extensionNode('div', '', `extension-state ${missing.reason}`);
  const icon = stateIcon(missing.reason);
  if (missing.reason === 'failed') return failedLines(item, target, state, icon);
  state.append(icon, extensionNode('span', held ? t('Waiting {days} days after release', { days: missing.days }) : t('Not on Open VSX')));
  const published = Date.parse(missing.published);
  state.title = held
    ? t('{version} was released on {date}. Worktabs installs a release once it is {days} days old (minimumReleaseAge).',
      { version: missing.version, date: Number.isFinite(published) ? extensionDate.format(published) : '?', days: missing.days })
    : t('Open VSX has no release of {id} for {target} that runs on VS Code {version}.', { id: item.id, target, version: missing.vscode });
  if (!held || !Number.isFinite(missing.eligibleAt)) return [state];
  return [state, extensionNode('div', t('Installs on the first start after {date}', { date: extensionDate.format(missing.eligibleAt) }), 'extension-when')];
}

// A failed install (#400): its error, sanitized by the main process, on one line without the
// `<id>@<version>: ` it starts with (the row names the extension), and "Retry".
function failedLines(item, target, state, icon) {
  const missing = item.missing;
  state.append(icon, extensionNode('span', t('Could not install')));
  state.title = t('Worktabs tries again at the next start.');
  const prefix = `${item.id}${missing.version ? `@${missing.version}` : ''}: `;
  const full = missing.error.toLowerCase().startsWith(prefix.toLowerCase()) ? missing.error : `${prefix}${missing.error}`;
  const error = extensionNode('div', full.slice(prefix.length), 'extension-error-line');
  error.title = full;
  // The list is read again either way: a new failure shows in the row.
  const retry = extensionButton(t('Retry'), () => window.host.extensions.retry(item.id, target).then(async (result) => {
    await refreshExtensions();
    if (result?.error) throw new Error(result.error);
  }), t('Installing…'));
  retry.classList.add('extension-retry-button');
  return [state, error, retry];
}

// In the details of a held-back row: installing the shown release this once, and how to stop
// waiting for this extension altogether.
function heldDetails(item, target) {
  const missing = item.missing;
  const cell = extensionNode('td');
  cell.colSpan = 4;
  const now = extensionNode('div', '', 'extension-install-now');
  const install = extensionButton(t('Install {version} without waiting', { version: missing.version }),
    () => window.host.extensions.installHeld(item.id, target, missing.version).then(async (result) => {
      if (result?.error) throw new Error(result.error);
      await refreshExtensions();
    }), t('Installing…'));
  install.classList.add('extension-install-now-button');
  const published = Date.parse(missing.published);
  const days = Number.isFinite(published) ? Math.floor((Date.now() - published) / (24 * 60 * 60 * 1000)) : '?';
  now.append(install, extensionNode('span', t('Released {days} days ago · this time only. Settings stay unchanged.', { days }), 'extension-install-note'));
  const always = extensionNode('div', '', 'extension-release-age');
  const [before, after] = t('To always install this extension without waiting, add {setting} to minimumReleaseAge in the settings file.', { setting: '\u0000' }).split('\u0000');
  const file = /** @type {HTMLButtonElement} */ (extensionNode('button', t('Open settings file'), 'extension-link extension-settings-file'));
  file.type = 'button';
  file.addEventListener('click', () => window.host.settings.openFile().then((result) => {
    if (result?.error) throw new Error(result.error);
  }).catch(showExtensionError));
  always.append(before, extensionNode('code', `"${item.id}": 0`), after, ' ', file);
  cell.append(now, always);
  const row = extensionNode('tr', '', 'extension-details');
  row.append(cell, extensionNode('td'));
  return row;
}

// The days a release waits for `key` ("default", "code-server" or an extension ID), as a field
// that saves on change (#414). A value the settings file sets itself can go back to its default.
// `age`: { days, own, fallback } from the main process.
function releaseAgeField(key, age, name) {
  const box = extensionNode('span', '', `release-age-field${age.own ? ' own' : ''}`);
  const input = /** @type {HTMLInputElement} */ (extensionNode('input'));
  input.type = 'number';
  input.min = '0';
  input.max = '365';
  input.step = '1';
  input.value = String(age.days);
  input.disabled = extensionBusy;
  input.setAttribute('aria-label', t('Days to wait after a release of {name}', { name }));
  input.title = age.own ? t('Set in the settings file. The default is {days} days.', { days: age.fallback }) : t('The default: {days} days', { days: age.fallback });
  // An empty or partial number is not a choice: the main process refuses it with the reason.
  input.addEventListener('change', () => extensionAction(() => saveReleaseAge(key, input.value === '' ? NaN : Number(input.value))));
  extensionRowButtons.push(input);
  box.append(input, extensionNode('span', t('days')));
  if (age.own) {
    const reset = extensionButton('↺', () => saveReleaseAge(key, null));
    reset.className = 'release-age-reset';
    reset.title = t('Back to the default ({days} days)', { days: age.fallback });
    reset.setAttribute('aria-label', reset.title);
    box.append(reset);
  }
  return box;
}

// Within extensionAction, as the fields and buttons of the list are.
async function saveReleaseAge(key, days) {
  const result = await window.host.extensions.releaseAge(key, days);
  // The list shows the saved days, or again the days before a refused change.
  await refreshExtensions();
  if (result?.error) throw new Error(result.error);
  extensionStatusEl.textContent = t('Saved. Check for updates to look again with these days.');
}

// When a waiting release becomes an ordinary update: the days may have changed since the check,
// so count from the release, with the days now. NaN without a readable time.
function waitingUntil(item) {
  return Date.parse(item.waiting.published) + item.age.days * 24 * 60 * 60 * 1000;
}

// A newer release of an extension in use that the last check found waiting (#414): when it was
// published, when it becomes an ordinary update, and installing it now, this once.
function waitingRow(item, target) {
  const waiting = item.waiting;
  const row = extensionNode('tr', '', 'extension-waiting');
  const cell = extensionNode('td');
  cell.colSpan = 5;
  const line = extensionNode('div', '', 'extension-waiting-line');
  const state = extensionNode('span', '', 'extension-state held');
  const published = Date.parse(waiting.published);
  const eligible = waitingUntil(item);
  state.append(stateIcon('held'), extensionNode('span', Number.isFinite(eligible)
    ? t('{version} is waiting: released {date}, an ordinary update from {eligible}', { version: waiting.version, date: extensionDate.format(published), eligible: extensionDate.format(eligible) })
    : t('{version} is waiting', { version: waiting.version })));
  // A stale selection is refused: the list is read again before the reason shows.
  const install = extensionButton(t('Install {version} without waiting', { version: waiting.version }),
    () => window.host.extensions.installEarly(item.id, target, waiting.version).then(async (result) => {
      if (result?.error) {
        await refreshExtensions();
        throw new Error(result.error);
      }
      return result;
    }));
  install.classList.add('extension-install-now-button');
  line.append(state, install, extensionNode('span', t('This time only. Settings stay unchanged.'), 'extension-install-note'));
  cell.append(line);
  row.append(cell);
  return row;
}

// The target and the version belong to the same read as the button. A target
// selection can change before the new list reaches the dialog.
function extensionSourceCell(item, target, desktop, actions) {
  const cell = extensionNode('td', '', 'extension-source');
  const active = item.active === (desktop ? 'vscode' : 'openvsx');
  const offered = desktop ? item.desktop?.version : item.release;
  const newer = desktop ? item.desktopNewer : item.releaseNewer;
  const source = desktop ? t('VS Code') : t('Open VSX');
  if (active) {
    const current = extensionNode('div', item.version, 'extension-current');
    current.title = item.location;
    if (!item.broken) {
      const status = item.prepared ? t('Prepared') : t('In use');
      current.append(extensionNode('span', status, item.prepared ? 'extension-prepared' : 'extension-in-use'));
      current.title = [status, item.location].filter(Boolean).join('\n');
    }
    if (newer) {
      const mark = extensionNode('span', '', 'extension-update-dot');
      mark.title = t('Update to {version} available from {source}', { version: offered, source });
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', mark.title);
      current.append(mark);
    }
    cell.append(current);
  }
  if (!offered) {
    if (!active) cell.append(extensionNode('span', !desktop && offered === undefined ? t('Not checked') : '—', 'extension-muted'));
    return cell;
  }
  if (active && !newer && !item.broken) {
    if (offered !== item.version) cell.append(extensionNode('span', t('Available: {version}', { version: offered }), 'extension-muted'));
    return cell;
  }
  const choose = desktop ? async () => {
    // A one-click choice must respect the same permission as a batch import.
    if (!extensionPermissionEl.checked) {
      extensionPermissionEl.focus();
      throw new Error(t('Confirm permission before importing.'));
    }
    return importExtensions([item.desktop.key], target);
  } : () => window.host.extensions.openVsx(item.id, target, offered);
  const label = newer ? t('Update to {version}', { version: offered }) : offered;
  if (!desktop && !item.canTake) {
    if (newer) actions.append(extensionNode('span', t('Available: {version}', { version: offered }), 'extension-newer'));
    else if (!active) cell.append(extensionNode('span', offered, 'extension-muted'));
    return cell;
  }
  const button = extensionButton(label, choose);
  if (!newer) button.className = 'extension-offer';
  button.title = t('Use {name} {version} from {source}', { name: item.name, version: offered, source });
  if (desktop) button.title += '\n' + item.desktop.location;
  button.setAttribute('aria-label', button.title);
  // Keep both source versions on the same baseline, even when one can update.
  if (newer) actions.append(button);
  else cell.append(button);
  return cell;
}

function extensionRows(item, target, members = []) {
  const row = extensionNode('tr');
  const name = extensionNode('td');
  const actions = extensionNode('td', '', 'extension-row-actions');
  // Opening the official page does not wait for the other actions.
  const link = /** @type {HTMLButtonElement} */ (extensionNode('button', item.name, 'extension-link extension-name'));
  link.type = 'button';
  // The route resolves { error } when the browser cannot open it.
  link.addEventListener('click', () => window.host.extensions.page(item.id).then((result) => {
    if (result?.error) throw new Error(result.error);
  }).catch(showExtensionError));
  link.title = t('Open the official page for {name}', { name: item.name });
  name.append(link);
  row.append(name);
  if (item.broken) name.append(extensionNode('div', item.repairable ? t('Broken') : t('Broken. Reinstall this extension.'), 'hint error'));
  if (item.broken && item.repairable) {
    const repair = extensionButton(t('Repair'), () => window.host.extensions.repair(item.id, target, item.version));
    repair.classList.add('primary');
    repair.title = t('Reinstall {version} from the same source.', { version: item.version });
    name.append(repair);
  }
  if (item.pack) {
    const member = extensionNode('td', t('Comes with {name} ({version})', item.pack), 'extension-muted');
    member.colSpan = 2;
    row.className = 'extension-member';
    // A member waits as long as its pack.
    row.append(member, extensionNode('td'), actions);
    return [row];
  }
  if (item.active === 'vsix' || item.active === 'existing') {
    const source = item.active === 'vsix' ? t('VSIX file') : t('Existing install');
    const version = item.prepared ? t('Prepared: {version}', { version: item.version }) : item.version;
    const other = extensionNode('div', t('{source} · {version}', { source, version }), 'extension-muted');
    other.title = item.location;
    name.append(other);
  } else if (!item.version) name.append(...missingLines(item, target));

  const other = extensionNode('td');
  const desktop = extensionNode('td');
  const openVsx = extensionNode('td');
  const wait = extensionNode('td', '', 'extension-wait');
  if (item.age) wait.append(releaseAgeField(item.id, item.age, item.name));
  row.append(extensionSourceCell(item, target, true, desktop), extensionSourceCell(item, target, false, openVsx), wait, actions);
  if (item.previous) {
    let label = t('Restore {version}', { version: item.previous });
    if (item.previousSource === 'vsix') label = t('Restore {version} from a VSIX file', { version: item.previous });
    if (item.previousSource === 'existing') label = t('Restore existing install {version}', { version: item.previous });
    const restore = extensionButton(label, () => window.host.extensions.rollback(item.id, target, item.previous));
    restore.className = 'extension-link extension-restore';
    const source = item.previousSource === 'vscode' ? desktop : item.previousSource === 'openvsx' ? openVsx : other;
    source.append(restore);
  }

  const extra = [];
  if (!item.version && item.missing?.reason === 'held') extra.push(heldDetails(item, target));
  if (other.children.length || desktop.children.length || openVsx.children.length) {
    const details = extensionNode('tr', '', 'extension-details');
    details.append(other, desktop, openVsx, extensionNode('td'), extensionNode('td'));
    extra.push(details);
  }
  for (const member of members) extra.push(...extensionRows(member, target));
  // Always in view: it is the reason to look at the row. Days lowered since the check can make
  // it old enough: it is then no longer waiting, and the next check offers it.
  const shown = item.waiting && !(waitingUntil(item) <= Date.now()) ? [waitingRow(item, target)] : [];
  if (!extra.length) return [row, ...shown];

  const toggle = extensionNode('button', '', 'extension-toggle');
  toggle.type = 'button';
  toggle.title = t('Version details for {name}', { name: item.name });
  toggle.setAttribute('aria-label', toggle.title);
  function expand(open) {
    toggle.setAttribute('aria-expanded', String(open));
    row.classList.toggle('expanded', open);
    for (const detail of extra) detail.hidden = !open;
  }
  expand(false);
  toggle.addEventListener('click', () => expand(extra[0].hidden));
  actions.append(toggle);
  return [row, ...extra, ...shown];
}

function extensionTableRows(items, target) {
  // A broken member must stay visible so its Repair action can be found.
  const groups = new Map(items.filter((item) => !item.pack).map((item) => [item.id, []]));
  const top = [];
  for (const item of items) {
    const parent = item.pack && groups.get(item.pack.id);
    if (parent && !item.broken) parent.push(item);
    else top.push(item);
  }
  return top.flatMap((item) => extensionRows(item, target, groups.get(item.id)));
}

function renderExtensionState(data) {
  extensionTargetEl.replaceChildren(...data.targets.map((target) => {
    const option = extensionNode('option', target === data.targets[0] ? t('This computer ({target})', { target }) : t('WSL ({target})', { target }));
    option.value = target;
    return option;
  }));
  extensionTargetEl.value = data.target;
  document.getElementById('extension-code-server').textContent = `code-server ${data.codeServerVersion}`;
  extensionInstalledEl.dataset.target = data.target;
  extensionRowButtons = [];
  document.getElementById('extension-code-server-age').replaceChildren(releaseAgeField('code-server', data.releaseAges['code-server'], 'code-server'));
  document.getElementById('extension-default-age').replaceChildren(extensionNode('span', t('Default')), releaseAgeField('default', data.releaseAges.default, t('other extensions')));
  extensionInstalledEl.replaceChildren(...extensionTableRows(data.rows, data.target));
  renderImports(data.candidates);
  extensionStatusEl.textContent = data.errors.join('\n');
  extensionStatusEl.classList.toggle('error', Boolean(data.errors.length));
}

async function refreshExtensions(check = false) {
  const read = ++extensionRead;
  if (extensionTargetEl.value !== extensionInstalledEl.dataset.target) {
    extensionRowButtons = [];
    extensionInstalledEl.replaceChildren();
    availableImports = [];
    extensionCandidatesEl.replaceChildren();
    extensionPermissionEl.checked = false;
    extensionControls();
  }
  extensionStatusEl.textContent = t('Checking extensions');
  let result;
  try {
    result = check ? await window.host.extensions.check(extensionTargetEl.value || undefined) : await window.host.extensions.list(extensionTargetEl.value || undefined);
  } catch (error) {
    if (!extensionVisible || read !== extensionRead) return;
    throw error;
  }
  if (!extensionVisible || read !== extensionRead) return;
  if (result.error) throw new Error(result.error);
  renderExtensionState(result);
  if (check && !result.errors.length && (!result.update || ['none', 'done', 'failed'].includes(result.update.status)) &&
      !result.rows.some((item) => item.desktopNewer || item.releaseNewer)) extensionStatusEl.textContent = t('No updates found in the configured sources.');
}

async function extensionAction(action) {
  if (extensionBusy) return;
  extensionBusy = true;
  const dialog = settingsDialog;
  extensionControls();
  try {
    const result = await action();
    if (result?.error) throw new Error(result.error);
    if (extensionVisible && result?.queued && settingsDialog === dialog) {
      extensionStatusEl.textContent = '';
      extensionPermissionEl.checked = false;
    }
  } catch (error) {
    if (settingsDialog === dialog) showExtensionError(error);
  } finally {
    extensionBusy = false;
    extensionControls();
  }
}

function showExtensionError(error) {
  if (!extensionVisible) return;
  extensionStatusEl.textContent = error.message;
  extensionStatusEl.classList.add('error');
}

function extensionUpdateChanged(status, previous) {
  const busy = ['preparing', 'waiting', 'applying'].includes(status);
  extensionUpdating = busy;
  extensionControls();
  if (busy || (status === 'available' && !extensionStatusEl.classList.contains('error'))) extensionStatusEl.textContent = '';
  // Refresh installed versions once the switch finishes. The list is local
  // and uses the selected target, including WSL.
  if (extensionVisible && previous && status === 'done' && previous !== 'done') {
    loadInstalledExtensions();
  }
}

function showExtensionManager() {
  extensionVisible = true;
  extensionPermissionEl.checked = false;
  loadInstalledExtensions();
}

function loadInstalledExtensions() {
  // Reads have their own generation guard; reopening must not wait on an older read.
  refreshExtensions().catch(showExtensionError);
}

function hideExtensionManager() {
  extensionVisible = false;
  extensionRead++;
}

extensionTargetEl.addEventListener('change', () => extensionAction(() => refreshExtensions()));
extensionCandidatesEl.addEventListener('change', extensionControls);
extensionPermissionEl.addEventListener('change', extensionControls);
document.getElementById('extension-refresh').addEventListener('click', () => extensionAction(() => refreshExtensions()));
document.getElementById('extension-open-code').addEventListener('click', () => extensionAction(() => window.host.extensions.openCode()));
// Checking the sources takes a while: the button says so until the result shows.
extensionCheckEl.addEventListener('click', () => runPending(extensionCheckEl, t('Checking…'), () => extensionAction(() => refreshExtensions(true))));
for (const [id, kind] of [['extension-browse', 'vscode'], ['extension-vsix', 'vsix']]) {
  document.getElementById(id).addEventListener('click', () => extensionAction(async () => {
    const result = await window.host.extensions.browse(kind);
    if (result.error) throw new Error(result.error);
    if (result.candidates.length) renderImports([...availableImports, ...result.candidates]);
  }));
}
extensionImportEl.addEventListener('click', () => extensionAction(() => importExtensions(extensionSelection())));
