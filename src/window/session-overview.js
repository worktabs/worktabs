const path = require('path');
const { conversationName, nestConversations } = require('../sidebar/model');
const { parseLinuxPath } = require('../wsl/wsl');
const { conversationIdOf } = require('../agents/providers');

const repoKey = (repo) => process.platform === 'win32' && !parseLinuxPath(repo) ? path.resolve(repo).toLowerCase() : repo;

// Use the sidebar's live rows. Looking at the overview must not start a sleeping
// worktree, probe a WSL distribution or read logs from another project.
function sessionOverview(active, tabs, conversations) {
  const entries = [];
  for (const tab of tabs) {
    const wsl = parseLinuxPath(tab.folder);
    const repo = tab.repo || tab.folder;
    const sameRepo = tab === active || Boolean(tab.repo && active.repo && repoKey(tab.repo) === repoKey(active.repo));
    let parent;
    for (const { conversation: row, depth } of nestConversations(conversations(tab.id))) {
      if (row.subagent) {
        // Unknown parents (including cycles) provide no navigation target.
        if (!depth) parent = null;
        if (parent?.children && row.timeline) {
          // Name a child as the sidebar does. Newer Codex servers report a spawned child only by
          // its agent path, with no nickname or role, so that is often the only name there is.
          // An empty name leaves Activity its generic label.
          parent.children.push({
            key: JSON.stringify([tab.id, row.id]), depth,
            name: conversationName(row, '').slice(0, 100),
            display: row.display, timeline: row.timeline,
          });
        }
        continue;
      }
      // Use the sidebar's row ID for navigation, including rows whose agent knows them by
      // another ID than the key in the conversation store. One without that ID opens nothing.
      const saved = !!row.id && !row.ephemeral && !!conversationIdOf(row);
      const state = row.state === 'done' && !row.unread ? 'idle' : row.state || 'idle';
      const available = ['running', 'starting', 'sleeping', 'stopped'].includes(tab.server);
      const card = {
        key: JSON.stringify([tab.id, row.id]), repo: repo.split(/[\\/]/).pop(),
        branch: tab.repo ? tab.branch || tab.name || path.basename(tab.folder) : '',
        lastPromptAt: row.lastPromptAt || 0, unread: row.display?.unread ?? row.unread,
        host: wsl?.distro || '', sameRepo, current: tab === active,
        provider: row.agent, title: (row.title || row.prompt || row.savedLabel || '').slice(0, 100),
        ...(row.timeline ? { timeline: row.timeline, children: [] } : {}),
        state: row.display?.state || state, since: row.display?.since ?? row.since, display: row.display, available, saved,
      };
      // A Claude session's subagents are no conversations of their own (#486). Each is named by
      // its task's description, with its type beside it, or by its type until one is known.
      for (const child of row.timeline && row.subagents || []) {
        card.children.push({
          key: JSON.stringify([tab.id, row.id, 'agent', child.seq]), depth: 1,
          name: (child.description || child.type || '').slice(0, 100),
          ...(child.description && child.type ? { type: child.type.slice(0, 100) } : {}),
          display: child.display, timeline: child.timeline,
        });
      }
      parent = card;
      // background: commands that outlive the turn, which keep the side bar from archiving it.
      entries.push({ card, tabId: tab.id, sessionId: row.id, background: Boolean(row.background) });
    }
  }
  return entries;
}

module.exports = { sessionOverview, repoKey };
