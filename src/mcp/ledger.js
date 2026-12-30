const crypto = require('node:crypto');
const fs = require('node:fs');
const { replaceFileSync } = require('../replace-file');

function digest(...values) {
  return crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

const RETRY_MS = 10_000;

/**
 * An operation that was under way when the app ended, or a report that may have been sent, is
 * never taken up again.
 * @param {string} text
 * @returns {Map<string, any> | null} null when the text is not a ledger
 */
function parse(text) {
  const known = new Map();
  try {
    const { version, entries } = JSON.parse(text);
    if (version !== 1 || !Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (typeof entry?.key !== 'string' || !/^[a-f0-9]{64}$/.test(entry.key) ||
          typeof entry.id !== 'string' || typeof entry.status !== 'string' || known.has(entry.key)) return null;
      if (['opening', 'creating', 'review_required', 'pending'].includes(entry.status)) entry.status = 'interrupted';
      if (entry.reply?.state === 'sending') entry.reply.state = 'uncertain';
      known.set(entry.key, entry);
    }
  } catch {
    return null;
  }
  return known;
}

// The initial write reserves a request before any user-visible change.
// Reopening the app must never turn a lost receipt into another operation.
//
// A refused read or write is tried again until it works (#770). A damaged file is never written
// over, because it may hold requests that were carried out.
class Ledger {
  /**
   * @param {string} file
   * @param {() => void} [recovered] called when the file could be read or written again
   */
  constructor(file, recovered = () => {}) {
    this.file = file;
    this.recovered = recovered;
    /** @type {Map<string, any>} */
    this.entries = new Map();
    /** @type {'unread' | 'ready' | 'damaged'} */
    this.state = 'unread';
    this.seen = false;
    // The last write was refused, so the file may be behind `entries`.
    this.unsaved = false;
    /** @type {NodeJS.Timeout | null} */
    this.timer = null;
    this.closed = false;
    this.load();
  }

  // Only when this returns true does a missing entry mean that a request is new.
  load() {
    if (this.state !== 'unread') return this.state === 'ready';
    /** @type {Map<string, any> | null} */
    let entries = null;
    try {
      const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
      // A file that was there and could not be read may be missing because it is being replaced.
      if (!stat && this.seen) throw new Error('missing');
      this.seen = Boolean(stat);
      if (!stat) entries = this.entries;
      else if (stat.isFile() && stat.size <= 16 * 1024 * 1024) entries = parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.retry();
      return false;
    }
    this.state = entries ? 'ready' : 'damaged';
    if (entries) this.entries = entries;
    return this.state === 'ready';
  }

  /**
   * Records what is about to happen. It may happen only when this returns true: otherwise the
   * entry is as it was, and a new one is unknown again.
   * @param {any} entry
   * @param {Record<string, any>} fields
   */
  reserve(entry, fields) {
    const known = this.entries.has(entry.key);
    if (this.state !== 'ready' || (!known && this.entries.size >= 4096)) return false;
    const before = Object.fromEntries(Object.keys(fields).map(key => [key, entry[key]]));
    this.entries.set(entry.key, entry);
    Object.assign(entry, fields);
    if (this.write()) return true;
    Object.assign(entry, before);
    if (!known) this.entries.delete(entry.key);
    return false;
  }

  /**
   * Records what has happened to a reserved entry. It holds even when the write is refused, and
   * reaches the file with a later one.
   * @param {any} entry
   * @param {Record<string, any>} fields
   */
  save(entry, fields) {
    Object.assign(entry, fields);
    this.write();
  }

  flush() {
    return !this.unsaved || this.write();
  }

  write() {
    try {
      replaceFileSync(this.file, JSON.stringify({ version: 1, entries: [...this.entries.values()] }));
      this.unsaved = false;
    } catch {
      this.unsaved = true;
      this.retry();
    }
    return !this.unsaved;
  }

  retry() {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.load() && this.flush()) this.recovered();
    }, RETRY_MS);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.flush();
  }
}

module.exports = { digest, Ledger };
