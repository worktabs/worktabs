// One editor owns this listener and its app-server. A VS Code extension host
// can disappear while a turn is running. Only its WebSocket should close.
const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');
const { promisify } = require('node:util');

class SshCodex {
  constructor({ binary, folder, socket, env, killTree }) {
    this.binary = binary;
    this.folder = folder;
    this.file = socket + '.codex';
    this.env = env;
    this.killTree = killTree;
  }

  start() {
    const token = crypto.randomBytes(32).toString('hex');
    const listener = http.createServer(async (request, reply) => {
      if (request.method !== 'POST' || request.url !== '/' || request.headers['x-wrapper-token'] !== token) {
        return reply.writeHead(404).end();
      }
      try {
        let body = '';
        request.setEncoding('utf8');
        for await (const text of request) {
          body += text;
          if (body.length > 16384) throw new Error('Invalid Codex launch');
        }
        const { binary, args } = JSON.parse(body);
        if (binary !== this.binary || !validArgs(args) || this.stopping) throw new Error('Invalid Codex launch');
        const key = JSON.stringify(args);
        if (this.launch && this.launch.key !== key) throw new Error('Codex launch changed');
        this.launch ||= { key, ready: this.open(args) };
        const file = await this.launch.ready;
        if (this.stopping) throw new Error('Editor stopped');
        if (file) reply.end(file);
        else reply.writeHead(204).end();
      } catch {
        // Never return argv, paths or environment details from startup failures.
        reply.writeHead(503).end();
      }
    });
    this.listener = listener;
    listener.on('error', () => listener.close());
    listener.listen(this.file);
    return { WORKTABS_CODEX_SOCKET: this.file, WORKTABS_CODEX_TOKEN: token };
  }

  async open(args) {
    const env = Object.fromEntries(Object.entries(await this.env).filter(([key]) =>
      !key.startsWith('WORKTABS_') && key !== 'HASHED_PASSWORD' && key !== 'PASSWORD'));
    if (this.stopping) throw new Error('Editor stopped');
    // Use the selected extension's bundled CLI. Older versions only offer
    // stdio. Once startup is attempted, never fall back to another server.
    const options = { cwd: this.folder, env };
    const { stdout } = await promisify(execFile)(this.binary, ['app-server', '--help'], { ...options, timeout: 5000 });
    if (!stdout.includes('unix://')) return null;
    if (this.stopping) throw new Error('Editor stopped');
    const file = this.file + '.' + crypto.randomBytes(6).toString('hex');
    const child = spawn(this.binary, [...args, '--listen', 'unix://' + file], {
      ...options, detached: true, stdio: 'ignore',
    });
    this.child = child;
    const closed = once(child, 'close');
    this.closed = closed.catch(() => {});
    child.once('close', () => {
      if (this.child !== child) return;
      this.child = null;
      this.launch = null;
      fs.unlink(file, () => {});
    });
    for (let i = 0; i < 200 && !this.stopping && this.child === child; i++) {
      if (fs.statSync(file, { throwIfNoEntry: false })?.isSocket()) return file;
      await sleep(25);
    }
    throw new Error('Could not start Codex');
  }

  async stop() {
    if (this.stopping) return this.stopping;
    this.listener.close();
    this.listener.closeAllConnections();
    const child = this.child;
    this.stopping = (async () => {
      if (!child?.pid) return;
      await this.killTree(child.pid);
      await this.closed;
    })();
    return this.stopping;
  }
}

// Only the extension's stdio app-server invocation can opt in. Other
// subcommands, including daemon control, must never start a server here.
function validArgs(args) {
  if (!Array.isArray(args)) return false;
  let i = 0;
  while (args[i] === '-c' && typeof args[i + 1] === 'string' && /^features\.[a-z_]+=(true|false)$/.test(args[i + 1])) i += 2;
  return args[i] === 'app-server' && args.slice(i + 1).every(arg => arg === '--analytics-default-enabled');
}

module.exports = { SshCodex };
