// Loaded by the SSH supervisor on the Linux host. A terminal belongs to the
// tab and profile. Its display belongs to one short-lived extension host.
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { stripVTControlCharacters } = require('node:util');

const HISTORY = 256 * 1024;
const dimension = (n, fallback) => Number.isInteger(n) && n > 0 && n <= 4096 ? n : fallback;

// As jsonLine in util.js: readline would end a line at a raw U+2028 or U+2029.
function jsonLine(message) {
  return `${JSON.stringify(message).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'))}\n`;
}

// Retain a bounded tail of UTF-8 bytes. Copy each chunk once, even when
// commands produce many short writes while there is no client.
class TerminalHistory {
  buffer = Buffer.alloc(HISTORY);
  end = 0;
  total = 0;

  append(text) {
    const data = Buffer.from(text);
    this.total += data.length;
    const chunk = data.subarray(-HISTORY);
    const first = chunk.copy(this.buffer, this.end);
    if (first < chunk.length) chunk.copy(this.buffer, 0, first);
    this.end = (this.end + chunk.length) % HISTORY;
  }

  replay(offset) {
    const tail = this.buffer.subarray(0, this.end);
    const bytes = this.total < HISTORY ? tail : Buffer.concat([this.buffer.subarray(this.end), tail]);
    return stripVTControlCharacters(bytes.subarray(Math.max(0, bytes.length - (this.total - offset))).toString());
  }
}

// The helper cannot supply an executable, cwd or environment. In particular,
// do not pass the editor password or the private socket token to the shell.
function spawnShell(node, options) {
  const pty = require(path.join(path.dirname(node), 'vscode', 'node_modules', 'node-pty'));
  return pty.spawn(os.userInfo().shell || '/bin/sh', [], options);
}

class SshTerminals {
  constructor(folder, dir, killTree, spawn = spawnShell, onEmpty = () => {}) {
    this.onEmpty = onEmpty;
    this.folder = folder;
    this.dir = dir;
    this.killTree = killTree;
    this.spawn = spawn;
    this.jobs = new Map();
  }

  check(folder, dir) {
    if (this.stopping) throw new Error('SSH terminals are stopping');
    if (this.folder !== folder || this.dir !== dir) throw new Error('SSH terminals belong to another folder or profile');
  }

  start(socket, node, loginEnv = process.env) {
    const file = socket + '.pty';
    const token = crypto.randomBytes(32).toString('hex');
    const listener = net.createServer(async client => {
      client.on('error', () => client.destroy());
      const env = await loginEnv;
      if (client.destroyed || this.listener !== listener) return client.destroy();
      client.setTimeout(5000, () => client.destroy());
      const lines = readline.createInterface({ input: client });
      lines.on('error', () => client.destroy());
      lines.on('line', line => {
        try {
          if (client.destroyed || this.listener !== listener || line.length > 1024 * 1024) return client.destroy();
          const message = JSON.parse(line);
          if (client !== this.client) {
            if (message.token !== token) return client.destroy();
            // The helper chooses a lease before sending its first hello so
            // even a lost acknowledgement can be retried without stealing
            // the socket from a newer extension host.
            if (message.resume && this.lease && message.resume !== this.lease) {
              return client.end(JSON.stringify({ replaced: true }) + '\n');
            }
            this.lease = message.resume || message.lease || crypto.randomUUID();
            this.client?.destroy();
            this.client = client;
            client.setTimeout(0);
            this.visible = new Map();
            this.send({ lease: this.lease, restore: [...this.jobs.keys()] });
            client.on('drain', () => {
              if (client !== this.client) return;
              for (const id of [...this.visible.keys()]) {
                if (client.writableNeedDrain) break;
                this.flush(id);
              }
            });
            return;
          }
          this.handle(node, env, message);
        } catch {
          client.destroy();
        }
      });
      client.on('close', () => {
        if (client === this.client) this.client = null;
      });
    });
    this.listener = listener;
    listener.on('error', () => listener.close());
    listener.listen(file);
    return { WORKTABS_TERMINAL_SOCKET: file, WORKTABS_TERMINAL_TOKEN: token };
  }

  send(message) {
    if (!this.client || this.client.destroyed) return;
    this.client.write(jsonLine(message));
  }

  // Once the stream fills, coalesce further writes in each job's bounded
  // history. Drain resumes from the last queued byte without stalling the shell.
  flush(id, text) {
    const job = this.jobs.get(id);
    if (!job || !this.visible.has(id) || !this.client || this.client.writableNeedDrain) return;
    const offset = this.visible.get(id);
    const end = job.history.total;
    if (offset === end) return;
    const live = text && offset === end - Buffer.byteLength(text);
    this.send({ id, offset: end, data: live ? text : job.history.replay(offset ?? 0) });
    // Give other shells priority when the next drain fires.
    this.visible.delete(id);
    this.visible.set(id, end);
  }

  handle(node, loginEnv, { op, id, columns, rows, data, offset }) {
    if (typeof id !== 'string' || !id || id.length > 64) return;
    const cols = dimension(columns, 80);
    rows = dimension(rows, 24);
    let job = this.jobs.get(id);
    if (op === 'create' && !job) {
      if (this.jobs.size >= 32) return this.send({ id, closed: true, failed: true });
      let shell;
      try {
        const env = Object.fromEntries(Object.entries(loginEnv).filter(([key]) =>
          !key.startsWith('WORKTABS_') && key !== 'PASSWORD' && key !== 'HASHED_PASSWORD'));
        shell = this.spawn(node, { cwd: this.folder, cols, rows, name: 'xterm-256color', env });
      } catch {
        return this.send({ id, closed: true, failed: true });
      }
      job = { shell, history: new TerminalHistory() };
      this.jobs.set(id, job);
      shell.onData(text => {
        job.history.append(text);
        if (this.jobs.get(id) === job) this.flush(id, text);
      });
      shell.onExit(() => {
        if (this.jobs.get(id) !== job) return;
        this.forget(id);
      });
    }
    if (!job || job.stopping) return this.send({ id, closed: true });
    if (op === 'attach' || op === 'create') {
      this.visible.set(id, Number.isSafeInteger(offset) && offset >= 0 && offset <= job.history.total ? offset : null);
      // Replay plain text. Replaying a terminal query could send a second
      // response to the program currently reading from the PTY.
      this.flush(id);
    }
    if (op === 'kill') {
      void this.kill(id, job);
      return;
    }
    if (!this.visible.has(id)) return;
    if (op === 'resize' || op === 'attach') job.shell.resize(cols, rows);
    else if (op === 'input' && typeof data === 'string') job.shell.write(data);
  }

  async kill(id, job) {
    job.stopping ||= this.killTree(job.shell.pid);
    await job.stopping;
    if (this.jobs.get(id) === job) this.forget(id);
  }

  forget(id) {
    this.jobs.delete(id);
    this.visible.delete(id);
    this.send({ id, closed: true });
    if (!this.jobs.size && !this.listener) this.onEmpty();
  }

  detach() {
    this.listener?.close();
    this.listener = null;
    this.client?.destroy();
    this.client = null;
  }

  async stop() {
    this.stopping = true;
    this.detach();
    await Promise.all([...this.jobs].map(([id, job]) => this.kill(id, job)));
  }
}

module.exports = { SshTerminals };
