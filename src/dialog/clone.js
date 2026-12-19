// The form of the clone dialog (see cloneDialog in message-box.js), of two modes:
// - 'root': where there is no ghq, it asks for the root to clone a repository of the account
//   under in ghq's layout, the first time at a place. The root starts as the main process
//   suggests, or is one of the roots the listed repositories are in (the choices under it), or is
//   picked with "Browse…". The main process says where the repository goes under it
//   (checkCloneRoot in clone-coordinator.js), saves it as ghq.root and starts the clone, after
//   which the dialog closes and its row in the side bar says it is being cloned.
// - 'url' ("Clone repository…"): it asks for a repository's URL and the place to clone it at, and
//   says where it goes (urlForm in clone-coordinator.js). Where that place has no ghq and no root,
//   the root part above comes up under it. A repository already listed is shown in the list
//   instead. The dialog stays up while the repository is cloned; "Close" leaves the clone going.
// formKey comes from keys.js, answer from dialog.js.

const cloneEl = document.getElementById('clone');
const cloneTitleEl = document.getElementById('clone-title');
const cloneRepoEl = document.getElementById('clone-repo');
const cloneUrlPartEl = document.getElementById('clone-url-part');
const cloneUrlEl = /** @type {HTMLInputElement} */ (document.getElementById('clone-url'));
const cloneUrlHintEl = document.getElementById('clone-url-hint');
const clonePlaceLabelEl = document.getElementById('clone-place-label');
const clonePlaceEl = /** @type {HTMLSelectElement} */ (document.getElementById('clone-place'));
const clonePlaceHintEl = document.getElementById('clone-place-hint');
const cloneRootPartEl = document.getElementById('clone-root-part');
const cloneNoteEl = document.getElementById('clone-note');
const cloneRootEl = /** @type {HTMLInputElement} */ (document.getElementById('clone-root'));
const cloneBrowseEl = /** @type {HTMLButtonElement} */ (document.getElementById('clone-browse'));
const cloneHintEl = document.getElementById('clone-hint');
const cloneCommandEl = document.getElementById('clone-command');
const cloneChoicesLabelEl = document.getElementById('clone-choices-label');
const cloneChoicesEl = document.getElementById('clone-choices');
const cloneProgressEl = document.getElementById('clone-progress');
const cloneStartEl = /** @type {HTMLButtonElement} */ (document.getElementById('clone-start'));
const cloneCancelEl = /** @type {HTMLButtonElement} */ (document.getElementById('clone-cancel'));

// The form of the dialog on the page, null while none is:
//   dialog: the dialog ({ id, url, slug, place, root, choices }, or { id, mode: 'url', places })
//   byUrl: whether it is the URL dialog
//   checked: what the main process said of the form, { sent, result } (result undefined until it
//     has); `sent` is what cloneRequest sent
//   rootFor: the URL dialog's place that the root field is for (null before its root part came up)
//   choices: the roots offered under the root field
//   timer: the check waiting for typing to stop
//   busy: while the clone is being started (or a folder picked)
//   cloning: while the URL dialog's repository is being cloned
//   error: what went wrong starting it, shown under the form
let cloneForm = null;

function showCloneForm(dialog) {
  if (cloneForm) clearTimeout(cloneForm.timer);
  const byUrl = dialog.mode === 'url';
  cloneForm = { dialog, byUrl, checked: null, rootFor: null, choices: byUrl ? [] : dialog.choices, timer: null, busy: false, cloning: false, error: null };
  cloneEl.classList.toggle('by-url', byUrl);
  cloneTitleEl.textContent = byUrl ? t('Clone repository') : t('Clone');
  cloneRepoEl.textContent = byUrl ? '' : dialog.slug;
  cloneRepoEl.title = byUrl ? '' : dialog.url;
  cloneUrlPartEl.hidden = !byUrl;
  cloneRootPartEl.hidden = byUrl;
  cloneRootEl.value = byUrl ? '' : dialog.root;
  if (byUrl) {
    cloneUrlEl.value = '';
    clonePlaceEl.replaceChildren(...dialog.places.map((label) => Object.assign(document.createElement('option'), { textContent: label })));
    clonePlaceEl.selectedIndex = 0;
    // On macOS, and on Windows without WSL, there is nowhere else to clone to.
    const one = dialog.places.length < 2;
    clonePlaceEl.hidden = one;
    clonePlaceLabelEl.hidden = one;
  } else {
    cloneNoteEl.textContent = rootNote(dialog.place);
  }
  showChoices();
  cloneEl.hidden = false;
  checkClone(cloneForm);
  const field = byUrl ? cloneUrlEl : cloneRootEl;
  field.focus();
  // The end of the path shows.
  field.setSelectionRange(field.value.length, field.value.length);
}

