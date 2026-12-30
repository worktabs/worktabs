// Reads a saved file whole before its store starts from it. A file that another program holds must
// not count as a missing one: the store would start empty, and its next save would replace the
// file (#772). Replacing a file is in replace-file.js.
const fs = require('node:fs');

// How long to wait (ms) before each further try, as replaceFileSync does. This blocks the app.
const READ_WAITS = [1, 2, 4, 8, 16, 32];

/**
 * @param {string} file
 * @param {boolean} [refused] an earlier read was refused. The file may be missing only because it
 *   is being replaced, so it counts as missing once every try finds it so.
 * @returns {string | null} null when there is no file
 * @throws when the file is there and cannot be read
 */
function readSavedSync(file, refused = false) {
  let refusal = null;
  for (const ms of [0, ...READ_WAITS]) {
    if (ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') refusal = error;
      else if (!refused && !refusal) return null;
    }
  }
  if (refusal) throw refusal;
  return null;
}

module.exports = { readSavedSync };
