const { t } = require('../../i18n');
const { usageWindow, freshUsage } = require('../usage');

// Keep only quota fields. agy also returns a conversation ID and a free-form response.
function quotas(message) {
  if (message?.status !== 'SUCCESS' || message.command?.name !== 'usage') return [];
  const groups = message.command.data?.groups;
  if (!Array.isArray(groups)) return [];
  const windows = [];
  for (const group of groups) {
    if (!Array.isArray(group?.buckets) || typeof group.name !== 'string') continue;
    for (const item of group.buckets) {
      const remaining = item?.remaining_fraction;
      const reset = typeof item?.reset_time === 'string' ? Date.parse(item.reset_time) : NaN;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1 || !Number.isFinite(reset) ||
          typeof item.window !== 'string' || !item.window) continue;
      const bucket = group.name.slice(0, 80);
      const period = item.window.slice(0, 40);
      const key = JSON.stringify([bucket, period, typeof item.id === 'string' ? item.id.slice(0, 80) : '']);
      windows.push({ key, bucket, period, resetsAt: reset / 1000, utilization: 1 - remaining });
    }
  }
  return windows;
}

class QuotaTracker {
  windows = [];
  at = 0;
  failed = false;

  readStarted() {
    this.failed = false;
    return (snapshot, now) => {
      this.at = now;
      this.windows = snapshot.filter(w => w.resetsAt * 1000 > now);
      return { outcome: 'success', category: this.windows.length ? '' : 'no-windows' };
    };
  }

  readFailed() {
    // The user may have signed out or switched accounts since the last read.
    this.windows = [];
    this.failed = true;
  }

  providerView(now = Date.now()) {
    const windows = this.windows.filter(w => w.resetsAt * 1000 > now).map(w => {
      const { key, bucket, period } = w;
      const label = period === 'weekly' ? t('Week') : period === 'five_hour' ? t('5 hours') : period;
      const minutes = period === 'weekly' ? 7 * 24 * 60 : period === 'five_hour' ? 5 * 60 : period === 'daily' ? 24 * 60 : 0;
      const view = usageWindow({ key, label, name: [bucket, label].join(' '), minutes }, { ...w, at: this.at }, now);
      return freshUsage({ ...view, bucket }, this.at, now);
    });
    return { windows, status: windows.length ? '' : this.failed || this.at ? t('Usage unavailable') : t('Waiting for refresh') };
  }

  unpolledView() { return null; }
}

module.exports = {
  label: () => 'Antigravity',
  tracker: () => new QuotaTracker(),
  args: ['usage', '--json'],
  converse({ finish }) {
    return {
      start() {},
      receive(message) {
        const windows = quotas(message);
        if (!windows.length) return finish('quota-read');
        finish(null, windows);
      },
    };
  },
};
