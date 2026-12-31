// @ts-check
'use strict';

// One run of the Rust core (native/core): starts the process and speaks its line protocol. The
// core answers each request by its id and sends events in between (docs/outbound.md#the-core).
// Restarting it after an exit is core-service.js's job; this object ends with its process.
// Testable without Electron: the spawn function is passed in.

const childProcess = require('child_process');
const { EventEmitter } = require('events');
const readline = require('readline');

// The protocol version this app speaks. A core that answers hello with another one is not used.
const PROTOCOL_VERSION = 5;
const REQUEST_TIMEOUT = 10_000;

/** An answer the core refused, with its stable code (`port-in-use`, `bad-token`, ...). */
class CoreError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

class CoreProcess extends EventEmitter {
  /**
   * @param {{ exe: string, spawn?: typeof childProcess.spawn, timeout?: number }} options
   */
  constructor({ exe, spawn = childProcess.spawn, timeout = REQUEST_TIMEOUT }) {
    super();
    this.exe = exe;
    this.spawnFn = spawn;
    this.timeout = timeout;
    /** @type {import('child_process').ChildProcess | null} */
    this.child = null;
    this.exited = false;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout, onEvent?: (event: string) => void }>} */
    this.pending = new Map();
  }

  /**
   * Starts the process and checks that it speaks this app's protocol.
   * @returns {Promise<{ version: number, capabilities: string[] }>}
   */
  async start() {
    // The core exits when its stdin closes, so it never outlives the app.
    const child = this.spawnFn(this.exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child = child;
    if (!child.stdout) throw new Error('the core has no stdout');
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    // A core that exits while a request is being written fails the write with EPIPE on stdin,
    // apart from the exit event. Unhandled, that would be an uncaught exception in the app.
    child.stdin?.on('error', (error) => this.fail(error));
    child.on('exit', (code) => this.ended(new Error(`the core exited (${code})`), code));
    child.on('error', (error) => this.ended(error, null));
    const hello = await this.request('hello');
    if (hello.version !== PROTOCOL_VERSION) {
      this.kill();
      throw new Error(`the core speaks protocol ${hello.version}, not ${PROTOCOL_VERSION}`);
    }
    return { version: hello.version, capabilities: Array.isArray(hello.capabilities) ? hello.capabilities : [] };
  }

  /**
   * @param {Error} error
   * @param {number | null} code
   */
  ended(error, code) {
    if (this.exited) return;
    this.exited = true;
    this.child = null;
    this.fail(error);
    this.emit('exit', code);
  }

  /** @param {string} line */
  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (typeof message.event === 'string') {
      this.pending.get(message.id)?.onEvent?.(message.event);
      this.emit('event', message);
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.ok) waiting.resolve(message);
    else waiting.reject(new CoreError(String(message.error || 'the core refused the request'), String(message.code || 'refused')));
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
   * @param {(event: string) => void} [onEvent] Only events for this request while it is pending.
   * @returns {Promise<any>}
   */
  request(op, fields = {}, onEvent) {
    if (!this.child) return Promise.reject(new Error('the core is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`the core did not answer ${op}`));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer, onEvent });
      this.child?.stdin?.write(`${JSON.stringify({ ...fields, id, op })}\n`);
    });
  }

  /** Lets the core exit by itself: it closes every listener and connection when stdin ends. */
  stop() {
    this.child?.stdin?.end();
  }

  kill() {
    this.child?.kill();
  }
}

module.exports = { CoreError, CoreProcess, PROTOCOL_VERSION };
