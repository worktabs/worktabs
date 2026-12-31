// The rules file in the data folder, and the trust check around it (docs/outbound.md#trust-boundary).
// Workloads run as the user and can write the file, so a version Worktabs did not write or the
// user did not confirm is not applied until the user confirms it in a Worktabs dialog. Until then
// the last applied policy stays. The trusted copy is kept beside the file, so the last applied
// policy survives a restart. With no file and nothing trusted, the policy is Monitor (the default).
// Testable without Electron: the dialog is passed in.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { replaceFileSync } = require('../replace-file');
const { t } = require('../i18n');
const { defaultPolicy, loadPolicy, parsePolicy } = require('./policy');

/** @typedef {import('./policy').Policy} Policy */
/** @typedef {{ path: string, message: string }} PolicyError */
/**
 * What the app applies now. `policy` is null when there is no policy it may apply: everything
 * but the tabs' local services is then denied. `text` is the rules file that policy was read from,
 * for the core, which reads it again itself (null with no policy). `pending` is a version of the
 * file waiting for the user (`changed`, including a removed file, or `invalid`).
 * @typedef {{ status: 'default' | 'trusted' | 'changed' | 'invalid', policy: Policy | null, text: string | null,
 *   pending: { status: 'changed' | 'invalid', digest: string | null, errors: PolicyError[] } | null }} RulesState
 */
/**
 * @typedef {(options: { type?: string, message: string, detail?: string, buttons: string[], defaultId?: number, cancelId?: number })
 *   => Promise<{ response: number }>} Ask
 */

const TRUSTED_VERSION = 1;
// The rules of a user who has no rules file, as the core reads them: Monitor.
const DEFAULT_TEXT = '{"version":1}';
const MAX_ERRORS_SHOWN = 5;
const sha256 = (/** @type {string} */ text) => crypto.createHash('sha256').update(text).digest('hex');

/** @param {string} file */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The trusted copy: the digest and the text of the version Worktabs applied last. Anything else
 * there (a damaged or foreign file) counts as nothing trusted.
 * @param {string} file
 * @returns {{ digest: string, text: string } | null | undefined} undefined when it cannot be read
 */
function readTrusted(file) {
  let json;
  try {
    json = readText(file);
  } catch {
    return undefined;
  }
  let value;
  try {
    value = JSON.parse(json || 'null');
  } catch {
    return null;
  }
  if (!value || value.version !== TRUSTED_VERSION || typeof value.text !== 'string' || value.digest !== sha256(value.text)) return null;
  return { digest: value.digest, text: value.text };
}

/**
 * @param {{ file: string, trustedFile: string, ask: Ask, log?: (line: string) => void, changed?: (state: RulesState) => void }} options
 */
