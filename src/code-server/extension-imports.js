// Local extension payloads are immutable snapshots. Their source never falls back to a gallery.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify, isDeepStrictEqual } = require('util');
const zlib = require('zlib');
const { MAX_ARCHIVE_BYTES, MAX_BYTES, MAX_ENTRIES, withVsix, contents, manifestText } = require('./vsix-archive');
const semver = require('semver');
const { XMLParser, XMLBuilder } = require('fast-xml-parser');
const { t } = require('../i18n');
const { mapLimit } = require('../util');
const { readExtensionIndexSync } = require('./extension-index');

const TARGETS = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];
// Files read and compressed ahead of the one being written. Compression runs in the thread
// pool, and this bounds how much of the extension is in memory at once.
const PACK_AHEAD = 4;
const deflateRaw = promisify(zlib.deflateRaw);
const parser = new XMLParser({ ignoreAttributes: false, processEntities: false });

function localTarget() { return `${process.platform}-${process.arch}`; }
// Why an update must wait for a tab: null, 'busy' (a turn in progress or unsaved edits), or
// 'unobserved' (Codex has started but its proxy never reported in, so Worktabs cannot tell
// whether it is working; only closing the tab is safe). codexActive is null when unknown. A start
// still at its gates (tab.preparing) has launched nothing, and may be waiting for this update.
function idleWaitReason(tab, { risks = [], codexActive = false } = {}) {
  if (tab.server === 'starting') return tab.preparing ? null : 'busy';
  if (tab.server !== 'running') return null;
  if (codexActive !== false && !tab.codexObserved) return 'unobserved';
  return risks.length ? 'busy' : null;
}
function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function inside(root, file) {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function identity(manifest, targetPlatform = 'universal') {
  if (!targetPlatform || targetPlatform === 'undefined') targetPlatform = 'universal';
  const id = `${manifest.publisher}.${manifest.name}`.toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/.test(id) || !semver.valid(manifest.version)) {
    throw new Error(t('Invalid extension ID or version.'));
  }
  const displayName = typeof manifest.displayName === 'string' && !/^%.*%$/.test(manifest.displayName) ? manifest.displayName : id;
  return { id, name: displayName, version: manifest.version, targetPlatform,
    engine: manifest.engines?.vscode, dependencies: manifest.extensionDependencies || [], manifest };
}

function readFolder(folder, target) {
  const manifest = json(path.join(folder, 'package.json'));
  return { ...identity(manifest, target || manifest.__metadata?.targetPlatform || 'universal'), kind: 'vscode', location: folder };
}

