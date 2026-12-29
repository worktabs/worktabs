// Claude Code's part in local MCP, as the shared modules ask about it (McpRules in providers.js).
// Whether a call, a message or a start is allowed is theirs to decide (src/mcp/).
const crypto = require('node:crypto');
const { t } = require('../../i18n');
const { ClaudeInboxes, inboxText, tabInboundPolicy } = require('../../mcp/claude-inbox');

// Claude Code expands ${VAR} in an --mcp-config header, so the arguments never hold the token. One
// argument with "=": --mcp-config takes several values, and the separate form would take a
// subcommand after it ("auth status") for one.
function launchArgs({ name, url, tokenEnv }) {
  return ['--mcp-config=' + JSON.stringify({ mcpServers: { [name]: {
    type: 'http', url, headers: { Authorization: 'Bearer ${' + tokenEnv + '}' },
  } } })];
}

// One claude process runs one conversation at a time, as its hooks report it (X-Wrapper-Proc), so
// its token names that one.
function caller(sessions, { procId }) {
  const id = sessions.procs.get(procId);
  return id ? { id, session: sessions.sessions.get(id) } : null;
}

/** @returns {[string, string | undefined][]} */
const processes = (sessions) => [...sessions.procs].map(([procId, id]) => [procId, sessions.sessions.get(id)?.tabId]);

// A session takes a message through its cross-session inbox (mcp/claude-inbox.js), which comes
// with its SessionStart.
const delivery = {
  inboxes: () => new ClaudeInboxes(),
  event: 'claude-inbox',
  // `server`: the code-server manager of a tab, which knows the settings folder in WSL.
  policy: (tab, /** @type {{ server?: () => any }} */ { server } = {}) => tabInboundPolicy(tab, server && { wslClaudeDir: () => server().claudeConfigDir() }),
  post: (inboxes, inbox, content, marker) => inboxes.post(inbox, inboxText(content, marker)),
  words: {
    attach: (params) => t('Attach this agent message to your next Claude prompt in {workspace}?', params),
    context: (params) => t('From {client}. Claude will receive this as additional context. This does not approve tools.\n\n{message}', params),
    taken: () => t('Claude received these agent messages without your review'),
  },
};

// A child gets its assignment through the inbox of a new, empty conversation, so nobody has to
// submit a draft. Resolves false to fall back to the draft: when the folder's settings hold or
// refuse messages from other sessions, no new conversation turns up, or nothing could be written
// to its inbox. Only a conversation that started fresh after the request counts: a resumed one has
// a history the assignment was not meant to see.
async function start(router, pending, prompt, current) {
  const { entry, tab, client } = pending;
  const inboxes = router.delivery.inboxes.get(entry.provider);
  if (!inboxes || await router.delivery.policy(tab, entry.provider).catch(() => 'unknown') !== 'accept' || !current()) return false;
  const known = new Set([...router.sessions.sessions.keys(), ...inboxes.sessions.keys()]);
  const arrivals = [];
  const listen = (tabId, proc, session, source) => {
    if (tabId === tab.id && source === 'startup' && !known.has(session)) arrivals.push({ proc, session, at: Date.now() });
  };
  inboxes.on('session', listen);
  let chosen;
  try {
    const opened = await router.runtime.fresh(tab, current, entry.provider);
    if (opened === null) {
      router.finish(entry, 'inspect_target');
      return true;
    }
    if (!opened) return false;
    // The chat of a tab just opened can start an empty conversation of its own as well. The one
    // asked for starts last.
    chosen = await router.until(current, () => {
      const last = arrivals.at(-1);
      return last && Date.now() - last.at >= router.timing.quiet ? last : undefined;
    });
  } finally {
    inboxes.off('session', listen);
  }
  if (!chosen || !current() || entry.status !== 'opening') return false;
  if (pending.wsl) {
    if (!await router.checkWsl(pending, chosen.proc)) return true;
    const session = router.sessions.sessions.get(chosen.session);
    if (!current() || session?.cwd !== tab.folder || session.owner !== chosen.proc || session.tabId !== tab.id) {
      router.finish(entry, 'unavailable');
      return true;
    }
  }
  const inbox = inboxes.get(chosen.session, tab.id, chosen.proc);
  if (!inbox || router.sessions.sessions.get(chosen.session)?.turnId) return false;
  Object.assign(pending, { session: chosen.session, proc: chosen.proc, marker: crypto.randomUUID() });
  try {
    await delivery.post(inboxes, inbox, { source: 'Worktabs assignment', client: client.id, message: prompt }, pending.marker);
  } catch {
    delete pending.marker;
    return false;
  }
  // The transcript may have confirmed it already.
  if (entry.status === 'opening') router.sent(pending);
  return true;
}

module.exports = {
  keyEnv: 'WORKTABS_CLAUDE_MCP_KEY',
  client: 'claude-code',
  launchArgs,
  caller,
  processes,
  delivery,
  start,
  settings: {
    allow: () => t('Allow Claude Code to use Worktabs tools'),
    off: () => t('When on, Worktabs gives each Claude Code it starts its own token and connects it. Nothing to copy or edit.'),
    earlier: (count) => t('{count} started before this was turned on. Start a new conversation to connect it.', { count }),
    none: () => t('Conversations you start from now on connect.'),
  },
  setup: {
    where: () => t('Add to "mcpServers" in ~/.claude.json:'),
    text: (endpoint, token) => JSON.stringify({ worktabs: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } } }, null, 2),
  },
};