function createRulesStore({ file, trustedFile, ask, log = () => {}, changed = () => {} }) {
  /** @type {Policy | null | undefined} undefined until the first load */
  let applied;
  /** @type {string | null} the text `applied` was read from */
  let appliedText = null;
  /** @type {RulesState} */
  let state = { status: 'default', policy: defaultPolicy(), text: DEFAULT_TEXT, pending: null };
  /** @type {string | null} the text of `state.pending`, null for a removed file */
  let pendingText = null;
  /** @type {ReturnType<typeof readTrusted>} the trusted copy as last read or saved */
  let trusted;
  /** The pending version the user was asked about, so a declined one is not asked again. */
  let asked = '';
  let asking = false;

  /**
   * The trusted copy. Another program can hold it for a while, also right after it was saved or
   * removed: then what is known of it stands.
   */
  function trustedCopy() {
    const copy = readTrusted(trustedFile);
    if (copy !== undefined) trusted = copy;
    return trusted;
  }

  /** Reads the file and decides what to apply. */
  function load() {
    let text;
    try {
      text = readText(file);
    } catch (error) {
      // An unreadable file is treated as an invalid one: nothing of it applies.
      log(`outbound rules: ${/** @type {Error} */ (error).message}`);
      text = '\u0000unreadable';
    }
    const copy = trustedCopy();
    // A copy never read yet matches no version. As none, it would let a removed file apply the defaults unasked.
    const result = loadPolicy(text, copy === undefined ? 'unreadable' : copy && copy.digest);
    if (result.status === 'default' || result.status === 'trusted') {
      applied = result.policy;
      appliedText = result.status === 'default' ? DEFAULT_TEXT : text;
      state = { status: result.status, policy: applied, text: appliedText, pending: null };
      // Nothing is pending any more: the same change made again is a new one to ask about.
      asked = '';
    } else {
      // Keep what was applied last; after a restart that is the trusted copy, if there is one.
      if (applied === undefined) {
        applied = copy ? parsePolicy(copy.text).policy : null;
        appliedText = applied ? /** @type {{ text: string }} */ (copy).text : null;
      }
      pendingText = text;
      state = { status: result.status, policy: applied, text: appliedText, pending: { status: result.status, digest: result.digest, errors: result.errors } };
    }
    changed(state);
    return state;
  }

  /** What to apply now. */
  function current() {
    return state;
  }

  /** The pending version as a key: its digest, or `removed`. */
  const pendingKey = () => state.pending ? `${state.pending.status}:${state.pending.digest || 'removed'}` : '';

  /**
   * Saves a version as the trusted copy, and makes it the one applied.
   * @param {string | null} text null for the defaults
   */
  function trust(text) {
    const copy = text === null ? null : { digest: sha256(text), text };
    if (copy) replaceFileSync(trustedFile, `${JSON.stringify({ version: TRUSTED_VERSION, ...copy })}\n`);
    else fs.rmSync(trustedFile, { force: true });
    trusted = copy;
    applied = text === null ? defaultPolicy() : parsePolicy(text).policy;
    appliedText = text ?? DEFAULT_TEXT;
  }

  /**
   * Applies the pending version, if the file still is that version: it may have changed again
   * while the user read the dialog.
   * @param {string} key
   */
  function confirm(key) {
    load();
    if (!state.pending || state.pending.status !== 'changed' || pendingKey() !== key) return false;
    trust(pendingText);
    load();
    return true;
  }

  /** What applies while the pending version does not, for the dialogs. */
  const untilThen = () => state.policy === null
    ? t('Until then, Worktabs blocks connections other than the tabs’ own local services.')
    : t('Until then, Worktabs keeps the outbound rules it applied last.');

  /**
   * Applies the version the user confirmed. A failure to save it is shown with the choice to try
   * again. Not doing so counts as declining the version.
   * @param {string} key
   * @param {boolean} removed
   */
  async function apply(key, removed) {
    for (;;) {
      try {
        if (!confirm(key)) log('outbound rules: the file changed again before it was confirmed');
        return;
      } catch (error) {
        const { message } = /** @type {Error} */ (error);
        log(`outbound rules: ${message}`);
        const { response } = await ask({
          type: 'warning',
          message: removed ? t('The default outbound rules were not applied') : t('The changed outbound rules were not applied'),
          detail: `${removed
            ? t('Worktabs could not remove its copy of the rules applied before, so the defaults do not apply yet.')
            : t('Worktabs could not save its copy of the rules, so the change does not apply yet.')} ${untilThen()}\n\n${message}`,
          buttons: [t('Try again'), t('Not now')],
          defaultId: 0, cancelId: 1,
        });
        if (response !== 0) return;
      }
    }
  }

  /**
   * Asks the user about the pending version once. A declined change is asked about again only
   * when the file changes again.
   */
  async function review() {
    const key = pendingKey();
    if (!key || key === asked || asking) return;
    asked = key;
    asking = true;
    try {
      const pending = /** @type {NonNullable<RulesState['pending']>} */ (state.pending);
      if (pending.status === 'invalid') {
        const problems = pending.errors.slice(0, MAX_ERRORS_SHOWN).map(error => `${error.path}: ${error.message}`);
        if (pending.errors.length > MAX_ERRORS_SHOWN) problems.push(t('And {count} more.', { count: pending.errors.length - MAX_ERRORS_SHOWN }));
        await ask({ type: 'warning', message: t('The outbound rules file has problems'), detail: `${problems.join('\n')}\n\n${t('Worktabs did not apply any of it.')} ${untilThen()}`, buttons: [t('OK')] });
      } else {
        const removed = pending.digest === null;
        const { response } = await ask({
          type: 'question',
          message: removed ? t('Use the default outbound rules?') : t('Apply the changed outbound rules?'),
          detail: `${removed
            ? t('The outbound rules file was removed outside Worktabs. Programs running as you can change it, so Worktabs asks before it returns to the defaults.')
            : t('The outbound rules file changed outside Worktabs. Programs running as you can change it, so Worktabs asks before it applies the change.')} ${untilThen()}`,
          buttons: [removed ? t('Use the defaults') : t('Apply'), t('Not now')],
          defaultId: 1, cancelId: 1,
        });
        if (response === 0) await apply(key, removed);
      }
    } finally {
      asking = false;
    }
    // The file may have changed while the dialog was open, a warning's included.
    if (pendingKey() !== asked) await review();
  }

  let watching = false;
  /**
   * Reloads the file when it changes, and asks about a new pending version. Polls, as file
   * change events are unreliable for a file that is replaced rather than written in place.
   * @param {number} [interval]
   */
  function watch(interval = 2000) {
    if (watching) return;
    watching = true;
    fs.watchFile(file, { interval }, () => {
      load();
      void review();
    });
  }

  function close() {
    if (watching) fs.unwatchFile(file);
    watching = false;
  }

  /**
   * The text of the policy applied now, for a change made from it: null for the defaults. While a
   * version waits for the user, the applied one is the trusted copy, not the file.
   * @returns {string | null}
   */
  function text() {
    return state.status === 'default' ? null : trustedCopy()?.text ?? null;
  }

  /**
   * Saves a version Worktabs made itself, from a choice in its own UI (the Security view's rule
   * dialog): the file and the trusted copy, then applies it. Refused while another version waits
   * for the user, so a change from outside is never trusted along with it.
   * @param {string} next
   * @returns {true | { error: string }}
   */
  function write(next) {
    load();
    if (state.pending) return { error: t('The rules file changed outside Worktabs. Review it before you add a rule.') };
    const { policy, errors } = parsePolicy(next);
    if (!policy) return { error: errors.map(item => `${item.path}: ${item.message}`).join('\n') };
    try {
      // The file first: if the trusted copy then fails, the file waits for the user's review, as
      // a change from outside does, rather than a trusted copy naming a file that never came.
      replaceFileSync(file, next);
      trust(next);
    } catch (error) {
      log(`outbound rules: ${/** @type {Error} */ (error).message}`);
      return { error: t('Could not save the rules file: {message}', { message: /** @type {Error} */ (error).message }) };
    }
    load();
    return true;
  }

  return { load, current, review, confirm: () => confirm(pendingKey()), watch, close, text, write };
}

module.exports = { createRulesStore };