/** @param {string} file @param {AbortSignal} [signal] */
async function readVsix(file, signal) {
  const select = (name) => name === 'extension/package.json' || name === 'extension.vsixmanifest';
  const { content, xml } = await withVsix(file, select, async (zip, entries) => ({
    content: await manifestText(zip, entries.get('extension/package.json'), signal),
    xml: await manifestText(zip, entries.get('extension.vsixmanifest'), signal),
  }), signal);
  if (!content) throw new Error(t('The VSIX has no extension manifest.'));
  if (!xml || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error(t('Invalid VSIX metadata.'));
  const metadata = parser.parse(xml)?.PackageManifest?.Metadata;
  const target = metadata?.Identity?.['@_TargetPlatform'] || 'universal';
  const item = identity(JSON.parse(content), target);
  if (metadata?.Identity?.['@_Version'] !== item.version || `${metadata?.Identity?.['@_Publisher']}.${metadata?.Identity?.['@_Id']}`.toLowerCase() !== item.id) {
    throw new Error(t('The VSIX metadata does not match its extension manifest.'));
  }
  return { ...item, kind: 'vsix', location: file };
}

// A damaged local install must not hide the other rows or block their updates. Desktop
// imports stay strict so an unreadable source cannot silently become a partial import.
function workingExtensions(root, onBroken = (_entry) => {}) {
  return installedExtensions(root, onBroken);
}

function installedExtensions(root, onBroken = null) {
  if (!fs.existsSync(path.join(root, 'extensions.json'))) return [];
  let inventory;
  try { inventory = readExtensionIndexSync(root, { strict: true }); }
  catch (error) {
    if (error.code === 'INVALID_EXTENSION_INDEX') throw new Error(t('Invalid extension list.'), { cause: error });
    throw error;
  }
  return inventory.entries.flatMap((entry) => {
    const location = path.resolve(root, entry.relativeLocation || '');
    if (!inside(root, location)) throw new Error(t('An extension is outside the selected folder.'));
    try {
      const item = readFolder(location, entry.declaredTargetPlatform);
      if (item.id !== entry.id || item.version !== entry.version) throw new Error(t('An installed extension does not match its extension list.'));
      return [{ ...item, installSource: entry.source }];
    } catch (error) {
      if (!onBroken || !entry.id) throw error;
      onBroken(entry);
      return [];
    }
  });
}

function discoverDesktop({ home = os.homedir(), env = process.env } = {}) {
  const roots = [env.VSCODE_EXTENSIONS, path.join(home, '.vscode', 'extensions'), path.join(home, '.vscode-insiders', 'extensions')].filter(Boolean);
  /** @type {Array<Partial<ReturnType<typeof readFolder>> & { root: string, error?: string }>} */
  const result = [];
  for (const root of new Set(roots)) {
    if (!fs.existsSync(path.join(root, 'extensions.json'))) continue;
    try { result.push(...installedExtensions(root).map((item) => ({ ...item, root }))); }
    catch (error) { result.push({ root, error: error.message }); }
  }
  return result;
}

function supportsTarget(platform, target) {
  return platform === 'universal' || platform === target || (target.startsWith('darwin-') && platform === 'darwin-universal');
}

function validateBatch(items, { target, vscode, installed = [], protectedIds = [] }) {
  if (!TARGETS.includes(target)) throw new Error(t('Unsupported extension target.'));
  if (!items.length) throw new Error(t('Select at least one extension.'));
  const ids = new Set();
  const have = new Set(installed.map((item) => item.id.toLowerCase()));
  for (const item of items) {
    if (ids.has(item.id)) throw new Error(t('Select only one version of each extension.'));
    ids.add(item.id);
    if (protectedIds.includes(item.id) || item.manifest.contributes?.localizations?.length) throw new Error(t('{name} is managed by Worktabs.', { name: item.name }));
    if (!supportsTarget(item.targetPlatform, target)) throw new Error(t('{name} targets {actual}, not {target}.', { name: item.name, actual: item.targetPlatform, target }));
    if (!item.engine || !semver.validRange(item.engine) || !semver.satisfies(vscode, item.engine, { includePrerelease: true })) {
      throw new Error(t('{name} requires VS Code {version}.', { name: item.name, version: item.engine || '?' }));
    }
    if (!Array.isArray(item.dependencies) || item.dependencies.some((id) => typeof id !== 'string')) throw new Error(t('Invalid extension dependencies.'));
  }
  for (const item of items) {
    const missing = item.dependencies.filter((id) => !ids.has(id.toLowerCase()) && !have.has(id.toLowerCase()));
    if (missing.length) throw new Error(t('{name} needs these extensions: {extensions}', { name: item.name, extensions: missing.join(', ') }));
  }
}

// A single extension can have thousands of files. Keep both traversal and stat
// calls off the main thread, with only a few filesystem requests in flight.
async function walkFiles(root) {
  const entries = await fs.promises.readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => !entry.isDirectory());
  return mapLimit(files, 4, async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(t('The extension contains an unsupported file: {path}', { path: file }));
    const relative = path.relative(root, file).split(path.sep).join('/');
    return { file, relative, stat: await fs.promises.stat(file) };
  });
}

