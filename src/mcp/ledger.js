const crypto = require('node:crypto');
const fs = require('node:fs');
const { replaceFileSync } = require('../replace-file');

function digest(...values) {
  return crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// The initial write reserves a request before any user-visible change.
// Reopening the app must never turn a lost receipt into another operation.
class Ledger {
  constructor(file) {
    this.file = file;
    this.entries = new Map();
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error();
      const { version, entries } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (version !== 1 || !Array.isArray(entries)) throw Error();
      for (const entry of entries) {
        if (typeof entry?.key !== 'string' || !/^[a-f0-9]{64}$/.test(entry.key) ||
            typeof entry.id !== 'string' || typeof entry.status !== 'string' || this.entries.has(entry.key)) throw Error();
        if (['opening', 'creating', 'review_required', 'pending'].includes(entry.status)) entry.status = 'interrupted';
        if (entry.reply?.state === 'sending') entry.reply.state = 'uncertain';
        this.entries.set(entry.key, entry);
      }
    } catch {
      this.failed = true;
    }
  }

  save(entry, fields) {
    if (this.failed || (!this.entries.has(entry.key) && this.entries.size >= 4096)) return false;
    this.entries.set(entry.key, entry);
    Object.assign(entry, fields);
    try {
      replaceFileSync(this.file, JSON.stringify({ version: 1, entries: [...this.entries.values()] }));
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }
}

module.exports = { digest, Ledger };
