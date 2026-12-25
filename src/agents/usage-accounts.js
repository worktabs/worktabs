const { UsageTracker } = require('./usage');
const { CodexUsageTracker } = require('../codex/codex-usage');
const { parseLinuxPath } = require('../wsl/wsl');
const { t } = require('../i18n');

// Only the host's default sign-ins can use the existing poller and Claude cache.
// Other selections have no safe background read. Their snapshots live as long as
// their reporting tabs, shared across projects in the same environment.
class AccountUsage {
  constructor({ usage, codexUsage, betaEnabled = () => false }) {
    this.defaults = { claude: usage, codex: codexUsage };
    this.betaEnabled = betaEnabled;
    this.trackers = new Map();
    this.sources = new Map();
    this.namedTabs = new Set();
  }

  key(tab, agent) {
    // Existing tabs can stay open when the beta is enabled. Only a wrapper
    // observed before that change is known to be running the default.
    const id = tab?.accountIds?.[agent] ?? (this.sources.get(tab?.id)?.legacy ? '' : null);
    if (typeof id !== 'string' || !tab.folder) return null;
    const distro = parseLinuxPath(tab.folder)?.distro.toLowerCase();
    if (!distro && !id) return agent;
    return JSON.stringify([agent, distro, id]);
  }

  // A reopened folder has the same tab ID. Bind the wrapper at launch, so a late
  // report from the previous process cannot acquire the new tab's selection.
  started(tab, agent, procId) {
    if (!procId || !['claude', 'codex'].includes(agent)) return;
    if (!this.sources.has(tab.id)) this.sources.set(tab.id, { legacy: !this.betaEnabled(), processes: new Map() });
    const key = this.key(tab, agent);
    if (!key) return;
    if (tab.accountIds?.[agent]) this.namedTabs.add(tab.id);
    this.sources.get(tab.id).processes.set(agent + ':' + procId, key);
    if (key === agent) return;
    if (!this.trackers.has(key)) {
      const tracker = agent === 'claude' ? new UsageTracker() : new CodexUsageTracker();
      this.trackers.set(key, { tracker, tabs: new Set() });
    }
    this.trackers.get(key).tabs.add(tab.id);
  }

  source(tab, agent, procId) {
    // Keep checking reused tab IDs after disabling the beta. A closed named
    // wrapper may still be draining its last queued reports.
    const beta = this.betaEnabled();
    if (!beta && !this.namedTabs.has(tab?.id)) return this.defaults[agent];
    const key = this.key(tab, agent);
    if (!key || this.sources.get(tab.id)?.processes.get(agent + ':' + procId) !== key) return null;
    return !beta || key === agent ? this.defaults[agent] : this.trackers.get(key)?.tracker;
  }

  clearTab(tabId) {
    this.sources.delete(tabId);
    this.defaults.codex.clearTab(tabId);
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
    const view = agent === 'claude' ? tracker.providerView() : tracker.view();
    if (key === agent) return view;
    // A same-mode Codex update without identity normally keeps the previous
    // snapshot until the poller rechecks it. There is no poller for this key.
    if (agent === 'codex' && (tracker.mode === null || tracker.mode === 'apikey' || tracker.mode === 'changing')) return view;
    if (!view.windows.length || (agent === 'codex' && !tracker.accountKey)) return unavailable;
    return view;
  }

  view(tab, enabled) {
    const beta = this.betaEnabled();
    const claude = beta ? this.key(tab, 'claude') : 'claude';
    const codex = beta ? this.key(tab, 'codex') : 'codex';
    const provider = (agent, key, label) => {
      if (!enabled.includes(agent)) return null;
      const view = this.provider(key, agent);
      const name = beta && tab?.accountNames?.[agent];
      return name ? { ...view, name: label + ' · ' + name } : view;
    };
    const claudeUsage = provider('claude', claude, t('Claude'));
    const codexUsage = provider('codex', codex, t('Codex'));
    const usage = claudeUsage && claude === 'claude' ? this.defaults.claude.view() : claudeUsage?.windows || [];
    return { usage, claudeUsage, codexUsage };
  }
}

module.exports = { AccountUsage };