// Compare the files code-server runs, even for a repackaged build with the same version.
// VS Code writes .vsixmanifest and adds machine-specific metadata to package.json.
async function samePayload(folder, file) {
  const files = (await walkFiles(folder)).filter((item) => item.relative !== '.vsixmanifest');
  const select = (name) => name.startsWith('extension/') && !name.endsWith('/') && name !== 'extension/.vsixmanifest';
  return withVsix(file, select, async (zip, entries) => {
    if (files.length !== entries.size) return false;
    let matches = true;
    async function compare() {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      while (matches && files.length) {
        const item = files.pop();
        const entry = entries.get(`extension/${item.relative}`);
        if (!entry || !await sameFile(item, zip, entry, buffer)) matches = false;
      }
    }
    // Let every in-flight read finish before closing the shared archive on error.
    const results = await Promise.allSettled(Array.from({ length: Math.min(4, files.length) }, compare));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return matches;
  });
}

async function sameFile(item, zip, entry, buffer) {
  if (item.relative === 'package.json') {
    const installed = JSON.parse(await fs.promises.readFile(item.file, 'utf8'));
    const staged = JSON.parse(await manifestText(zip, entry));
    delete installed.__metadata;
    delete staged.__metadata;
    return isDeepStrictEqual(installed, staged);
  }
  if (entry.uncompressedSize !== item.stat.size) return false;
  const hash = crypto.createHash('sha256');
  for await (const chunk of contents(zip, entry)) hash.update(chunk);
  return hash.digest('hex') === await sha256(item.file, buffer);
}

