// A saved file that another program holds must not count as missing: its store would start empty,
// and the next save would replace the file (#772).
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

// Waits (ms) before each further try. Short, because readSavedSync blocks the app.
const READ_WAITS = [1, 2, 4, 8, 16, 32];

/**
 * @param {string} file
 * @param {boolean} [refusedBefore] an earlier read was refused, and the caller tries again later: a
 *   refusal is not waited for. The file may be missing only because it is being replaced, so it
 *   counts as missing once every try finds it so.
 * @returns {string | null} null when there is no file
 * @throws the refusal, when a try was refused and none succeeded
 */
function readSavedSync(file, refusedBefore = false) {
  let refusal = null;
  for (const ms of [0, ...READ_WAITS]) {
    if (ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        refusal = error;
        if (refusedBefore) break;
      } else if (!refusedBefore && !refusal) return null;
    }
  }
  if (refusal) throw refusal;
  return null;
}

/**
 * Runs a read, and again for a moment while it is refused.
 * @template T
 * @param {() => Promise<T>} read
 * @param {T} missing what a file or folder that does not exist reads as
 * @returns {Promise<T>}
 * @throws the refusal, when a try was refused and none succeeded
 */
async function readSaved(read, missing) {
  let refusal;
  for (const ms of [0, ...READ_WAITS]) {
    if (ms) await delay(ms);
    try {
      return await read();
    } catch (error) {
      // After a refusal, it may be missing only because it is being replaced.
      if (error.code === 'ENOENT' && !refusal) return missing;
      refusal ??= error;
    }
  }
  throw refusal;
}

module.exports = { readSaved, readSavedSync };
