'use strict';

// A stand-in for the Rust core process (native/core) for the tests of core-process.js and
// core-service.js: answers each request line as `answer` says, and can push events.

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

/**
 * @param {(request: any) => any} answer the reply's fields; undefined for the default answer
 *   (hello and openScope succeed), null for no reply at all
 * @param {{ version?: number }} [options]
 */
function fakeCore(answer, { version = 2 } = {}) {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = false;
  child.requests = [];
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit('exit', null));
  };
  let ports = 4100;
  let buffer = '';
  child.stdin.on('data', (/** @type {Buffer} */ chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const request = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      child.requests.push(request);
      let reply = answer(request);
      if (reply === undefined) {
        reply = request.op === 'hello' ? { ok: true, version, capabilities: ['connect'] }
          : request.op === 'openScope' ? { ok: true, port: request.port || ports++ } : { ok: true };
      }
      if (reply) child.stdout.write(`${JSON.stringify({ id: request.id, ...reply })}\n`);
    }
  });
  // stdin closing is how the app stops the core.
  child.stdin.on('finish', () => setImmediate(() => child.emit('exit', 0)));
  return child;
}

module.exports = { fakeCore };
