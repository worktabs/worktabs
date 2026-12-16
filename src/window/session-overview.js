const path = require('path');
const { parseLinuxPath } = require('../wsl/wsl');

// Use the sidebar's live rows. Looking at the overview must not start a sleeping
// worktree, probe a WSL distribution or read logs from another project.
function sessionOverview(active, tabs, conversations) {
  const entries = [];
  for (const tab of tabs) {
    const wsl = parseLinuxPath(tab.folder);
    const repo = tab.repo || tab.folder;
    const sameRepo = tab === active || Boolean(tab.repo && active.repo && (
      process.platform === 'win32' && !wsl && !parseLinuxPath(active.repo)
        ? path.relative(active.repo, tab.repo) === '' : active.repo === tab.repo
    ));
    for (const row of conversations(tab.id)) {
      if (row.subagent) continue;
      // Use the sidebar's row ID for navigation, including Codex rows whose
      // thread ID differs from the key in the conversation store.
      const saved = !!row.id && !row.ephemeral && (row.agent !== 'codex' || !!row.threadId);
      const state = row.state === 'done' && !row.unread ? 'idle' : row.state || 'idle';
      const available = ['running', 'starting', 'sleeping', 'stopped'].includes(tab.server);
      const card = {
        key: JSON.stringify([tab.id, row.id]), repo: repo.split(/[\\/]/).pop(),
        branch: tab.repo ? tab.branch || tab.name || path.basename(tab.folder) : '',
        host: wsl?.distro || '', sameRepo, current: tab === active,
        provider: row.agent || 'claude', title: (row.title || row.prompt || row.savedLabel || '').slice(0, 100),
        state: row.display?.state || state, since: row.display?.since ?? row.since, display: row.display, available, saved,
      };
      entries.push({ card, tabId: tab.id, sessionId: row.id });
    }
  }
  return entries;
}

module.exports = { sessionOverview };
