// Agent selection in the settings form, and the choices of the general settings (#484), separate
// from the page so that they can be tested. The page loads this as a plain script; the tests
// require it.
/**
 * @typedef {{ checked: boolean, value: string }} AgentInput
 */
/**
 * @param {ArrayLike<AgentInput>} inputs
 * @param {AgentInput} [required]
 * @returns {string[]}
 */
function readAgentChoices(inputs, required) {
  const agents = Array.from(inputs).filter((input) => input.checked).map((input) => input.value);
  if (agents.length || !required) return agents;
  required.checked = true;
  return [required.value];
}

/**
 * What a select shows for a setting: the value, or what it stands for (`aliases`, such as an
 * empty permission mode for Manual). A value the select does not offer is shown as itself, as an
 * extra choice (`extra`), so that Save leaves it as it is.
 * @param {string} value
 * @param {string[]} offered
 * @param {Record<string, string>} [aliases]
 * @returns {{ value: string, extra: boolean }}
 */
function shownChoice(value, offered, aliases = {}) {
  const shown = Object.hasOwn(aliases, value) ? aliases[value] : value;
  return { value: shown, extra: !offered.includes(shown) };
}

// An Open VSX extension ID: publisher.name. The main process checks the same (EXTENSION_ID in
// src/code-server/extension-inventory.js).
const EXTENSION_ID_TEXT = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;

/**
 * An ID typed under "Extra extensions to install", checked against the list: { id } trimmed, or
 * { error } ('empty', 'invalid', or 'duplicate' when the list has it in any case, also with a
 * version).
 * @param {string} text
 * @param {string[]} list
 * @returns {{ id: string } | { error: 'empty' | 'invalid' | 'duplicate' }}
 */
function extensionIdEntry(text, list) {
  const id = text.trim();
  if (!id) return { error: 'empty' };
  if (id.length > 256 || !EXTENSION_ID_TEXT.test(id)) return { error: 'invalid' };
  if (list.some((entry) => entry.split('@')[0].trim().toLowerCase() === id.toLowerCase())) return { error: 'duplicate' };
  return { id };
}

if (typeof module === 'object') module.exports = { extensionIdEntry, readAgentChoices, shownChoice };
