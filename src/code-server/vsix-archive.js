// Both metadata inspection and installed-file comparisons must check the entire directory.
const fs = require('fs');
const { Readable } = require('stream');
const { crc32 } = require('zlib');
const yauzl = require('yauzl');
const { t } = require('../i18n');

const MAX_BYTES = 4 * 1024 ** 3;
const MAX_ARCHIVE_BYTES = 2 * 1024 ** 3 - 1;
const MAX_ENTRIES = 50000;
// Only the two text manifests are assembled in memory.
const MAX_MANIFEST_BYTES = 16 * 1024 ** 2;

// A directory can have tens of thousands of short names. Read ahead instead of
// issuing two filesystem requests per entry. File contents use separate ranges.
class VsixReader extends yauzl.RandomAccessReader {
  /** @param {fs.promises.FileHandle} handle */
  constructor(handle) {
    super();
    this.handle = handle;
    this.start = 0;
    this.block = Buffer.alloc(0);
  }

  read(buffer, offset, length, position, callback) {
    this.range(position, length).then((bytes) => {
      bytes.copy(buffer, offset);
      callback(null);
    }, callback);
  }

  async range(position, length) {
    if (position < this.start || position + length > this.start + this.block.length) {
      const block = Buffer.allocUnsafe(Math.max(length, 64 * 1024));
      const { bytesRead } = await this.handle.read(block, 0, block.length, position);
      if (bytesRead < length) throw new Error(t('Invalid VSIX metadata.'));
      this.start = position;
      this.block = block.subarray(0, bytesRead);
    }
    const from = position - this.start;
    return this.block.subarray(from, from + length);
  }

  _readStreamForRange(start, end) {
    return Readable.from(this.chunks(start, end));
  }

  async *chunks(start, end) {
    while (start < end) {
      const chunk = await this.range(start, Math.min(end - start, 256 * 1024));
      start += chunk.length;
      yield chunk;
    }
  }
}

function checkPath(name, mode, names) {
  const parts = name.split('/');
  if (!name || name.startsWith('/') || /[\\:\x00-\x1f]/.test(name) || parts.some((part, index) =>
    (!part && index < parts.length - 1) || part === '..' || part === '.' || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) || mode === 0xa000) {
    throw new Error(t('The extension archive contains an unsafe path: {path}', { path: name }));
  }
  const key = name.toLowerCase();
  if (names.has(key)) throw new Error(t('The extension archive contains duplicate paths.'));
  names.add(key);
}

// Validate every entry before reading any payload. Retain only the selected
// headers so inspecting two manifests stays cheap even in a large extension.
/**
 * @template T
 * @param {string} file
 * @param {(name: string) => boolean} select
 * @param {(zip: yauzl.ZipFile, entries: Map<string, yauzl.Entry>) => Promise<T>} inspect
 * @param {AbortSignal} [signal]
 */
async function withVsix(file, select, inspect, signal) {
  signal?.throwIfAborted();
  const handle = await fs.promises.open(file, 'r');
  /** @type {yauzl.ZipFile} */
  let zip;
  try {
    const { size } = await handle.stat();
    if (size > MAX_ARCHIVE_BYTES) throw new Error(t('The extension archive is too large.'));
    // Check the original spelling before a ZIP reader can normalize Windows separators.
    zip = await yauzl.fromRandomAccessReaderPromise(new VsixReader(handle), size, { autoClose: false, decodeStrings: false });
    if (zip.entryCount > MAX_ENTRIES) throw new Error(t('The extension archive has too many files.'));
    const names = new Set();
    const entries = new Map();
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      signal?.throwIfAborted();
      const name = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, true);
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      checkPath(name, mode, names);
      // A Unicode path extra field can override the original name.
      const raw = entry.fileNameRaw.toString('utf8');
      if (raw !== name && raw.toLowerCase() !== name.toLowerCase()) checkPath(raw, mode, names);
      total += entry.uncompressedSize;
      if (total > MAX_BYTES) throw new Error(t('The extension archive is too large.'));
      if (!entry.canDecodeFileData()) throw new Error(t('Invalid VSIX metadata.'));
      if (select(name)) entries.set(name, entry);
    }
    signal?.throwIfAborted();
    return await inspect(zip, entries);
  } finally {
    zip?.close();
    await handle.close();
  }
}

/** @param {yauzl.ZipFile} zip @param {yauzl.Entry} entry @param {AbortSignal} [signal] */
async function* contents(zip, entry, signal) {
  const stream = await zip.openReadStreamPromise(entry);
  let crc = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    crc = crc32(chunk, crc);
    yield chunk;
  }
  if (crc !== entry.crc32) throw new Error(t('Invalid VSIX metadata.'));
}

/** @param {yauzl.ZipFile} zip @param {yauzl.Entry} entry @param {AbortSignal} [signal] */
async function manifestText(zip, entry, signal) {
  if (!entry) return '';
  if (entry.uncompressedSize > MAX_MANIFEST_BYTES) throw new Error(t('The extension archive is too large.'));
  const chunks = [];
  for await (const chunk of contents(zip, entry, signal)) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

module.exports = { MAX_ARCHIVE_BYTES, MAX_BYTES, MAX_ENTRIES, withVsix, contents, manifestText };
