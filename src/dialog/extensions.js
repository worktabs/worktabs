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
const extensionArchEl = /** @type {HTMLSelectElement} */ (document.getElementById('extension-arch'));
const extensionViews = new Map(['compare', 'windows', 'wsl'].map((view) =>
  [view, /** @type {HTMLButtonElement} */ (document.getElementById('extension-' + view))]));
const extensionExpandEl = document.getElementById('extension-expand');
const extensionDisclosures = new Map();
let extensionView = 'compare';
let extensionLocalTarget = '';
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
  extensionArchEl.disabled = extensionBusy;
  for (const button of extensionViews.values()) button.disabled = extensionBusy;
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
// waiting for this extension altogether: its own field in the Wait column, which saves at once,
// so the settings file need not be opened.
function heldDetails(item, target) {
  const cell = extensionNode('td');
  cell.colSpan = 4;
  appendHeldDetails(item, target, cell);
  const row = extensionNode('tr', '', 'extension-details');
  row.append(cell, extensionNode('td'));
  return row;
}

function appendHeldDetails(item, target, cell) {
  const missing = item.missing;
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
  always.textContent = t('To always install this extension without waiting, set its Wait to 0 days.');
  cell.append(now, always);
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
  const row = extensionNode('tr', '', 'extension-waiting');
  const cell = extensionNode('td');
  cell.colSpan = 5;
  cell.append(waitingLine(item, target));
  row.append(cell);
  return row;
}

function waitingLine(item, target) {
  const waiting = item.waiting;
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
  return line;
}

