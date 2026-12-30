// Process polling and targeted transcript observation. WSL exits arrive through
// ConversationStore.endProc. Codex recovery reads only local active threads.
const { fileStat, readRange } = require('../wsl/wsl-files');
const { claudeProgress, RolloutProgress, TAIL_BYTES } = require('./activity-recovery');
const { titleOf } = require('./conversation-store');
const { providerOf } = require('../agents/providers');
const { expireBackground, taskEnds } = require('./claude-events');
const { META_TRIES, META_BYTES, parseMeta } = require('./claude-subagents');
const INTERRUPT_MARKERS = ['[Request interrupted by user', 'Tool permission request failed: AbortError'];
const TITLE_TAIL_BYTES = 256 * 1024;
// Transcript lines with the instruction files a session loaded (at the start, or nested ones as it
// went), a hook run, or a turn's Stop hooks.
// A message another session or a process posted to the session's inbox (local MCP delivery).
const PEER = /"origin":\{"kind":"peer"/;
// A task notification Claude queued: the end of a background command (claude-events.js).
const QUEUED_TASK = /"type":"queue-operation".*<task-notification>/;
const ATTACHMENT = /"attachment":\{"type":"(instructions|nested_memory|hook_[a-z_]+)"|"subtype":"stop_hook_summary"/;
// The longest line read back for when the first tail starts inside it (wholeLine).
const LINE_LIMIT = 8 * 1024 * 1024;

// Whether the session's agent has its conversations follow a transcript, which is read here.
const followsTranscript = (session) => Boolean(providerOf(session.provider).conversations.transcript);

class ClaudeObserver {
  constructor(store, { alive = isAlive, size = fileSize, range = readRange,
    rollouts = new RolloutProgress(), schedule = setInterval, cancel = clearInterval, interval = 2000 } = {}) {
    this.store = store;
    this.rollouts = rollouts;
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
    this.rollouts.clear();
    this.cancel(this.timer);
    this.timer = null;
    this.store.removeListener('observe-claude', this.observe);
    this.store.removeListener('release-claude', this.release);
  }

  // The reads are asynchronous: a WSL transcript is read through the distribution's agent, or
  // through \\wsl.localhost when none runs (wsl-files.js), and either waits for as long as the
  // distribution takes to answer. A poll still going when the next is due is not started again.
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
      const now = this.store.now();
      for (const session of this.store.sessions.values()) {
        if (expireBackground(session, now)) changed.add(session.tabId);
      }
      await this.rollouts.poll(this.store, this.range);
      if (!this.running) return;
      for (const tabId of await this.nameSubagents()) changed.add(tabId);
      if (!this.running) return;
      await Promise.all([...this.store.sessions].map(async ([id, session]) => {
        if (!session.conversation || !followsTranscript(session)) return;
        const title = titleOf(session);
        const work = session.work;
        const turn = session.turnId;
        if (await this.readTranscript(session, { markers: true, id, work, turn }) && this.running &&
          this.store.sessions.get(id) === session && session.work === work && session.turnId === turn) {
          this.store.interrupt(id, session);
          changed.add(session.tabId);
        }
        if (titleOf(session) !== title) changed.add(session.tabId);
      }));
    } finally {
      this.polling = false;
    }
    for (const tabId of changed) this.store.emit('change', tabId);
  }

  // Names running Claude subagents from Claude's own record of each, `subagents/agent-<id>.meta.json`
  // beside the session's transcript (#486), until their description is known. The file is not
  // documented, so it is read best effort: a few tries for each child, a bounded read, and any
  // failure ignored. A child named by its Agent tool result first needs no read. Resolves to the
  // tabs whose rows changed.
  async nameSubagents() {
    const tabs = new Set();
    const reads = [];
    for (const session of this.store.sessions.values()) {
      if (!session.subagents) continue;
      for (const [id, record] of session.subagents) {
        if (record.description || !record.meta || record.end !== null || !session.children?.has(id) || record.metaTries >= META_TRIES) continue;
        record.metaTries++;
        reads.push(this.range(record.meta, 0, META_BYTES).then((content) => {
          if (this.store.nameSubagent(session, id, parseMeta(content))) tabs.add(session.tabId);
        }, () => {})); // Not written yet, or not readable: tried again at the next poll.
      }
    }
    await Promise.all(reads);
    return tabs;
  }

  // Reads what every transcript gained since its last read, and waits for the reads still
  // going, for at most `timeout` ms: quitting calls it, so the last lines before the window
  // closed are counted (harness-record.js), and a WSL distribution that does not answer cannot
  // hold the quit.
  drain(timeout = 2000) {
    const reads = [...this.store.sessions.values()]
      .filter((session) => session.transcript)
      .map((session) => this.readTranscript(session));
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, timeout); });
    return Promise.race([Promise.all(reads), limit]).finally(() => clearTimeout(timer));
  }

  // Reads what the transcript has gained, after any read of it still going. Resolves to whether
  // that has an interruption (with `markers`) while the session is working or waiting.
  // `transcript`: the path to read when the session has already let go of it (release).
  readTranscript(session, options = {}) {
    if (!(options.transcript || session.transcript) || !followsTranscript(session)) return Promise.resolve(false);
    let read = this.reads.get(session);
    if (!read) { read = { offset: null, pending: null, earlierEnd: 0, queue: Promise.resolve(false) }; this.reads.set(session, read); }
    read.queue = read.queue.then(() => this.readMore(session, read, options), () => false);
    read.queue.then(() => this.readEarlierPulls(session, read));
    return read.queue;
  }

  // Offsets count bytes; incomplete lines retain their bytes until the next read, including
  // a UTF-8 character split across writes. The first tail is only a title baseline.
  async readMore(session, read, { markers = false, transcript = session.transcript, id = null, work = null, turn = null }) {
    if (!transcript) return false;
    let size = await this.size(transcript);
    if (size == null || (markers && (!this.running || session.transcript !== transcript))) return false;
    if (read.file !== transcript || size < read.offset) {
      read.file = transcript;
      read.offset = null;
      read.pending = null;
      read.skip = false;
      read.earlierEnd = 0;
    }
    if (read.offset === null && size === 0) read.offset = 0;
    const first = read.offset === null;
    const start = first ? Math.max(0, size - TITLE_TAIL_BYTES) : read.offset;
    if (size <= start) return false;
    // Poll in bounded chunks. A release or quit still flushes the outstanding tail.
    if (markers) size = Math.min(size, start + TITLE_TAIL_BYTES);
    let chunk;
    try { chunk = await this.range(transcript, start, size); }
    catch { return false; } // A disappearing or temporarily unreadable file is retried.
    if (chunk.length !== size - start) return false;
    read.offset = size;
    if (read.skip) {
      const cut = chunk.indexOf(10);
      if (cut < 0) return false;
      chunk = chunk.subarray(cut + 1);
      read.skip = false;
    }
    if (read.pending) chunk = Buffer.concat([read.pending, chunk]);
    const end = chunk.lastIndexOf(0x0a) + 1;
    read.skip = chunk.length - end > LINE_LIMIT || (first && start > 0 && !end);
    read.pending = read.skip || end === chunk.length ? null : Buffer.from(chunk.subarray(end));
    let text = chunk.subarray(0, end).toString('utf8');
    const records = [];
    const attachments = [];
    const peers = [];
    const ended = [];
    if (first && start > 0) {
      // The tail starts inside a line. An attachment that lists the instruction files holds their
      // contents, so it can be longer than the tail: the cut line is read whole, once.
      const cut = chunk.indexOf(0x0a);
      read.earlierEnd = start + cut + 1;
      text = text.slice(text.indexOf('\n') + 1);
      if (cut >= 0) {
        const line = await this.wholeLine(transcript, start, start + cut);
        if (line && ATTACHMENT.test(line)) {
          try { attachments.push(JSON.parse(line)); } catch { /* A malformed record is ignored. */ }
        }
      }
    }
    for (const line of text.split('\n')) {
      if (PEER.test(line)) {
        try { peers.push(JSON.parse(line)); } catch { /* A partial or malformed record is ignored. */ }
        continue;
      }
      if (QUEUED_TASK.test(line)) {
        try {
          const record = JSON.parse(line);
          if (record?.type === 'queue-operation') ended.push(...taskEnds(record.content));
        } catch { /* A partial or malformed record is ignored. */ }
        continue;
      }
      // The instruction files loaded and the hooks run go to the harness record (harness-record.js).
      const attachment = ATTACHMENT.test(line);
      if (!attachment && !/"type":"(ai-title|custom-title|last-prompt|pr-link)"/.test(line)) continue;
      try { (attachment ? attachments : records).push(JSON.parse(line)); } catch { /* A partial or malformed record is ignored. */ }
    }
    this.store.updateTranscript(session, records);
    this.store.endTasks(session, ended);
    if (attachments.length) this.store.emit('transcript-attachments', session, attachments);
    if (peers.length) this.store.emit('transcript-peer', session, peers);
    if (first || !markers || !work || session.work !== work || session.turnId !== turn ||
      !this.running || this.store.sessions.get(id) !== session || session.transcript !== transcript) return false;
    // Reuse the title reader's bytes. No new path, WSL probe or child lookup.
    const now = this.store.now();
    let from = Math.max(0, end - TAIL_BYTES);
    if (from > 0 && chunk[from - 1] !== 10) from = chunk.indexOf(10, from) + 1;
    // An explicit interruption is significant even before the progress window.
    if (from && INTERRUPT_MARKERS.some((marker) => text.includes(marker))) from = 0;
    const tail = chunk.subarray(from, end).toString('utf8');
    for (const line of tail.split('\n')) {
      if (!line) continue;
      if (INTERRUPT_MARKERS.some((marker) => line.startsWith(marker))) return true;
      try {
        const record = JSON.parse(line);
        if (record?.sessionId && record.sessionId !== id) continue;
        if (record?.promptId && record.promptId !== turn) continue;
        if (record?.type === 'user' && !record.agentId && !record.isSidechain && interrupted(record)) return true;
        claudeProgress(session, id, record, now);
      } catch { /* Ignore incomplete and unknown records. */ }
    }
    return false;
  }

  // The pull requests linked before the first tail, read once and beside the queue: a transcript can
  // be over 100 MB, and the reads that follow a turn must not wait for it. One that failed, or that
  // the end of the session cut short, starts over with a later read of the transcript.
  async readEarlierPulls(session, read) {
    const { file, earlierEnd } = read;
    const wanted = () => session.transcript === file && read.file === file && read.earlierEnd === earlierEnd;
    if (!earlierEnd || read.searching || !wanted()) return;
    read.searching = true;
    try {
      const found = await providerOf(session.provider).conversations.transcript.earlierPulls(this.range, file, earlierEnd, wanted);
      if (!wanted()) return;
      read.earlierEnd = 0;
      this.store.linked(session, found, { earlier: true });
    } catch {
      // Not readable now.
    } finally {
      read.searching = false;
    }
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

function interrupted(record) {
  const content = record.message?.content;
  const values = Array.isArray(content) ? content.map((part) => part?.text || part?.content) : [content, record.text];
  return values.some((value) => typeof value === 'string' && INTERRUPT_MARKERS.some((marker) => value.startsWith(marker)));
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

// A transcript's size, or null when it cannot be seen now. 0 without a transcript yet.
async function fileSize(file) {
  try { return file ? (await fileStat(file)).size : 0; } catch { return null; }
}
module.exports = { ClaudeObserver, TITLE_TAIL_BYTES };
