// Claude transcript and local process observation. WSL exits arrive separately through
// ConversationStore.endProc; Codex processes are polled here without reading Claude files.
const fs = require('fs');
const { titleOf } = require('./conversation-store');
const INTERRUPT_MARKERS = ['[Request interrupted by user', 'Tool permission request failed: AbortError'];
const TITLE_TAIL_BYTES = 256 * 1024;
// Transcript lines with the instruction files a session loaded (at the start, or nested ones as it
// went), a hook run, or a turn's Stop hooks.
const ATTACHMENT = /"attachment":\{"type":"(instructions|nested_memory|hook_[a-z_]+)"|"subtype":"stop_hook_summary"/;
// The longest line read back for when the first tail starts inside it (wholeLine).
const LINE_LIMIT = 8 * 1024 * 1024;

class ClaudeObserver {
  constructor(store, { alive = isAlive, size = fileSize, range = readRange,
    schedule = setInterval, cancel = clearInterval, interval = 2000 } = {}) {
    this.store = store;
    this.alive = alive;
    this.size = size;
    this.range = range;
    this.schedule = schedule;
    this.cancel = cancel;
    this.interval = interval;
    this.reads = new WeakMap();
    this.running = false;
    this.polling = false;
    this.timer = null;
    this.observe = (session) => this.readTranscript(session);
    // A session that ends between two polls still has its last lines read, from the path it had.
    this.release = (session, transcript) => this.readTranscript(session, { transcript });
  }

  start() {
    if (this.running) return this;
    this.running = true;
    this.store.on('observe-claude', this.observe);
    this.store.on('release-claude', this.release);
    this.timer = this.schedule(() => this.poll(), this.interval);
    this.timer?.unref?.();
    return this;
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.cancel(this.timer);
    this.timer = null;
    this.store.removeListener('observe-claude', this.observe);
    this.store.removeListener('release-claude', this.release);
  }

  // The reads are asynchronous: a WSL transcript is read through \\wsl.localhost, and a stat
  // there blocks for as long as the distribution takes to answer. A poll still going when the
  // next is due is not started again.
  async poll() {
    if (!this.running || this.polling) return;
    this.polling = true;
    const changed = new Set();
    try {
      for (const procId of [...this.store.procs.keys(), ...this.store.codexProcs.keys()]) {
        if (!/^\d+$/.test(procId) || this.alive(Number(procId))) continue;
        const tabId = this.store.procEnded(procId);
        if (tabId) changed.add(tabId);
      }
      await Promise.all([...this.store.sessions].map(async ([id, session]) => {
        if (!session.conversation || session.provider === 'codex') return;
        const title = titleOf(session);
        if (await this.readTranscript(session, { markers: true }) && this.store.sessions.get(id) === session) {
          this.store.setState(id, session, 'idle');
          changed.add(session.tabId);
        }
        if (titleOf(session) !== title) changed.add(session.tabId);
      }));
    } finally {
      this.polling = false;
    }
    for (const tabId of changed) this.store.emit('change', tabId);
  }

  // Reads what every Claude transcript gained since its last read, and waits for the reads still
  // going, for at most `timeout` ms: quitting calls it, so the last lines before the window
  // closed are counted (harness-record.js), and a WSL distribution that does not answer cannot
  // hold the quit.
  drain(timeout = 2000) {
    const reads = [...this.store.sessions.values()]
      .filter((session) => session.transcript && session.provider !== 'codex')
      .map((session) => this.readTranscript(session));
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, timeout); });
    return Promise.race([Promise.all(reads), limit]).finally(() => clearTimeout(timer));
  }

  // Reads what the transcript has gained, after any read of it still going. Resolves to whether
  // that has an interruption (with `markers`) while the session is working or waiting.
  // `transcript`: the path to read when the session has already let go of it (release).
  readTranscript(session, options = {}) {
    if (!(options.transcript || session.transcript) || session.provider === 'codex') return Promise.resolve(false);
    let read = this.reads.get(session);
    if (!read) { read = { offset: null, pending: null, queue: Promise.resolve(false) }; this.reads.set(session, read); }
    read.queue = read.queue.then(() => this.readMore(session, read, options), () => false);
    return read.queue;
  }

  // Offsets count bytes; incomplete lines retain their bytes until the next read, including
  // a UTF-8 character split across writes. The first tail is only a title baseline.
  async readMore(session, read, { markers = false, transcript = session.transcript }) {
    if (!transcript) return false;
    const size = await this.size(transcript);
    if (read.offset === null && size === 0) read.offset = 0;
    const first = read.offset === null;
    const start = first ? Math.max(0, size - TITLE_TAIL_BYTES) : read.offset;
    if (size <= start) return false;
    let chunk;
    try { chunk = await this.range(transcript, start, size); }
    catch { return false; } // A disappearing or temporarily unreadable file is retried.
    read.offset = size;
    if (read.pending) chunk = Buffer.concat([read.pending, chunk]);
    const end = chunk.lastIndexOf(0x0a) + 1;
    read.pending = chunk.subarray(end);
    let text = chunk.subarray(0, end).toString('utf8');
    const records = [];
    const attachments = [];
    if (first && start > 0) {
      // The tail starts inside a line. An attachment that lists the instruction files holds their
      // contents, so it can be longer than the tail: the cut line is read whole, once.
      const cut = chunk.indexOf(0x0a);
      text = text.slice(text.indexOf('\n') + 1);
      if (cut >= 0) {
        const line = await this.wholeLine(transcript, start, start + cut);
        if (line && ATTACHMENT.test(line)) {
          try { attachments.push(JSON.parse(line)); } catch { /* A malformed record is ignored. */ }
        }
      }
    }
    for (const line of text.split('\n')) {
      // The instruction files loaded and the hooks run go to the harness record (harness-record.js).
      const attachment = ATTACHMENT.test(line);
      if (!attachment && !/"type":"(ai-title|custom-title|last-prompt)"/.test(line)) continue;
      try { (attachment ? attachments : records).push(JSON.parse(line)); } catch { /* A partial or malformed record is ignored. */ }
    }
    this.store.updateTranscript(session, records);
    if (attachments.length) this.store.emit('transcript-attachments', session, attachments);
    const busy = session.state === 'working' || session.state === 'waiting';
    return !first && markers && busy && INTERRUPT_MARKERS.some((marker) => text.includes(marker));
  }

  // The line of the transcript that ends at `end` and has `inside` in it, found by reading back
  // from `inside` for its start, up to LINE_LIMIT bytes. Null when it is longer or unreadable.
  async wholeLine(transcript, inside, end) {
    let start = inside;
    try {
      while (start > 0 && end - start < LINE_LIMIT) {
        const from = Math.max(0, start - 64 * 1024);
        const block = await this.range(transcript, from, start);
        const newline = block.lastIndexOf(0x0a);
        if (newline >= 0) { start = from + newline + 1; break; }
        start = from;
      }
      if (end - start >= LINE_LIMIT) return null;
      return (await this.range(transcript, start, end)).toString('utf8');
    } catch {
      return null;
    }
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}
async function fileSize(file) {
  try { return file ? (await fs.promises.stat(file)).size : 0; } catch { return 0; }
}
async function readRange(file, start, end) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}
module.exports = { ClaudeObserver, TITLE_TAIL_BYTES };
