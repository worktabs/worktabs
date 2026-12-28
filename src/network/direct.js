// @ts-check
'use strict';

// What is known of a program that connected around the core, beyond its name
// (docs/outbound.md#connections-around-the-core). The core masks the command line before it
// sends it (native/core/src/bypass/command.rs). Here only the form is checked, for an event of
// the core as well as for a line read back from the history.
// Testable without Electron.

const { hostName, processName, text } = require('./fields');

/**
 * `parents`: the programs that started it, the outermost first, without the tab's code-server.
 * `command`: its command line, masked and cut short. `sameAs`: a name the core itself resolved to
 * the same address, which other sites can share.
 * @typedef {{ parents: string[], command: string | null, sameAs: string | null }} Direct
 */

const PARENTS = 3;
// The core keeps 400 characters, of which each can take two units here.
const COMMAND = 1000;

/**
 * @param {any} value
 * @returns {Direct | null} null when nothing is known
 */
function directOf(value) {
  if (!value || typeof value !== 'object') return null;
  const parents = (Array.isArray(value.parents) ? value.parents : []).slice(0, PARENTS)
    .map(processName).filter((/** @type {string | null} */ name) => name !== null);
  const command = text(value.command, COMMAND);
  const sameAs = hostName(value.sameAs);
  return parents.length || command || sameAs ? { parents, command, sameAs } : null;
}

module.exports = { directOf };
