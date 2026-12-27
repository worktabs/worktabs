const crypto = require('node:crypto');
const { presetActions } = require('./access');
const { conversationIdOf } = require('../agents/providers');

function discovery(tabs, sessions) {
  const key = crypto.randomBytes(32);
  const lifetimes = new WeakMap();

  // A reopened tab can have the same folder, ID and saved conversation.
  // References are local to a grant and this particular run of that tab.
  function reference(client, ...parts) {
    return crypto.createHmac('sha256', key).update(JSON.stringify([client.id, client.tokenHash, ...parts])).digest('hex');
  }

  function* workspaces(client, action) {
    for (const scope of client.workspaces) {
      if (!scope.actions.includes(action)) continue;
      for (const tab of tabs.values()) {
        if (tab.folder !== scope.folder) continue;
        if (!lifetimes.has(tab)) lifetimes.set(tab, crypto.randomUUID());
        const id = reference(client, 'workspace', lifetimes.get(tab), scope.alias);
        const kind = tab.repo === undefined ? 'unknown' : !tab.repo ? 'folder' : tab.linkedWorktree ? 'worktree' : 'repository';
        const repository = tab.repo ? reference(client, 'repository', tab.repo) : null;
        yield { scope, tab, workspace: { id, alias: scope.alias, kind, repository, server: tab.server } };
      }
    }
  }

  function* conversations(client, action) {
    for (const { workspace, scope, tab } of workspaces(client, action)) {
      for (const row of sessions.displayRows(tab.id)) {
        if (row.subagent || row.ephemeral) continue;
        const provider = row.agent;
        const target = conversationIdOf(row);
        if (!target || (scope.conversations !== '*' && !scope.conversations.includes(provider + ':' + target))) continue;
        const live = sessions.identity(tab.id, row.id);
        if (!live) continue;
        const id = reference(client, 'conversation', workspace.id, provider, target, live.seq);
        yield { id, workspace, tab, row, live, provider };
      }
    }
  }

  // Only explicitly selected fields cross the MCP boundary. The display
  // includes a child's outstanding decision, never the child's identity.
  function list(client) {
    return Array.from(conversations(client, 'list_conversations'), ({ id, workspace, row, live, provider }) => {
      const d = row.display;
      return {
        id, workspace: workspace.id, alias: workspace.alias, provider,
        connected: !!live.owner, state: live.currentState, since: row.since,
        activity: live.activity?.kind || null, lastProgressAt: live.activity?.lastProgressAt ?? null,
        outcome: d.outcome || null, outcomeAt: d.outcomeAt ?? null, unread: row.unread,
        attention: { state: d.state, since: d.since, approvals: d.approvals, questions: d.questions, children: d.children },
      };
    });
  }

  function tools(client, delivery = null) {
    const allowed = action => client.workspaces.some(scope => scope.actions.includes(action)) ||
      !!presetActions[client.access?.preset]?.includes(action);
    return [
      { name: 'list_workspaces', description: 'List granted open repositories, worktrees and folders by alias.',
        run: () => Array.from(workspaces(client, 'list_workspaces'), item => item.workspace) },
      { name: 'list_conversations', description: 'List granted conversation states. Check attention for approvals and questions, including active children. With send access, check destinationUnavailable. For not_shown, ask the user to open the conversation in its tab, then list again.',
        run: () => delivery && allowed('send_message') ? delivery.destinations(client, list(client)) : list(client) },
      ...(delivery ? [delivery.tool(client)] : []),
    ].filter(tool => allowed(tool.name));
  }

  return { tools, workspaces, conversations };
}

module.exports = { discovery };