function hideCloneForm() {
  if (cloneForm) clearTimeout(cloneForm.timer);
  cloneForm = null;
  cloneEl.hidden = true;
}

function rootNote(place) {
  return place
    ? t("ghq is not found, so git clones it in ghq's layout, <root>/<host>/<owner>/<name> ({place}). The root is asked only once and saved as ghq.root in git's settings.", { place })
    : t("ghq is not found, so git clones it in ghq's layout, <root>/<host>/<owner>/<name>. The root is asked only once and saved as ghq.root in git's settings.");
}

function showChoices() {
  const { choices } = cloneForm;
  cloneChoicesEl.replaceChildren(...choices.map(choiceButton));
  cloneChoicesEl.hidden = !choices.length;
  cloneChoicesLabelEl.hidden = !choices.length;
}

// A root the listed repositories are in, and how many are there; ~/ghq without any is "New".
function choiceButton({ root, count }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'choice';
  const where = document.createElement('span');
  where.className = 'choice-path';
  where.textContent = root;
  const many = document.createElement('span');
  many.className = 'choice-count';
  many.textContent = count === 0 ? t('New') : count === 1 ? t('1 repo') : t('{count} repos', { count });
  button.title = `${root}\n${t('Repositories here: {count}', { count })}`;
  button.append(where, many);
  button.addEventListener('click', () => {
    if (!cloneForm || cloneForm.busy) return;
    setCloneRoot(button.querySelector('.choice-path').textContent);
    cloneRootEl.focus();
  });
  return button;
}

function setCloneRoot(root) {
  cloneRootEl.value = root;
  cloneForm.error = null;
  checkClone(cloneForm);
}

// What the page sends the main process: the root written (root dialog), or the URL dialog's form
// ({ url, place, root: null until the root part is up for that place }).
/** @returns {CloneSent} */
function cloneRequest(current) {
  if (!current.byUrl) return cloneRootEl.value;
  const place = clonePlaceEl.selectedIndex;
  return { url: cloneUrlEl.value, place, root: current.rootFor === place ? cloneRootEl.value : null };
}

const sentKey = (sent) => JSON.stringify(sent);

// Asks the main process what the form comes to.
async function checkClone(current) {
  const sent = cloneRequest(current);
  current.checked = { sent, result: undefined };
  updateClone();
  const result = await window.host.clone.check(sent).catch((error) => ({ error: String(error.message || error) }));
  if (cloneForm !== current || sentKey(cloneRequest(current)) !== sentKey(sent)) return;
  current.checked = { sent, result };
  // The root part comes up for this place: it starts from the root the main process suggests.
  const place = typeof sent === 'string' ? null : sent.place;
  if (current.byUrl && result.needsRoot && current.rootFor !== place) {
    current.rootFor = place;
    cloneRootEl.value = result.root;
    current.choices = result.choices || [];
    showChoices();
    current.checked = { sent: cloneRequest(current), result };
  }
  updateClone();
}

// The check once typing stops.
function checkSoon() {
  const current = cloneForm;
  if (!current || current.busy) return;
  current.error = null;
  clearTimeout(current.timer);
  current.timer = setTimeout(() => checkClone(current), 150);
  updateClone();
}

cloneRootEl.addEventListener('input', checkSoon);
cloneUrlEl.addEventListener('input', checkSoon);
clonePlaceEl.addEventListener('change', () => {
  if (!cloneForm || cloneForm.busy) return;
  cloneForm.error = null;
  checkClone(cloneForm);
});

