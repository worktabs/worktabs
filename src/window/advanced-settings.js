// The settings on the Advanced page of Settings (#484): the Harness record and its viewer, the
// paste workaround, the pinned gallery, and the folders of code-server and the extensions. What
// the page sends is checked here, without Electron, so that the tests can load it.
const fs = require('fs');
const path = require('path');
const { t } = require('../i18n');

const ADVANCED_SWITCHES = ['harnessRecord', 'visualizer', 'pasteFallback', 'restrictExtensionGallery'];
const ADVANCED_FOLDERS = ['codeServerDir', 'wslCodeServerDir', 'extensionsDir'];
// What the running app reads again after Save: pasteFallback at each key press (host-keys.js).
// The others are read once at start (main.js), so a saved change waits for a restart.
const LIVE_ADVANCED = ['pasteFallback'];

/**
 * What the page shows for each setting: the switches as the app reads them (visualizer only when
 * it is true, the others when they are truthy), and the folders as written.
 * @param {Record<string, unknown>} settings
 */
function advancedShown(settings) {
  const text = (value) => typeof value === 'string' ? value : '';
  return {
    harnessRecord: Boolean(settings.harnessRecord),
    visualizer: settings.visualizer === true,
    pasteFallback: Boolean(settings.pasteFallback),
    restrictExtensionGallery: Boolean(settings.restrictExtensionGallery),
    codeServerDir: text(settings.codeServerDir),
    wslCodeServerDir: text(settings.wslCodeServerDir),
    extensionsDir: text(settings.extensionsDir),
  };
}

/** @param {string} file */
function isFolder(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() === true;
}

// A full local path: a drive or a UNC share on Windows (not "\folder" on the current drive), and
// one from the root elsewhere. Control characters are never part of a folder typed or picked.
/** @param {string} value @param {string} platform */
function fullLocalPath(value, platform) {
  if (/[\u0000-\u001f]/.test(value)) return false;
  return platform === 'win32' ? /^([a-z]:[\\/]|\\\\[^\\/])/i.test(value) : path.posix.isAbsolute(value);
}

/**
 * The folders and switches the page sent (only those it changed), checked: switches that are not
 * true or false are left out; folders are trimmed, and empty means the default. A local folder
 * must exist, and code-server's must hold its node (lib/node.exe on Windows, lib/node
 * elsewhere); the WSL one must be a Linux path. Throws with the reason for a folder that is not.
 * @param {unknown} input
 * @param {{ platform?: string, folder?: (file: string) => boolean, exists?: (file: string) => boolean }} [options]
 * @returns {Record<string, boolean | string>}
 */
function checkedAdvancedSettings(input, { platform = process.platform, folder = isFolder, exists = fs.existsSync } = {}) {
  /** @type {Record<string, boolean | string>} */
  const changes = {};
  if (!input || typeof input !== 'object') return changes;
  const sent = /** @type {Record<string, unknown>} */ (input);
  for (const key of ADVANCED_SWITCHES) if (typeof sent[key] === 'boolean') changes[key] = sent[key];
  for (const key of ADVANCED_FOLDERS) {
    if (typeof sent[key] !== 'string') continue;
    const value = sent[key].trim();
    if (value) checkFolder(key, value, { platform, folder, exists });
    changes[key] = value;
  }
  return changes;
}

/** @param {string} key @param {string} value @param {{ platform: string, folder: (file: string) => boolean, exists: (file: string) => boolean }} options */
function checkFolder(key, value, { platform, folder, exists }) {
  if (key === 'wslCodeServerDir') {
    if (/[\u0000-\u001f]/.test(value) || !value.startsWith('/')) throw new Error(t('The WSL code-server folder must be a Linux path that starts with /.'));
    return;
  }
  const local = fullLocalPath(value, platform) && folder(value);
  if (key === 'extensionsDir') {
    if (!local) throw new Error(t('The extensions folder must be the full path of a folder that exists.'));
    return;
  }
  if (!local) throw new Error(t('The code-server folder must be the full path of a folder that exists.'));
  const node = platform === 'win32' ? 'node.exe' : 'node';
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  if (!exists(join(value, 'lib', node))) {
    throw new Error(t('The code-server folder has no {file}. Choose the folder of an extracted code-server release.', { file: `lib/${node}` }));
  }
}

module.exports = { ADVANCED_FOLDERS, ADVANCED_SWITCHES, LIVE_ADVANCED, advancedShown, checkedAdvancedSettings };
