// The settings that Settings edits besides the agents, the editor and the locations (#484):
// Claude Code's initial permission mode, idle suspension and the display language (Save), and
// the update check at start and the extra extensions (Extensions and updates, saved at once).
// What the page sends is checked here, without Electron, so that the tests can load it.
const { LANGUAGES } = require('../i18n');
const { isAgentExtension } = require('../agents/agents');
const { EXTENSION_ID, PROTECTED_IDS } = require('../code-server/extension-inventory');

// The modes Settings offers for claudeCode.initialPermissionMode. The extension takes 'manual'
// as Manual (its 'default'); '' in the file means Manual too (config.js) and is kept while the
// choice is left alone.
const PERMISSION_MODES = ['auto', 'manual', 'acceptEdits', 'plan'];
// Idle suspension: whole minutes, 0 for never, at most a day.
const MAX_IDLE_MINUTES = 1440;

/** @param {unknown} value @returns {string | null} a mode Settings offers, or null */
function checkedPermissionMode(value) {
  return typeof value === 'string' && PERMISSION_MODES.includes(value) ? value : null;
}

/** @param {unknown} value @returns {number | null} whole minutes in range, or null */
function checkedIdleMinutes(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 0 && /** @type {number} */ (value) <= MAX_IDLE_MINUTES
    ? /** @type {number} */ (value) : null;
}

// '' follows the system; otherwise a language the app has. Another language (such as "de", for
// VS Code only) can be written in the file, but Settings does not offer it.
/** @param {unknown} value @returns {string | null} */
function checkedLocale(value) {
  return typeof value === 'string' && (value === '' || LANGUAGES.includes(value)) ? value : null;
}

// The entries of `extensions` that the user added: not the agents' (Worktabs adds them for the
// agents in use). The language pack is not in it either: Worktabs adds it when it resolves the
// list (withLanguagePack).
/** @param {unknown} list @returns {string[]} */
function extraExtensions(list) {
  return Array.isArray(list) ? list.filter((entry) => typeof entry === 'string' && entry && !isAgentExtension(entry)) : [];
}

// The ID part of an entry, lowercase: entries may carry @<version>.
const entryId = (entry) => entry.split('@')[0].trim().toLowerCase();

/**
 * The extra extensions with `text` added: a publisher.name ID, trimmed, not listed yet (in any
 * case), and not one Worktabs manages itself. Throws with the reason otherwise.
 * @param {string[]} extras
 * @param {unknown} text
 * @param {{ invalid: (text: string) => Error, duplicate: (id: string) => Error, managed: (id: string) => Error }} errors
 * @returns {string[]}
 */
function addedExtension(extras, text, errors) {
  const id = typeof text === 'string' ? text.trim() : '';
  if (id.length > 256 || !EXTENSION_ID.test(id)) throw errors.invalid(id.slice(0, 256));
  const key = id.toLowerCase();
  if (isAgentExtension(id) || PROTECTED_IDS.includes(key)) throw errors.managed(id);
  if (extras.some((entry) => entryId(entry) === key)) throw errors.duplicate(id);
  return [...extras, id];
}

module.exports = {
  MAX_IDLE_MINUTES, PERMISSION_MODES, addedExtension, checkedIdleMinutes, checkedLocale, checkedPermissionMode, extraExtensions,
};
