// @ts-check
'use strict';

// Spike: starts the Rust core (native/core) and speaks its line protocol, and builds the proxy
// variables that point a tab's code-server at its scope. Nothing uses this unless the
// development switch in main.js (WORKTABS_CORE_SPIKE=1) is on, so default behavior is unchanged.

const childProcess = require('child_process');
const { EventEmitter } = require('events');
const readline = require('readline');

const REQUEST_TIMEOUT = 10_000;

class CoreProcess extends EventEmitter {
  /**
   * @param {{ exe: string, spawn?: typeof childProcess.spawn }} options
   */
  constructor({ exe, spawn = childProcess.spawn }) {
    super();
    this.exe = exe;
    this.spawnFn = spawn;
    /** @type {import('child_process').ChildProcess | null} */
    this.child = null;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
  }

  start() {
    if (this.child) return;
    // The core exits when its stdin closes, so it never outlives the app.
    const child = this.spawnFn(this.exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child = child;
    if (!child.stdout) throw new Error('the core has no stdout');
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    // A core that exits while a request is being written fails the write with EPIPE on stdin,
    // apart from the exit event. Unhandled, that would be an uncaught exception in the app.
    child.stdin?.on('error', (error) => this.fail(error));
    child.on('exit', (code) => {
      this.child = null;
      this.fail(new Error(`the core exited (${code})`));
      this.emit('exit', code);
    });
    child.on('error', (error) => {
      this.child = null;
      this.fail(error);
      this.emit('exit', null);
    });
  }

  /** @param {string} line */
  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && typeof message.event === 'string') {
      this.emit('event', message);
      return;
    }
    const waiting = this.pending.get(message?.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.ok) waiting.resolve(message);
    else waiting.reject(new Error(String(message.error || 'the core refused the request')));
  }

  /** @param {Error} error */
  fail(error) {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    this.pending.clear();
  }

  /**
   * @param {string} op
   * @param {Record<string, any>} [fields]
   * @returns {Promise<any>}
   */
  request(op, fields = {}) {
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`the core did not answer ${op}`));
      }, REQUEST_TIMEOUT);
      this.pending.set(id, { resolve, reject, timer });
      this.child?.stdin?.write(`${JSON.stringify({ ...fields, id, op })}\n`);
    });
  }

  stop() {
    this.child?.stdin?.end();
  }
}

/**
 * The user's own proxy, which the scope is chained through so their egress path (wslproxy, an
 * office proxy) stays as it was. Only http:// proxies can be chained.
 * @param {Record<string, string | undefined>} env
 */
function upstreamProxy(env) {
  const value = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '';
  return /^http:\/\//i.test(value) ? value : null;
}

/**
 * The proxy variables for one scope. The token rides in the URL as the proxy credential, and
 * local addresses stay direct: the tab's own editor, hooks and local services never go through
 * the proxy. The user's NO_PROXY entries are kept.
 * @param {{ port: number, token: string, env?: Record<string, string | undefined>, local?: string[] }} options
 */
function proxyEnv({ port, token, env = process.env, local = [] }) {
  const http = `http://wt:${token}@127.0.0.1:${port}`;
  const socks = `socks5h://wt:${token}@127.0.0.1:${port}`;
  const own = (env.NO_PROXY || env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
  const noProxy = [...new Set(['localhost', '127.0.0.1', '::1', ...local, ...own])].join(',');
  return {
    HTTP_PROXY: http, HTTPS_PROXY: http, ALL_PROXY: socks,
    http_proxy: http, https_proxy: http, all_proxy: socks,
    NO_PROXY: noProxy, no_proxy: noProxy,
  };
}

module.exports = { CoreProcess, proxyEnv, upstreamProxy };
