// Keep scheduling and replay independent of Electron so races can be checked with real trackers.
const { REFRESH_EVERY, readUsage } = require('./usage-refresh');

const FAILURE_CATEGORIES = new Set(['timeout', 'cancelled', 'resolution', 'process', 'initialization', 'account-read', 'quota-read']);
const CATEGORIES = new Set([...FAILURE_CATEGORIES, '', 'read-failed', 'account-changing', 'read-in-progress', 'empty-quota', 'missing-quota', 'spend-only', 'no-windows',
  'identity-unavailable', 'invalid-event', 'out-of-order', 'account-boundary', 'identity-pending', 'account-mode', 'identity-mismatch', 'superseded']);

/**
 * @typedef {object} UsagePollingOptions
 * @property {Record<string, import('./providers').UsageTrackerRules>} trackers The default
 *   sign-ins' trackers, by agent id (usageTrackers).
 * @property {() => string[]} enabled
 * @property {() => object} options Extra options for each read (extensionsDir, cwd).
 * @property {() => void} changed
 * @property {(record: object) => void} [log]
 * @property {typeof readUsage} [read]
 * @property {() => number} [now]
 */

class UsagePolling {
  /** @param {UsagePollingOptions} options */
  constructor({ trackers, enabled, options, changed, log = () => {}, read = readUsage, now = Date.now }) {
    this.trackers = trackers;
    this.enabled = enabled;
    this.options = options;
    this.changed = changed;
    this.log = log;
    this.read = read;
    this.now = now;
    this.reads = new Map();
    this.pending = new Set();
    this.stopped = false;
    this.nextAt = now() + REFRESH_EVERY;
  }

  record(provider, attemptAt, result) {
    const completedAt = this.now();
    // Only fixed categories, counters and times belong here, never an error message,
    // account identity, quota payload, CLI output or path.
    try {
      this.log({ provider, attemptAt, completedAt, durationMs: completedAt - attemptAt,
        outcome: result.outcome, category: CATEGORIES.has(result.category) ? result.category : 'read-failed',
        acceptedAccount: result.acceptedAccount ?? 0, acceptedQuota: result.acceptedQuota ?? 0, rejectedEvents: result.rejectedEvents ?? 0,
        nextAt: this.nextAt, lastReceivedAt: this.trackers[provider].lastReceivedAt?.() ?? null });
    } catch { /* A diagnostic write must not stop the next refresh. */ }
  }

  refreshAll() {
    this.nextAt = this.now() + REFRESH_EVERY;
    for (const tracker of Object.values(this.trackers)) tracker.rescheduled?.(this.nextAt);
    for (const agent of this.enabled()) this.refresh(agent);
  }

  async refresh(agent) {
    // An agent without a tracker has no usage limits to read.
    if (this.stopped || !this.enabled().includes(agent) || !Object.hasOwn(this.trackers, agent)) return;
    const tracker = this.trackers[agent];
    const blocked = tracker.readBlocked?.();
    if (blocked) {
      this.record(agent, this.now(), { outcome: 'skipped', category: blocked });
      return;
    }
    if (this.reads.has(agent)) {
      this.pending.add(agent);
      this.record(agent, this.now(), { outcome: 'queued', category: 'read-in-progress' });
      return;
    }
    const controller = new AbortController();
    this.reads.set(agent, controller);
    const at = this.now();
    const take = tracker.readStarted(at, this.nextAt);
    this.record(agent, at, { outcome: 'started', category: '' });
    this.changed();
    let result;
    try {
      const snapshot = await this.read(agent, { ...this.options(), signal: controller.signal });
      result = this.stopped || !this.enabled().includes(agent) ? { outcome: 'cancelled', category: 'cancelled' } : take(snapshot, this.now());
    } catch (error) {
      result = { outcome: 'failed', category: FAILURE_CATEGORIES.has(error?.category) ? error.category : 'read-failed' };
      if (this.stopped) result.outcome = 'cancelled';
      tracker.readFailed?.(at);
    } finally {
      tracker.readFinished?.(result, at, this.now(), this.nextAt);
      this.record(agent, at, result);
      this.reads.delete(agent);
      if (!this.stopped) this.changed();
      if (this.pending.delete(agent)) this.refresh(agent);
    }
  }

  stop() {
    this.stopped = true;
    this.pending.clear();
    for (const controller of this.reads.values()) controller.abort();
  }
}

module.exports = { UsagePolling };
