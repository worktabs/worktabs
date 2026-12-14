// The active index is authoritative; old extension folders may remain after update/restore.
// Parsing is shared, while each caller chooses whether a failed read is fatal or unavailable.
const fs = require('fs');
const path = require('path');

/** @typedef {string | { id: string, version: string, resolve: () => Promise<string> }} ExtensionSpec */

// A bundled VSIX uses the same identity as a snapshot, encoded in its file name.
function vsixIdentity(file) {
  const match = /^(.+)-(\d+\.\d+\.\d+.*)\.vsix$/i.exec(file.split(/[\\/]/).pop());
  return match ? { id: match[1].toLowerCase(), version: match[2] } : null;
}

// Verify every needed snapshot before the first install changes the active index.
// The two managers have different rules for keeping an installed version.
/** @param {ExtensionSpec[]} specs @param {(id: string, version?: string) => boolean | Promise<boolean>} keep */
async function pendingExtensions(specs, keep) {
  const pending = [];
  for (const spec of specs) {
    const item = typeof spec === 'string' ? vsixIdentity(spec) : spec;
    if (await keep(item?.id ?? String(spec).toLowerCase(), item?.version)) continue;
    pending.push(typeof spec === 'string' ? spec : await spec.resolve());
  }
  return pending;
}

function validRelativeLocation(location) {
  return typeof location === 'string' && Boolean(location) && !/^[\\/]|^[a-z]:/i.test(location) && !location.split(/[\\/]/).includes('..');
}
function invalidIndex() {
  return Object.assign(new Error('Invalid extension list.'), { code: 'INVALID_EXTENSION_INDEX' });
}
function parseExtensionIndex(text, { strict = false } = {}) {
  const raw = text == null ? [] : JSON.parse(text);
  if (!Array.isArray(raw)) throw invalidIndex();
  const entries = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      if (strict) throw invalidIndex();
      continue;
    }
    const originalId = typeof entry.identifier?.id === 'string' ? entry.identifier.id : null;
    entries.push({ id: originalId?.toLowerCase() || null, originalId, identifier: entry.identifier,
      version: entry.version, relativeLocation: typeof entry.relativeLocation === 'string' ? entry.relativeLocation : '',
      validLocation: validRelativeLocation(entry.relativeLocation),
      source: entry.metadata?.source, declaredTargetPlatform: entry.metadata?.targetPlatform, targetPlatform: entry.metadata?.targetPlatform || 'universal' });
  }
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  return { available: text != null, entries, byId, versions: new Map([...byId].map(([id, entry]) => [id, entry.version])) };
}
async function readExtensionIndex(files, root, options) {
  return parseExtensionIndex(await files.read(files.join(root, 'extensions.json')), options);
}
function readExtensionIndexSync(root, options) {
  let text;
  try { text = fs.readFileSync(path.join(root, 'extensions.json'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return parseExtensionIndex(text, options);
}
module.exports = { pendingExtensions, vsixIdentity, parseExtensionIndex, readExtensionIndex, readExtensionIndexSync, validRelativeLocation };
