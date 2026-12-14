// Tabs can be opened before shared downloads and extension installation finish.
class StartupGate {
  constructor() {
    this.status = 'pending';
    /** @type {Promise<void>} */
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // Startup may fail without a tab waiting to display the error.
    this.promise.catch(() => {});
  }

  wait() { return this.promise; }

  complete() {
    if (this.status !== 'pending') return;
    this.status = 'ready';
    this.resolve();
  }

  // Only a failed extension setup supplies a retry. Keep earlier waiters rejected,
  // and let future tab starts through only after every prerequisite passes again.
  async retryAfterRepair() {
    if (!this.retry) return false;
    try {
      await this.retry();
    } catch (error) {
      this.promise = Promise.reject(error);
      this.promise.catch(() => {});
      throw error;
    }
    this.retry = null;
    this.status = 'ready';
    this.promise = Promise.resolve();
    return true;
  }

  /** @param {Error} error @param {null | (() => Promise<void>)} [retry] */
  fail(error, retry = null) {
    if (this.status !== 'pending') return;
    this.status = 'failed';
    this.retry = retry;
    this.reject(error);
  }
}

module.exports = { StartupGate };
