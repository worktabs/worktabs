// @ts-check
'use strict';

// Checks of the fields that history.js and direct.js keep. Each gives the value, or null when it
// does not have the form.
// Testable without Electron.

/** A name the user chose (a rule id), a folder or a repository: no control characters. */
const text = (/** @type {unknown} */ value, max = 4096) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;

/**
 * A host as the rules spell it (destinations.js): a name, an IPv4 address or an IPv6 address
 * without brackets. Anything else, such as `user:secret@host` or a path, is refused whole.
 * @param {unknown} value
 */
const hostName = (value) => typeof value === 'string' && value.length <= 253
  && (/^(?:[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?\.?$/i.test(value) || /^[0-9a-f:.]+$/i.test(value))
  ? value.toLowerCase() : null;

/** A process name only (node.exe), never a path or its arguments. */
const processName = (/** @type {unknown} */ value) => typeof value === 'string' && !/[\\/]/.test(value) ? text(value, 100) : null;

module.exports = { text, hostName, processName };