// "Browse…": a folder picked becomes the root.
cloneBrowseEl.addEventListener('click', async () => {
  const current = cloneForm;
  if (!current || current.busy) return;
  current.busy = true;
  updateClone();
  const result = await window.host.clone.browse(cloneRequest(current)).catch(() => null);
  if (cloneForm !== current) return;
  current.busy = false;
  if (result && result.root) setCloneRoot(result.root);
  else updateClone();
  cloneRootEl.focus();
});

// Starts the clone: the root dialog closes once it has started, the URL dialog once it has ended
// (or the repository is shown in the list); a clone that failed says why behind the dialog.
async function submitClone() {
  const current = cloneForm;
  if (!current || current.busy || cloneStartEl.disabled) return;
  const result = current.checked && current.checked.result;
  current.busy = true;
  current.cloning = current.byUrl && !(result && result.listed);
  current.error = null;
  updateClone();
  const answered = await window.host.clone.start(cloneRequest(current)).catch((error) => ({ error: String(error.message || error) }));
  if (cloneForm !== current) return;
  if (!answered.error) {
    answer(answered.failed ? 1 : 0);
    return;
  }
  current.busy = false;
  current.cloning = false;
  current.error = answered.error;
  updateClone();
  (current.byUrl && !(result && result.needsRoot) ? cloneUrlEl : cloneRootEl).focus();
}

cloneStartEl.addEventListener('click', () => submitClone());

// "Cancel", or "Close" while the URL dialog's repository is being cloned: the clone goes on.
function cancelClone() {
  if (cloneForm && (!cloneForm.busy || cloneForm.cloning)) answer(1);
}

cloneCancelEl.addEventListener('click', () => cancelClone());

// What the root in the field comes to, under it: [where the repository goes or what is wrong,
// whether it is wrong, the command that saves the root ('' until it is known)]. `result`: the
// main process's check of the root (checkRootFor), undefined while it is not known.
function rootHint(result) {
  if (cloneForm.error) return [cloneForm.error, true, ''];
  if (!cloneRootEl.value.trim()) {
    return [
      cloneForm.choices.length
        ? t('Enter the root folder, or pick one with "Browse…" or from the roots below.')
        : t('Enter the root folder, or pick one with "Browse…".'),
      false,
      '',
    ];
  }
  if (!result) return [t('Checking…'), false, ''];
  if (result.error) return [result.error, true, ''];
  return [whereTo(result), false, t('Runs: {command}', { command: `git config --global --add ghq.root ${result.rootLinux || result.root}` })];
}

// "Clones into …" for a destination the main process told (dest; linux and distro in WSL).
function whereTo(result) {
  return result.linux ? t('Clones into {path} in WSL ({distro}).', { path: result.linux, distro: result.distro }) : t('Clones into {path}.', { path: result.dest });
}

function setHint(element, text, kind = '') {
  element.textContent = text;
  element.hidden = !text;
  element.classList.toggle('error', kind === 'error');
  element.classList.toggle('notice', kind === 'notice');
}