function dosDateTime(date) {
  return { time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((Math.max(date.getFullYear(), 1980) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate() };
}

// Writes entries one at a time, so memory follows the largest file rather than the whole
// extension (building the archive in memory took over 3 GB for the Codex extension).
// The archive stays under 2 GiB and MAX_ENTRIES, so plain zip fields hold every offset and count.
async function writeVsix(destination, entries) {
  const handle = await fs.promises.open(destination, 'w');
  const central = [];
  let offset = 0;
  const write = async (buffer) => {
    if (offset + buffer.length > MAX_ARCHIVE_BYTES) throw new Error(t('The extension archive is too large.'));
    await handle.write(buffer);
    offset += buffer.length;
  };
  const compress = async ({ name, read, mtime = new Date(), mode = 0o644 }) => {
    const data = await read();
    return { name, data, mtime, mode, deflated: data.length ? await deflateRaw(data) : data };
  };
  try {
    const pending = [];
    let next = 0;
    while (next < entries.length || pending.length) {
      while (next < entries.length && pending.length < PACK_AHEAD) {
        const job = compress(entries[next++]);
        job.catch(() => {}); // Awaited in order below; an earlier failure must not leave it unhandled.
        pending.push(job);
      }
      const { name, data, mtime, mode, deflated } = await pending.shift();
      const nameBytes = Buffer.from(name);
      const { time, date } = dosDateTime(mtime);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6); // Names are UTF-8.
      local.writeUInt16LE(data.length ? 8 : 0, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(zlib.crc32(data), 14);
      local.writeUInt32LE(deflated.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE(0x0314, 4); // Made on Unix, so readers take the mode from the high attribute bits.
      local.copy(entry, 6, 4, 30);
      entry.writeUInt32LE(((0x8000 | (mode & 0xfff)) << 16) >>> 0, 38);
      entry.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([entry, nameBytes]));
      await write(Buffer.concat([local, nameBytes]));
      await write(deflated);
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    await write(Buffer.concat([directory, end]));
  } finally {
    await handle.close();
  }
}

async function folderVsix(item, destination) {
  const files = await walkFiles(item.location);
  if (files.length + 2 > MAX_ENTRIES) throw new Error(t('The extension archive has too many files.'));
  if (files.reduce((size, { stat }) => size + stat.size, 0) > MAX_BYTES) throw new Error(t('The extension is too large.'));
  const xml = new XMLBuilder({ ignoreAttributes: false }).build({ PackageManifest: {
    '@_Version': '2.0.0', '@_xmlns': 'http://schemas.microsoft.com/developer/vsx-schema/2011',
    Metadata: { Identity: { '@_Language': 'en-US', '@_Id': item.manifest.name, '@_Version': item.version, '@_Publisher': item.manifest.publisher, '@_TargetPlatform': item.targetPlatform }, DisplayName: item.name, Description: { '@_xml:space': 'preserve', '#text': item.manifest.description || item.name }, Properties: { Property: { '@_Id': 'Microsoft.VisualStudio.Code.Engine', '@_Value': item.engine } } },
    Installation: { InstallationTarget: { '@_Id': 'Microsoft.VisualStudio.Code' } },
    Dependencies: '', Assets: { Asset: { '@_Type': 'Microsoft.VisualStudio.Code.Manifest', '@_Path': 'extension/package.json', '@_Addressable': 'true' } },
  } });
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="json" ContentType="application/json"/><Default Extension="vsixmanifest" ContentType="text/xml"/></Types>';
  await writeVsix(destination, [
    ...files.map(({ file, relative, stat }) => ({ name: `extension/${relative}`, read: () => fs.promises.readFile(file), mtime: stat.mtime, mode: stat.mode })),
    { name: 'extension.vsixmanifest', read: async () => Buffer.from(xml) },
    { name: '[Content_Types].xml', read: async () => Buffer.from(types) },
  ]);
}

// Snapshots run to hundreds of MB, so hash them in chunks rather than reading them whole.
async function sha256(file, buffer = Buffer.allocUnsafe(1024 * 1024)) {
  const hash = crypto.createHash('sha256');
  const fd = await fs.promises.open(file, 'r');
  try {
    for (;;) {
      const { bytesRead } = await fd.read(buffer);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await fd.close();
  }
  return hash.digest('hex');
}

class ExtensionImports {
  constructor(root) { this.root = root; this.file = path.join(root, 'imports.json'); }
  state() {
    if (!fs.existsSync(this.file)) return {};
    const data = json(this.file);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(t('Invalid imported extension state.'));
    return data;
  }
  records(target) { return Object.values(this.state()[target] || {}); }
  write(state) {
    fs.mkdirSync(this.root, { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
    fs.renameSync(temp, this.file);
  }
  async stage(item, target, options = {}) {
    return (await this.stageChecked(item, target, options)).record;
  }

  // Keep the checked manifest for batch validation. Only the record goes to imports.json.
  // `download(item, file)`: writes a release from Open VSX (open-vsx.js), for item.kind 'openvsx'.
  /** @param {any} item @param {string} target @param {{ download?: (item: any, file: string) => Promise<void> }} [options] */
  async stageChecked(item, target, { download } = {}) {
    if (!TARGETS.includes(target)) throw new Error(t('Unsupported extension target.'));
    const dir = path.join(this.root, 'packages', target, crypto.randomUUID());
    await fs.promises.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${item.id}-${item.version}.vsix`);
    let checked;
    let digest;
    try {
      if (item.kind === 'vsix') await fs.promises.copyFile(item.location, file);
      else if (item.kind === 'openvsx') {
        if (!download) throw new Error(t('Downloading from Open VSX is not available.'));
        await download(item, file);
      } else await folderVsix(item, file);
      checked = await readVsix(file);
      if (checked.id !== item.id || checked.version !== item.version || checked.targetPlatform !== item.targetPlatform) throw new Error(t('The source changed while importing. Refresh and try again.'));
      digest = await sha256(file);
    } catch (error) {
      // A failed pack can leave up to 2 GiB behind, and no record will ever point at it.
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw error;
    }
    const source = item.snapshotSource || (item.kind === 'openvsx' ? { kind: 'openvsx', location: item.page, root: null } : { kind: item.kind, location: item.location, root: item.root || null });
    // The members of an Open VSX extension pack, which are updated and restored with it.
    const bundled = item.kind === 'openvsx' ? item.bundled || [] : item.bundled;
    const record = { id: item.id, name: item.name, version: item.version, targetPlatform: item.targetPlatform, file, sha256: digest, source, ...(bundled?.length ? { bundled } : {}) };
    return { record, checked };
  }
  async package(record) {
    if (!inside(this.root, record.file) || await sha256(record.file) !== record.sha256) throw new Error(t('An imported extension snapshot is missing or has changed.'));
    return record.file;
  }
  async matchesInstalled(item, record) {
    return samePayload(item.location, await this.package(record));
  }
  commit(target, records, previous) {
    const state = this.state();
    state[target] ||= {};
    for (const record of records) {
      const old = previous.find((item) => item.id === record.id);
      // Switching sources at the same version should keep the last distinct fallback.
      const fallback = old?.version === record.version ? old.previous : old;
      const { previous: _older, ...snapshot } = fallback || {};
      state[target][record.id] = { ...record, previous: fallback && fallback.version !== record.version ? snapshot : null };
    }
    this.write(state);
  }
  // Deletes the staged packages that no record keeps as its current or previous snapshot, and
  // returns their folders. Each stage makes a folder of its own, and a record keeps only one
  // previous snapshot, so without this every import leaves a few hundred MB behind. Call it only
  // between batches: a staged snapshot has no record until its batch commits. Unreadable
  // records delete nothing, as they are what tells which packages are in use. A package is
  // matched by its <target>/<folder> (a UUID), not its full path, so that a data folder that
  // moved, or a path written in other case or slashes, does not lose every snapshot.
  prune({ platform = process.platform } = {}) {
    let state;
    try { state = this.state(); } catch { return []; }
    const key = (dir) => {
      const parts = dir.split(/[\\/]+/).filter(Boolean).slice(-2).join('/');
      return platform === 'win32' ? parts.toLowerCase() : parts;
    };
    const kept = new Set();
    for (const records of Object.values(state)) {
      for (const record of Object.values(records || {})) {
        for (const snapshot of [record, record?.previous]) {
          if (typeof snapshot?.file === 'string') kept.add(key(snapshot.file.replace(/[\\/]+[^\\/]*$/, '')));
        }
      }
    }
    const folders = (dir) => {
      try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)); }
      catch { return []; }
    };
    const removed = [];
    for (const target of folders(path.join(this.root, 'packages'))) {
      for (const dir of folders(target)) {
        if (kept.has(key(dir))) continue;
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
          removed.push(dir);
        } catch { /* Still open somewhere: the next prune tries again. */ }
      }
    }
    return removed;
  }
  localUpdates(target) {
    const updates = [];
    // A desktop installation can supply many imports. Share even a failed
    // scan for this check and retry from disk on the next one.
    const sources = new Map();
    for (const record of this.records(target)) {
      if (record.source.kind !== 'vscode' || !record.source.root) continue;
      try {
        const root = record.source.root;
        if (!sources.has(root)) {
          sources.set(root, []);
          sources.set(root, installedExtensions(root));
        }
        const source = sources.get(root).find((item) => item.id === record.id && item.targetPlatform === record.targetPlatform);
        if (source && semver.gt(source.version, record.version)) updates.push({ kind: 'import', id: record.id, name: record.name, from: record.version, to: source.version, target, candidate: { ...source, root: record.source.root } });
      } catch { /* An unavailable source is not proof that the snapshot is current. */ }
    }
    return updates;
  }
}

// `installed()`: once the new versions are installed, before the probe starts a code-server.
// `restoring()`: before the previous versions go back.
async function applyImportBatch({ records, previous, install, uninstall, probe, commit, installed = async () => {}, restoring = async () => {} }) {
  const applied = [];
  try {
    for (const record of records) { applied.push(record); await install(record); }
    await installed();
    await probe();
    await commit();
  } catch (error) {
    await restoring();
    const failures = [];
    for (const record of applied.reverse()) {
      try {
        const old = previous.find((item) => item.id === record.id);
        if (!old) await uninstall(record.id);
        else if (old.version !== record.version) await install(old);
        else failures.push(t('Restart Worktabs before reinstalling {id} {version}.', { id: record.id, version: record.version }));
      } catch (failure) { failures.push(failure.message); }
    }
    if (failures.length) throw new Error(t('{error}. Restoration failed: {details}', { error: error.message, details: failures.join('\n') }), { cause: error });
    throw error;
  }
}

module.exports = { TARGETS, ExtensionImports, applyImportBatch, discoverDesktop, identity, installedExtensions, workingExtensions, localTarget, idleWaitReason, readFolder, readVsix, supportsTarget, validateBatch };
