const { Worker } = require('node:worker_threads');

/** @param {string} home @param {number} since @param {AbortSignal} signal
 * @returns {Promise<{ calls: import('../../usage/usage-logs').Call[], failed: string[] }>} */
function readHistory(home, since, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(require.resolve('./history-worker'), { workerData: { home, since } });
    function stop() {
      void worker.terminate();
      reject(signal.reason);
    }
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      reject(new Error('Antigravity history reader exited before returning counts'));
    });
  });
}

module.exports = { readHistory };
