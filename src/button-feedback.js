// Feedback that Worktabs buttons give the moment they are used, shared by the side bar, the
// dialogs and the title bar. The look is in ui.css. The pages load this as a plain script; the
// tests require it.

// How long a keyboard activation shows the pressed look. Enter gives no :active, unlike a pointer.
const KEY_PRESS_MS = 150;

/** @param {Element | null} button */
function buttonUnavailable(button) {
  return !button || /** @type {HTMLButtonElement} */ (button).disabled || button.getAttribute('aria-disabled') === 'true';
}

// Shows the pressed look briefly when a button under `root` is activated from the keyboard (a
// click with no pointer count). A pointer press already shows it through :active.
/**
 * @param {{ addEventListener: (type: string, listener: (event: any) => void, capture?: boolean) => void }} root
 * @param {{ duration?: number, later?: (fn: () => void, ms: number) => unknown }} [options]
 */
function showKeyPresses(root, { duration = KEY_PRESS_MS, later = (fn, ms) => setTimeout(fn, ms) } = {}) {
  root.addEventListener('click', (event) => {
    if (event.detail !== 0) return;
    const button = event.target?.closest?.('button');
    if (buttonUnavailable(button)) return;
    button.classList.add('key-pressed');
    later(() => button.classList.remove('key-pressed'), duration);
  }, true);
}

// Marks `button` pending until `action` settles, whether it succeeds, fails or is canceled.
// `label` replaces the text and shows a spinning ring for an action that takes a while ("Checking
// tabs…"); without one the button keeps its look pressed. aria-disabled, not disabled, keeps the
// keyboard focus on it. Another activation meanwhile is ignored and resolves undefined.
/**
 * @template T
 * @param {HTMLButtonElement} button
 * @param {string | null} label
 * @param {() => T | Promise<T>} action
 * @returns {Promise<T | undefined>}
 */
async function runPending(button, label, action) {
  if (button.getAttribute('aria-busy') === 'true') return undefined;
  const text = button.textContent;
  button.setAttribute('aria-busy', 'true');
  button.setAttribute('aria-disabled', 'true');
  button.dataset.pending = label ? 'label' : 'press';
  if (label) button.textContent = label;
  try {
    return await action();
  } finally {
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-disabled');
    delete button.dataset.pending;
    if (label) button.textContent = text;
  }
}

if (typeof module === 'object') module.exports = { KEY_PRESS_MS, buttonUnavailable, runPending, showKeyPresses };
