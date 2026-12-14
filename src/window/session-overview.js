const path = require('path');
const { graphSessions } = require('../harness/zoetrope');
const { parseWslPath } = require('../wsl/wsl');

// Use the sidebar's live rows. Looking at the overview must not start a sleeping
// worktree, probe a WSL distribution or read logs from another project.
function sessionOverview(active, tabs, conversations) {
  const entries = [];
  for (const tab of tabs) {
    const wsl = parseWslPath(tab.folder);
    const repo = tab.repo || tab.folder;
    const sameRepo = tab === active || Boolean(tab.repo && active.repo && (
      process.platform === 'win32' && !wsl && !parseWslPath(active.repo)
        ? path.relative(active.repo, tab.repo) === '' : active.repo === tab.repo
    ));
    for (const row of conversations(tab.id)) {
      if (row.subagent) continue;
      const [session] = graphSessions([row]);
      const state = row.state === 'done' && !row.unread ? 'idle' : row.state || 'idle';
      const available = tab.server === 'running';
      const card = {
        key: JSON.stringify([tab.id, row.id]), repo: repo.split(/[\\/]/).pop(),
        branch: tab.branch || tab.name || path.basename(tab.folder),
        host: wsl?.distro || '', sameRepo, current: tab === active,
        provider: row.agent || 'claude', title: (row.title || row.prompt || '').slice(0, 100),
        state, since: row.since, available, saved: Boolean(session),
      };
      // Only the card crosses IPC. Resolve its key back to the live tab and
      // provider ID in the main process, including after any download.
      entries.push({ card, tab, session: available ? session : null });
    }
  }
  return entries;
}

module.exports = { sessionOverview };
