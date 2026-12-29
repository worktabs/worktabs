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

// Retain a bounded tail of UTF-8 bytes. Copy each chunk once, even when
// commands produce many short writes while there is no client.
class TerminalHistory {
  buffer = Buffer.alloc(HISTORY);
  end = 0;
  size = 0;

  append(text) {
    const chunk = Buffer.from(text).subarray(-HISTORY);
    const first = chunk.copy(this.buffer, this.end);
    if (first < chunk.length) chunk.copy(this.buffer, 0, first);
    this.end = (this.end + chunk.length) % HISTORY;
    this.size = Math.min(HISTORY, this.size + chunk.length);
  }

  replay() {
    const tail = this.buffer.subarray(0, this.end);
    const bytes = this.size < HISTORY ? tail : Buffer.concat([this.buffer.subarray(this.end), tail]);
    return stripVTControlCharacters(bytes.toString());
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

  start(socket, node) {
    const file = socket + '.pty';
    const token = crypto.randomBytes(32).toString('hex');
    const listener = net.createServer(client => {
      client.on('error', () => client.destroy());
      client.setTimeout(5000, () => client.destroy());
      const lines = readline.createInterface({ input: client });
      lines.on('error', () => client.destroy());
      lines.on('line', line => {
        try {
          if (client.destroyed || this.listener !== listener || line.length > 1024 * 1024) return client.destroy();
          const message = JSON.parse(line);
          if (client !== this.client) {
            if (message.token !== token) return client.destroy();
            this.client?.destroy();
            this.client = client;
            client.setTimeout(0);
            this.visible = new Set();
            this.send({ restore: [...this.jobs.keys()] });
            return;
          }
          this.handle(node, message);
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
    if (this.client.writableLength > 4 * 1024 * 1024) this.client.destroy();
    else this.client.write(JSON.stringify(message) + '\n');
  }

  handle(node, { op, id, columns, rows, data }) {
    if (typeof id !== 'string' || !id || id.length > 64) return;
    const cols = dimension(columns, 80);
    rows = dimension(rows, 24);
    let job = this.jobs.get(id);
    if (op === 'create' && !job) {
      if (this.jobs.size >= 32) return this.send({ id, closed: true, failed: true });
      let shell;
      try {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          !key.startsWith('WORKTABS_') && key !== 'PASSWORD' && key !== 'HASHED_PASSWORD'));
        shell = this.spawn(node, { cwd: this.folder, cols, rows, name: 'xterm-256color', env });
      } catch {
        return this.send({ id, closed: true, failed: true });
      }
      job = { shell, history: new TerminalHistory() };
      this.jobs.set(id, job);
      shell.onData(text => {
        job.history.append(text);
        if (this.jobs.get(id) === job && this.visible.has(id)) this.send({ id, data: text });
      });
      shell.onExit(() => {
        if (this.jobs.get(id) !== job) return;
        this.forget(id);
      });
    }
    if (!job || job.stopping) return this.send({ id, closed: true });
    if (op === 'attach' || op === 'create') {
      this.visible.add(id);
      // Replay plain text. Replaying a terminal query could send a second
      // response to the program currently reading from the PTY.
      this.send({ id, data: job.history.replay() });
    }
    if (!this.visible.has(id)) return;
    if (op === 'resize' || op === 'attach') job.shell.resize(cols, rows);
    else if (op === 'input' && typeof data === 'string') job.shell.write(data);
    else if (op === 'kill') void this.kill(id, job);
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
