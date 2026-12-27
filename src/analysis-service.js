// @ts-check
'use strict';

// A separate invocation of worktabs-core keeps a long file scan off the proxy's request queue.
// Only the main process chooses files. Nothing on a page can submit an analysis request.
const { spawn } = require('node:child_process');
const { CoreProcess, CoreError } = require('./network/core-process');

/**
 * @typedef {(op: 'hosts' | 'history' | 'usage', fields: Record<string, unknown>, signal?: AbortSignal, onRange?: () => void) => Promise<any>} Analyze
 */

/** @param {{ exe: string, idleMs?: number, timeout?: number }} options */
function createAnalysisService({ exe, idleMs = 15000, timeout = 30000 }) {
  /** @type {InstanceType<typeof CoreProcess> | null} */
  let current = null;
  let stopped = false;
  let retryAt = 0;
  let idle;
  let tail = Promise.resolve();

  function release() {
    clearTimeout(idle);
    current?.kill();
    current = null;
  }

  /** @type {Analyze} */
  async function run(op, fields, signal, onRange) {
    signal?.throwIfAborted();
    if (stopped || Date.now() < retryAt) throw new Error('analysis unavailable');
    clearTimeout(idle);
    signal?.addEventListener('abort', release, { once: true });
    try {
      if (!current || current.exited) {
        current = new CoreProcess({
          exe, timeout,
          spawn: /** @type {typeof spawn} */ ((file, _args, options) => spawn(file, ['--analyze'], options)),
        });
        const hello = await current.start();
        signal?.throwIfAborted();
        if (!hello.capabilities.includes('analysis-v1')) throw new Error('incompatible analysis worker');
      }
      const { result } = await current.request(op, fields, (event) => {
        if (event === 'usageRange' && !signal?.aborted) onRange?.();
      });
      return result;
    } catch (error) {
      // A file the worker declined can still be read by the original reader. A missing build
      // or a stuck process should not cost a spawn or timeout for every file in a scan.
      if (!signal?.aborted && !(error instanceof CoreError)) {
        release();
        retryAt = Date.now() + 60000;
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', release);
      if (current) idle = setTimeout(release, idleMs).unref();
    }
  }

  // Start the request timeout only when the previous file is done.
  /** @type {Analyze} */
  function analyze(op, fields, signal, onRange) {
    const result = tail.then(() => run(op, fields, signal, onRange));
    tail = result.then(() => {}, () => {});
    return result;
  }

  return {
    analyze,
    isRunning: () => !!current && !current.exited,
    stop() { stopped = true; release(); },
  };
}

module.exports = { createAnalysisService };