// The target and the version belong to the same read as the button. A target
// selection can change before the new list reaches the dialog.
function extensionSourceCell(item, target, desktop, actions, showSource = false) {
  const cell = extensionNode(showSource ? 'div' : 'td', '', 'extension-source');
  const active = item.active === (desktop ? 'vscode' : 'openvsx');
  const offered = desktop ? item.desktop?.version : item.release;
  const newer = desktop ? item.desktopNewer : item.releaseNewer;
  const source = desktop ? t('VS Code') : t('Open VSX');
  if (showSource) cell.append(extensionNode('span', source));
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

function extensionPageLink(item) {
  // Opening the official page does not wait for the other actions.
  const link = /** @type {HTMLButtonElement} */ (extensionNode('button', item.name, 'extension-link extension-name'));
  link.type = 'button';
  // The route resolves { error } when the browser cannot open it.
  link.addEventListener('click', () => window.host.extensions.page(item.id).then((result) => {
    if (result?.error) throw new Error(result.error);
  }).catch(showExtensionError));
  link.title = t('Open the official page for {name}', { name: item.name });
  return link;
}

function appendRepair(item, target, name) {
  if (item.broken) name.append(extensionNode('div', item.repairable ? t('Broken') : t('Broken. Reinstall this extension.'), 'hint error'));
  if (item.broken && item.repairable) {
    const repair = extensionButton(t('Repair'), () => window.host.extensions.repair(item.id, target, item.version));
    repair.classList.add('primary');
    repair.title = t('Reinstall {version} from the same source.', { version: item.version });
    name.append(repair);
  }
}

function restoreButton(item, target) {
  let label = t('Restore {version}', { version: item.previous });
  if (item.previousSource === 'vsix') label = t('Restore {version} from a VSIX file', { version: item.previous });
  if (item.previousSource === 'existing') label = t('Restore existing install {version}', { version: item.previous });
  const restore = extensionButton(label, () => window.host.extensions.rollback(item.id, target, item.previous));
  restore.className = 'extension-link extension-restore';
  return restore;
}

function extensionRows(item, target, members = []) {
  const row = extensionNode('tr');
  const name = extensionNode('td');
  const actions = extensionNode('td', '', 'extension-row-actions');
  name.append(extensionPageLink(item));
  row.append(name);
  appendRepair(item, target, name);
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
    const restore = restoreButton(item, target);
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
  const shown = waitingVersion(item) ? [waitingRow(item, target)] : [];
  if (!extra.length) return [row, ...shown];

  extensionDisclosure(item, row, actions, extra);
  return [row, ...extra, ...shown];
}

function extensionDisclosure(item, row, actions, extra) {
  const toggle = extensionNode('button', '', 'extension-toggle');
  toggle.type = 'button';
  toggle.title = t('Version details for {name}', { name: item.name });
  toggle.setAttribute('aria-label', toggle.title);
  function expand(open) {
    toggle.setAttribute('aria-expanded', String(open));
    row.classList.toggle('expanded', open);
    for (const detail of extra) detail.hidden = !open;
  }
  extensionDisclosures.set(toggle, expand);
  expand(false);
  toggle.addEventListener('click', () => {
    expand(extra[0].hidden);
    extensionExpandLabel();
  });
  actions.append(toggle);
}

function extensionExpandLabel() {
  extensionExpandEl.hidden = !extensionDisclosures.size;
  const open = [...extensionDisclosures.keys()].every((toggle) => toggle.getAttribute('aria-expanded') === 'true');
  extensionExpandEl.textContent = open ? t('Close all details') : t('Open all details');
  return open;
}

extensionExpandEl.addEventListener('click', () => {
  const open = !extensionExpandLabel();
  for (const expand of extensionDisclosures.values()) expand(open);
  extensionExpandLabel();
});

function extensionGroups(items) {
  // A broken member must stay visible so its Repair action can be found.
  const groups = new Map(items.filter((item) => !item.pack).map((item) => [item.id, { item, members: [] }]));
  for (const item of items) {
    if (!item.pack) continue;
    const parent = groups.get(item.pack.id);
    if (parent && !item.broken) parent.members.push(item);
    else groups.set(item.id, { item, members: [] });
  }
  return groups;
}

function extensionTableRows(items, target) {
  return [...extensionGroups(items).values()].flatMap(({ item, members }) => extensionRows(item, target, members));
}

// Compare the union of IDs. An extension can be installed on just one target,
// and the same ID can be a pack member on one target but stand alone on the other.
function comparedExtensionRows(local, linux) {
  const sides = [local, linux].map((data) => ({
    target: data.target, groups: extensionGroups(data.rows), byId: new Map(data.rows.map((item) => [item.id, item])),
    label: data === local ? t('Windows') : t('WSL ({target})', { target: data.target }),
  }));
  const ids = new Set(sides.flatMap(({ groups }) => [...groups.keys()]));
  const update = local.update;
  const failed = update?.status === 'failed' ? update.items || [] : [];
  return [...ids].flatMap((id) => {
    const item = sides.map(({ groups }) => groups.get(id)?.item).find(Boolean);
    const row = extensionNode('tr', '', 'extension-comparison');
    const name = extensionNode('td');
    name.append(extensionPageLink(item));
    row.append(name);
    const panels = extensionNode('div', '', 'extension-targets');
    const waiting = sides.map((side) => waitingVersion(side.byId.get(id)));
    const shared = waiting[0] && waiting[0] === waiting[1];
    if (shared) name.append(waitingSummary(waiting[0]));
    for (const [index, side] of sides.entries()) {
      const cell = extensionNode('td');
      cell.dataset.label = side.label;
      const panel = extensionNode('div', '', 'extension-target');
      panel.append(extensionNode('strong', side.label));
      panels.append(panel);
      row.append(cell);
      const record = side.byId.get(id);
      if (!record) {
        cell.append(extensionNode('span', '—', 'extension-muted'));
        panel.append(extensionNode('span', '—', 'extension-muted'));
        continue;
      }
      const failure = failed.find((entry) => entry.target === side.target && entry.id === id && entry.from === record.version);
      appendTargetVersion(record, side.groups.get(id)?.members || [], side.target, cell, panel, failure);
      if (waiting[index]) {
        if (!shared) cell.append(waitingSummary(waiting[index]));
        panel.append(waitingLine(record, side.target));
      }
    }
    const wait = extensionNode('td', '', 'extension-wait');
    if (item.age) {
      wait.dataset.label = t('Wait');
      wait.append(releaseAgeField(item.id, item.age, item.name));
    }
    const actions = extensionNode('td', '', 'extension-row-actions');
    row.append(wait, actions);
    const details = extensionNode('tr', '', 'extension-details');
    const content = extensionNode('td');
    content.colSpan = 5;
    content.append(panels);
    details.append(content);
    extensionDisclosure(item, row, actions, [details]);
    return [row, details];
  });
}

function appendTargetVersion(item, members, target, cell, panel, failure) {
  if (item.version) {
    cell.append(extensionNode('span', item.version));
    if (!item.broken) {
      const source = item.active === 'vscode' ? t('VS Code') : item.active === 'openvsx' ? t('Open VSX')
        : item.active === 'vsix' ? t('VSIX file') : t('Existing install');
      const status = item.prepared ? t('Prepared') : t('In use');
      cell.append(extensionNode('span', t('{status} · {source}', { status, source }), 'extension-muted'));
    }
  } else if (!item.pack) cell.append(...missingLines(item, target));
  appendRepair(item, target, cell);
  if (item.pack) {
    panel.append(extensionNode('span', t('Comes with {name} ({version})', item.pack), 'extension-muted'));
    return;
  }
  const actions = failure ? extensionNode('div', '', 'extension-row-actions') : cell;
  for (const desktop of [true, false]) {
    panel.append(extensionSourceCell(item, target, desktop, actions, true));
  }
  if (failure) {
    if (actions.children.length) panel.append(actions);
    const label = extensionNode('div', '', 'extension-state failed');
    label.append(stateIcon('failed'), extensionNode('span', t('Could not update to {version}', { version: failure.to })));
    cell.append(label);
  }
  if (item.previous) panel.append(restoreButton(item, target));
  if (!item.version && item.missing?.reason === 'held') appendHeldDetails(item, target, panel);
  for (const member of members) panel.append(extensionPageLink(member));
}

function waitingVersion(item) {
  return item?.waiting && !(waitingUntil(item) <= Date.now()) ? item.waiting.version : '';
}

function waitingSummary(version) {
  const state = extensionNode('div', '', 'extension-state held');
  state.append(stateIcon('held'), extensionNode('span', t('{version} is waiting', { version })));
  return state;
}

function renderViews(choices, comparing) {
  document.getElementById('extension-views').hidden = !choices.length;
  extensionArchEl.hidden = choices.length < 2 || extensionView === 'windows';
  extensionViews.get('wsl').textContent = choices.length === 1 ? t('WSL ({target})', { target: choices[0] }) : t('WSL');
  document.getElementById('extension-prepared-hint').hidden = !choices.length || extensionView === 'windows';
  for (const [view, button] of extensionViews) button.setAttribute('aria-pressed', String(view === extensionView));
  document.getElementById('extension-first').textContent = comparing ? t('Windows') : t('VS Code');
  document.getElementById('extension-second').textContent = comparing ? t('WSL ({target})', { target: extensionArchEl.value }) : t('Open VSX');
}

function renderExtensionState(data, other, choices, arch) {
  extensionLocalTarget = data.targets[0];
  extensionArchEl.replaceChildren(...choices.map((target) => {
    const option = extensionNode('option', t('WSL ({target})', { target }));
    option.value = target;
    return option;
  }));
  extensionArchEl.value = arch || '';
  renderViews(choices, Boolean(other));
  extensionTargetEl.replaceChildren(...data.targets.map((target) => {
    const option = extensionNode('option', target === data.targets[0] ? t('This computer ({target})', { target }) : t('WSL ({target})', { target }));
    option.value = target;
    return option;
  }));
  extensionTargetEl.value = data.target;
  document.getElementById('extension-code-server').textContent = `code-server ${data.codeServerVersion}`;
  extensionInstalledEl.dataset.target = data.target;
  extensionInstalledEl.dataset.arch = extensionArchEl.value;
  extensionInstalledEl.dataset.view = extensionView;
  extensionRowButtons = [];
  document.getElementById('extension-code-server-age').replaceChildren(releaseAgeField('code-server', data.releaseAges['code-server'], 'code-server'));
  document.getElementById('extension-default-age').replaceChildren(extensionNode('span', t('Default')), releaseAgeField('default', data.releaseAges.default, t('other extensions')));
  extensionDisclosures.clear();
  const local = data.target === extensionLocalTarget;
  extensionInstalledEl.replaceChildren(...(other ? comparedExtensionRows(local ? data : other, local ? other : data)
    : extensionTableRows(data.rows, data.target)));
  extensionExpandLabel();
  renderImports(data.candidates);
  const errors = new Set([...data.errors, ...(other?.errors || [])]);
  extensionStatusEl.textContent = [...errors].join('\n');
  extensionStatusEl.classList.toggle('error', Boolean(errors.size));
}

async function refreshExtensions(check = false) {
  const read = ++extensionRead;
  const displayed = extensionInstalledEl.dataset;
  const target = extensionTargetEl.value || undefined;
  if (extensionTargetEl.value !== displayed.target || extensionArchEl.value !== displayed.arch || extensionView !== displayed.view) {
    extensionDisclosures.clear();
    extensionExpandLabel();
    extensionRowButtons = [];
    extensionInstalledEl.replaceChildren();
    availableImports = [];
    extensionCandidatesEl.replaceChildren();
    extensionPermissionEl.checked = false;
    extensionControls();
  }
  extensionStatusEl.textContent = t('Checking extensions');
  try {
    const compare = extensionView === 'compare';
    const second = target === extensionLocalTarget ? extensionArchEl.value : extensionLocalTarget;
    const result = check ? await window.host.extensions.check(target, compare ? second || undefined : undefined)
      : await window.host.extensions.list(target);
    if (!extensionVisible || read !== extensionRead) return;
    if (result.error) throw new Error(result.error);
    const [local, ...linux] = result.targets;
    const choices = [...(result.wslTargets || [])];
    const wslImport = linux.includes(result.target) ? result.target : null;
    if (wslImport && !choices.includes(wslImport)) choices.push(wslImport);
    const arch = wslImport || (choices.includes(extensionArchEl.value) ? extensionArchEl.value : choices[0]);
    // One check populates both inventories. Loading the second side is a local read.
    const other = compare && arch
      ? await window.host.extensions.list(result.target === local ? arch : local) : null;
    if (!extensionVisible || read !== extensionRead) return;
    if (other?.error) throw new Error(other.error);
    renderExtensionState(result, other, choices, arch);
    if (check && !result.errors.length && !other?.errors.length && (!result.update || ['none', 'done', 'failed'].includes(result.update.status)) &&
        ![...result.rows, ...(other?.rows || [])].some((item) => item.desktopNewer || item.releaseNewer)) extensionStatusEl.textContent = t('No updates found in the configured sources.');
  } catch (error) {
    if (!extensionVisible || read !== extensionRead) return;
    throw error;
  }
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
  const finished = ['done', 'failed'].includes(status);
  const dismissed = previous === 'failed' && status === 'none';
  if (extensionVisible && previous && previous !== status && (finished || dismissed)) {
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

function selectExtensionView(view, target) {
  return extensionAction(() => {
    extensionView = view;
    extensionTargetEl.value = target;
    return refreshExtensions();
  });
}

for (const [view, button] of extensionViews) {
  button.addEventListener('click', () => {
    if (view === 'windows') return selectExtensionView(view, extensionLocalTarget);
    if (view === 'wsl') return selectExtensionView(view, extensionArchEl.value);
    return selectExtensionView(view, extensionTargetEl.value);
  });
}
extensionArchEl.addEventListener('change', () => {
  const local = extensionTargetEl.value === extensionLocalTarget;
  return selectExtensionView(extensionView, local ? extensionLocalTarget : extensionArchEl.value);
});
extensionTargetEl.addEventListener('change', () => {
  const view = extensionTargetEl.value === extensionLocalTarget ? 'windows' : 'wsl';
  return selectExtensionView(extensionView === 'compare' ? 'compare' : view, extensionTargetEl.value);
});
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
