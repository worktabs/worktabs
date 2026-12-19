// The form of the dialog that asks, where there is no ghq, for the root to clone a repository of
// the account under in ghq's layout, the first time at a place (see cloneDialog in
// message-box.js): the root, which starts as the main process suggests, or is one of the roots
// the listed repositories are in (the choices under it), or is picked with "Browse…". The main
// process says where the repository goes under it (checkCloneRoot in clone-coordinator.js),
// saves it as ghq.root and starts the clone, after which the dialog closes and its row in the
// side bar says it is being cloned. formKey comes from keys.js, answer from dialog.js.

const cloneEl = document.getElementById('clone');
const cloneRepoEl = document.getElementById('clone-repo');
const cloneNoteEl = document.getElementById('clone-note');
const cloneRootEl = /** @type {HTMLInputElement} */ (document.getElementById('clone-root'));
const cloneBrowseEl = /** @type {HTMLButtonElement} */ (document.getElementById('clone-browse'));
const cloneHintEl = document.getElementById('clone-hint');
const cloneCommandEl = document.getElementById('clone-command');
const cloneChoicesLabelEl = document.getElementById('clone-choices-label');
const cloneChoicesEl = document.getElementById('clone-choices');
const cloneStartEl = /** @type {HTMLButtonElement} */ (document.getElementById('clone-start'));
const cloneCancelEl = /** @type {HTMLButtonElement} */ (document.getElementById('clone-cancel'));

// The form of the dialog on the page, null while none is:
//   dialog: the dialog ({ id, url, slug, place, root, choices })
//   checked: what the main process said of the folder in the field, { text, result } (result
//     undefined until it has)
//   busy: while the clone is being started (or a folder picked)
//   error: what went wrong starting it, shown under the field
let cloneForm = null;

function showCloneForm(dialog) {
  if (cloneForm) clearTimeout(cloneForm.timer);
  cloneForm = { dialog, checked: null, timer: null, busy: false, error: null };
  cloneRepoEl.textContent = dialog.slug;
  cloneRepoEl.title = dialog.url;
  cloneNoteEl.textContent = dialog.place
    ? t("ghq is not found, so git clones it in ghq's layout, <root>/<host>/<owner>/<name> ({place}). The root is asked only once and saved as ghq.root in git's settings.", { place: dialog.place })
    : t("ghq is not found, so git clones it in ghq's layout, <root>/<host>/<owner>/<name>. The root is asked only once and saved as ghq.root in git's settings.");
  cloneRootEl.value = dialog.root;
  cloneChoicesEl.replaceChildren(...dialog.choices.map(choiceButton));
  cloneChoicesEl.hidden = !dialog.choices.length;
  cloneChoicesLabelEl.hidden = !dialog.choices.length;
  cloneEl.hidden = false;
  checkClone(cloneForm);
  cloneRootEl.focus();
  // The end of the path shows.
  cloneRootEl.setSelectionRange(cloneRootEl.value.length, cloneRootEl.value.length);
}

