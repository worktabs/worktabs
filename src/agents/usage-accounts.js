const { PROVIDERS, providerOf } = require('./providers');
const { parseLinuxPath } = require('../wsl/wsl');
const { t } = require('../i18n');

// The default sign-ins' trackers, by agent id, for the agents that have usage limits. A tracker
// may keep its limits in `dataDir` across restarts.
function usageTrackers(dataDir) {
  return Object.fromEntries(Object.entries(PROVIDERS).filter(([, provider]) => provider.usage)
    .map(([agent, provider]) => [agent, provider.usage.tracker(dataDir)]));
}

// Only the host's default sign-ins can use the existing poller and Claude cache.
// Other selections have no safe background read. Their snapshots live as long as
// their reporting tabs, shared across projects in the same environment.
class AccountUsage {
  /**
   * `trackers`: the default sign-ins' (usageTrackers), in the order the footer lists them.
   * @param {{ trackers?: Record<string, any>, betaEnabled?: () => boolean }} [options]
   */
  constructor({ trackers = {}, betaEnabled = () => false } = {}) {
    this.defaults = trackers;
    this.betaEnabled = betaEnabled;
    this.trackers = new Map();
    this.sources = new Map();
    this.previouslyNamedTabIds = new Set();
  }

  key(tab, agent) {
    // An agent without accounts keeps the sign-in of where the tab runs.
    const id = providerOf(agent)?.accounts ? tab?.accountIds?.[agent] ?? (this.sources.get(tab?.id)?.startedBeforeBeta ? '' : null) : '';
    if (typeof id !== 'string' || !tab?.folder) return null;
    const distro = parseLinuxPath(tab.folder)?.distro.toLowerCase();
    if (!distro && !id) return agent;
    return JSON.stringify([agent, distro, id]);
  }

  // A reopened folder has the same tab ID. Bind the wrapper at launch, so a late
  // report from the previous process cannot acquire the new tab's selection.
  started(tab, agent, procId) {
    // `agent` comes from a wrapper's request.
    const usage = providerOf(agent)?.usage;
    if (!procId || !usage) return;
    if (!this.sources.has(tab.id)) this.sources.set(tab.id, { startedBeforeBeta: !this.betaEnabled(), processes: new Map() });
    const key = this.key(tab, agent);
    if (!key) return;
    if (tab.accountIds?.[agent]) this.previouslyNamedTabIds.add(tab.id);
    this.sources.get(tab.id).processes.set(agent + ':' + procId, key);
    if (key === agent) return;
    if (!this.trackers.has(key)) this.trackers.set(key, { tracker: usage.tracker(), tabs: new Set() });
    this.trackers.get(key).tabs.add(tab.id);
  }

  source(tab, agent, procId) {
    // Keep checking reused tab IDs after disabling the beta. A closed named
    // wrapper may still be draining its last queued reports.
    const beta = this.betaEnabled();
    if (!beta && !this.previouslyNamedTabIds.has(tab?.id)) return this.defaults[agent];
    const key = this.key(tab, agent);
    if (!key || this.sources.get(tab.id)?.processes.get(agent + ':' + procId) !== key) return null;
    return !beta || key === agent ? this.defaults[agent] : this.trackers.get(key)?.tracker;
  }

  clearTab(tabId) {
    this.sources.delete(tabId);
    for (const tracker of Object.values(this.defaults)) tracker.clearTab?.(tabId);
    for (const [key, { tracker, tabs }] of this.trackers) {
      if (!tabs.delete(tabId)) continue;
      tracker.clearTab?.(tabId);
      if (!tabs.size) this.trackers.delete(key);
    }
  }

  provider(key, agent) {
    const tracker = key === agent ? this.defaults[agent] : this.trackers.get(key)?.tracker;
    const unavailable = { windows: [], status: t('Usage unavailable') };
    if (!tracker) return unavailable;
    const view = tracker.providerView();
    return key === agent ? view : tracker.unpolledView(view) || unavailable;
  }

  // The footer's state: an entry for each agent that is turned on and has usage limits.
  view(tab, enabled) {
    const beta = this.betaEnabled();
    const usage = Object.keys(this.defaults).filter((agent) => enabled.includes(agent)).map((agent) => {
      // Without project accounts, an agent's usage is kept under its id.
      const view = this.provider(beta ? this.key(tab, agent) : agent, agent);
      const label = providerOf(agent).usage.label();
      const account = beta && tab?.accountNames?.[agent];
      return { ...view, agent, name: account ? label + ' · ' + account : label };
    });
    return { usage };
  }
}

module.exports = { AccountUsage, usageTrackers };