// Draws the URL dialog as the form and the main process's last check of it say. Returns whether
// its main button can be pressed.
function updateUrlForm() {
  const { checked } = cloneForm;
  const result = checked && sentKey(checked.sent) === sentKey(cloneRequest(cloneForm)) ? checked.result : undefined;
  const known = result !== undefined;
  let urlHint = ['', ''];
  let placeHint = ['', ''];
  let rootPart = false;
  let start = t('Clone');
  let ready = false;
  if (cloneForm.cloning) {
    placeHint = [t('Cloning {repo}…', { repo: (result && result.slug) || cloneUrlEl.value.trim() }), ''];
    rootPart = Boolean(result && result.needsRoot);
  } else if (!known) {
    placeHint = [t('Checking…'), ''];
    rootPart = cloneForm.rootFor === clonePlaceEl.selectedIndex && !cloneRootPartEl.hidden;
  } else if (result.empty) {
    urlHint = [t('Enter https://…, ssh://… or git@host:owner/repo.'), ''];
    if (result.pattern) placeHint = [whereTo(result.distro ? { linux: result.pattern, distro: result.distro } : { dest: result.pattern }), ''];
  } else if (result.urlError) {
    urlHint = [result.urlError, 'error'];
  } else if (result.listed) {
    urlHint = [t('{repo} is already cloned: {path}', { repo: result.slug, path: result.listed }), 'notice'];
    start = t('Show in list');
    ready = true;
  } else if (result.error) {
    placeHint = [result.error, 'error'];
  } else if (result.needsRoot) {
    rootPart = true;
    start = t('Save and clone');
    ready = !result.check.error;
  } else {
    let at = whereTo(result);
    if (result.ghq) {
      at = result.linux
        ? t('ghq get clones it into {path} in WSL ({distro}).', { path: result.linux, distro: result.distro })
        : t('ghq get clones it into {path}.', { path: result.dest });
    }
    placeHint = [at, ''];
    ready = true;
  }
  // What went wrong starting it shows under the part it is about.
  if (cloneForm.error && !rootPart) placeHint = [cloneForm.error, 'error'];
  setHint(cloneUrlHintEl, ...urlHint);
  setHint(clonePlaceHintEl, ...placeHint);
  cloneRootPartEl.hidden = !rootPart;
  if (rootPart) {
    cloneNoteEl.textContent = rootNote(cloneForm.dialog.places[clonePlaceEl.selectedIndex] || '');
    const [text, error, command] = rootHint(known && result.needsRoot ? result.check : undefined);
    setHint(cloneHintEl, text, error ? 'error' : '');
    cloneCommandEl.textContent = command;
  }
  cloneStartEl.textContent = start;
  return ready;
}

// ---- Keys and state -----------------------------------------------------------------------

// The destination buttons (see choiceButton).
function cloneChoices() {
  return /** @type {HTMLCollectionOf<HTMLButtonElement>} */ (cloneChoicesEl.children);
}

/** @returns {HTMLElement[]} */
function cloneControls() {
  /** @type {(HTMLInputElement | HTMLSelectElement | HTMLButtonElement)[]} */
  const all = [cloneUrlEl, clonePlaceEl, cloneRootEl, cloneBrowseEl, ...cloneChoices(), cloneStartEl, cloneCancelEl];
  return all.filter((control) => !control.disabled && !control.closest('[hidden]'));
}

// Keys in the form (see formKey), from dialog.js: Enter in a field clones, on a button presses
// it.
function cloneFormKey(event) {
  if (!cloneForm) return;
  const list = cloneControls();
  const active = /** @type {HTMLElement} */ (document.activeElement);
  const focused = list.indexOf(active);
  const field = active === cloneUrlEl || active === clonePlaceEl || active === cloneRootEl;
  const action = formKey(event, { count: list.length, focused, field });
  if (!action) return;
  event.preventDefault();
  if (action.submit) submitClone();
  else if ('press' in action) list[action.press].click();
  else if (action.cancel) cancelClone();
  else if ('focus' in action) list[action.focus].focus();
}

function updateClone() {
  if (!cloneForm) return;
  const { busy } = cloneForm;
  let ready = true;
  if (cloneForm.byUrl) {
    ready = updateUrlForm();
  } else {
    const { checked } = cloneForm;
    const result = checked && checked.sent === cloneRootEl.value ? checked.result : undefined;
    const [text, error, command] = rootHint(result);
    setHint(cloneHintEl, text, error ? 'error' : '');
    cloneCommandEl.textContent = command;
  }
  const root = cloneRootEl.value.trim().toLowerCase().replace(/[\\/]+$/, '');
  for (const button of cloneChoices()) {
    button.setAttribute('aria-pressed', String(button.querySelector('.choice-path').textContent.toLowerCase().replace(/[\\/]+$/, '') === root));
    button.disabled = busy;
  }
  cloneProgressEl.hidden = !cloneForm.cloning;
  cloneProgressEl.classList.toggle('busy', cloneForm.cloning);
  cloneUrlEl.disabled = busy;
  clonePlaceEl.disabled = busy;
  cloneRootEl.disabled = busy;
  cloneBrowseEl.disabled = busy;
  cloneStartEl.disabled = busy || !ready;
  cloneCancelEl.textContent = cloneForm.cloning ? t('Close') : t('Cancel');
  cloneCancelEl.disabled = busy && !cloneForm.cloning;
}