function hideCloneForm() {
  if (cloneForm) clearTimeout(cloneForm.timer);
  cloneForm = null;
  cloneEl.hidden = true;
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

// Asks the main process where the repository goes under the root in the field.
async function checkClone(current) {
  const text = cloneRootEl.value;
  current.checked = { text, result: undefined };
  updateClone();
  const result = await window.host.clone.check(text).catch((error) => ({ error: String(error.message || error) }));
  if (cloneForm !== current || cloneRootEl.value !== text) return;
  current.checked = { text, result };
  updateClone();
}

cloneRootEl.addEventListener('input', () => {
  const current = cloneForm;
  if (!current) return;
  current.error = null;
  clearTimeout(current.timer);
  current.timer = setTimeout(() => checkClone(current), 150);
  updateClone();
});

// "Browse…": a folder picked becomes the root.
cloneBrowseEl.addEventListener('click', async () => {
  const current = cloneForm;
  if (!current || current.busy) return;
  current.busy = true;
  updateClone();
  const result = await window.host.clone.browse(cloneRootEl.value).catch(() => null);
  if (cloneForm !== current) return;
  current.busy = false;
  if (result && result.root) setCloneRoot(result.root);
  else updateClone();
  cloneRootEl.focus();
});

// Saves the root and starts the clone; the dialog closes once it has started.
async function submitClone() {
  const current = cloneForm;
  if (!current || current.busy) return;
  current.busy = true;
  current.error = null;
  updateClone();
  const result = await window.host.clone.start(cloneRootEl.value).catch((error) => ({ error: String(error.message || error) }));
  if (cloneForm !== current) return;
  if (!result.error) {
    answer(0);
    return;
  }
  current.busy = false;
  current.error = result.error;
  updateClone();
  cloneRootEl.focus();
}

cloneStartEl.addEventListener('click', () => submitClone());

function cancelClone() {
  if (cloneForm && !cloneForm.busy) answer(1);
}

cloneCancelEl.addEventListener('click', () => cancelClone());

// What the root in the field comes to, under it: [where the repository goes or what is wrong,
// whether it is wrong, the command that saves the root ('' until it is known)].
function cloneHint() {
  if (cloneForm.error) return [cloneForm.error, true, ''];
  const { checked } = cloneForm;
  if (!cloneRootEl.value.trim()) {
    return [
      cloneForm.dialog.choices.length
        ? t('Enter the root folder, or pick one with "Browse…" or from the roots below.')
        : t('Enter the root folder, or pick one with "Browse…".'),
      false,
      '',
    ];
  }
  if (!checked || checked.text !== cloneRootEl.value || checked.result === undefined) return [t('Checking…'), false, ''];
  const { result } = checked;
  if (result.error) return [result.error, true, ''];
  const where = result.linux ? t('Clones into {path} in WSL ({distro}).', { path: result.linux, distro: result.distro }) : t('Clones into {path}.', { path: result.dest });
  return [where, false, t('Runs: {command}', { command: `git config --global --add ghq.root ${result.rootLinux || result.root}` })];
}

// ---- Keys and state -----------------------------------------------------------------------

// The destination buttons (see choiceButton).
function cloneChoices() {
  return /** @type {HTMLCollectionOf<HTMLButtonElement>} */ (cloneChoicesEl.children);
}

/** @returns {HTMLElement[]} */
function cloneControls() {
  return [cloneRootEl, cloneBrowseEl, ...cloneChoices(), cloneStartEl, cloneCancelEl].filter((control) => !control.disabled);
}

// Keys in the form (see formKey), from dialog.js: Enter in the field clones, on a button presses
// it.
function cloneFormKey(event) {
  if (!cloneForm) return;
  const list = cloneControls();
  const focused = list.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const action = formKey(event, { count: list.length, focused, field: document.activeElement === cloneRootEl });
  if (!action) return;
  event.preventDefault();
  if (action.submit) submitClone();
  else if ('press' in action) list[action.press].click();
  else if (action.cancel) cancelClone();
  else if ('focus' in action) list[action.focus].focus();
}

function updateClone() {
  if (!cloneForm) return;
  const [text, error, command] = cloneHint();
  cloneHintEl.textContent = text;
  cloneHintEl.classList.toggle('error', error);
  cloneCommandEl.textContent = command;
  const root = cloneRootEl.value.trim().toLowerCase().replace(/[\\/]+$/, '');
  for (const button of cloneChoices()) {
    button.setAttribute('aria-pressed', String(button.querySelector('.choice-path').textContent.toLowerCase().replace(/[\\/]+$/, '') === root));
    button.disabled = cloneForm.busy;
  }
  cloneRootEl.disabled = cloneForm.busy;
  cloneBrowseEl.disabled = cloneForm.busy;
  cloneStartEl.disabled = cloneForm.busy;
  cloneCancelEl.disabled = cloneForm.busy;
}
