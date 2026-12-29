// Codex's part in local MCP, as the shared modules ask about it (McpRules in providers.js).
// Whether a call, a message or a start is allowed is theirs to decide (src/mcp/).
const { t } = require('../../i18n');
const { rowId } = require('./conversations');

// Codex reads the bearer token from the variable that bearer_token_env_var names, so the
// arguments never hold it.
function launchArgs({ name, url, tokenEnv }) {
  return ['-c', `mcp_servers.${name}.url=${JSON.stringify(url)}`,
    '-c', `mcp_servers.${name}.bearer_token_env_var=${JSON.stringify(tokenEnv)}`];
}

// One app-server runs many threads, so its token names none. A tool call carries its call ID
// (_meta.callId), and the wrapper reports which thread started that call (AgentTokens.call). The
// thread must be the one Codex names in the call as well, in the turn that made the call.
// Requests other than a tool call name no conversation.
function caller(sessions, { tabId, procId }, message, tokens) {
  const meta = message?.method === 'tools/call' ? message.params?._meta : null;
  const call = meta && tokens?.callOf(tabId, procId, meta.callId);
  if (!call || meta['x-codex-turn-metadata']?.thread_id !== call.threadId) return null;
  const session = sessions.sessions.get(rowId(tabId, call.threadId));
  return session?.turnId === call.turnId ? { id: call.threadId, session } : null;
}

// The wrapper's report of a call can come just after the call itself.
const awaitCaller = (tokens, { tabId, procId }, message) => tokens.waitCall(tabId, procId, message.params?._meta?.callId);

/** @returns {[string, string | undefined][]} */
const processes = (sessions) => [...sessions.codexProcs].map(([procId, ids]) =>
  [procId, [...ids].map((id) => sessions.sessions.get(id)?.tabId).find(Boolean)]);

// A message goes into the running thread as a tool's output, over the delivery stream of its
// wrapper (codex/codex-delivery.js). Codex takes it without review.
const delivery = {
  send: (link, content, { row, live }) => link.send({ content, threadId: row.threadId, turnId: live.turnId }),
};

// Codex renders newlines as paragraphs and can submit different spacing. Quoting multiline content
// gives the reviewed draft an exact fingerprint.
const messageText = (text) => /[\r\n]/.test(text) ? JSON.stringify(text) : text;

// A child starts in a new thread that its wrapper opens (codex-delivery.js), with the assignment
// as its first message, so nobody has to submit a draft. Resolves false to fall back to the draft:
// when the tab's Codex is not connected to Worktabs, as with a wrapper from before this version or
// more than one Codex process, or when nothing could start.
async function start(router, pending, prompt, current) {
  const { entry, tab } = pending;
  if (!router.runtime.show) return false;
  const shown = await router.runtime.show(tab, current, entry.provider);
  if (shown === null) {
    router.finish(entry, 'inspect_target');
    return true;
  }
  if (!shown) return false;
  const found = await router.until(current, () => {
    const links = router.delivery.links.runs.get(tab.id)?.links;
    if (links && links.size > 1) return null;
    return links?.size === 1 ? [...links][0] : undefined;
  });
  if (!found || !current() || entry.status !== 'opening') return false;
  const [proc, link] = found;
  if (pending.wsl) {
    if (!await router.checkWsl(pending, proc)) return true;
    const links = router.delivery.links.runs.get(tab.id)?.links;
    if (!current() || links?.size !== 1 || links.get(proc) !== link) return false;
  }
  const result = await link.send({ type: 'start', cwd: pending.wsl?.path ?? tab.folder, text: prompt, title: pending.title });
  if (entry.status !== 'opening') {
    // Its prompt can turn up before the receipt and start the assignment first: show it all the same.
    if (entry.status === 'started' && result.status === 'delivered' && result.thread) router.runtime.reveal?.(tab, result.thread, entry.provider);
    return true;
  }
  if (['unavailable', 'busy'].includes(result.status)) return false;
  // It may have started: a draft could start the same work twice.
  if (result.status !== 'delivered' || !result.thread || !current()) {
    router.finish(entry, 'inspect_target');
    return true;
  }
  // The conversation store keys a Codex thread by its tab as well.
  Object.assign(pending, { session: rowId(tab.id, result.thread), proc, turn: result.turn, direct: true });
  router.runtime.reveal?.(tab, result.thread, entry.provider);
  router.claim(pending);
  if (entry.status === 'opening') router.sent(pending);
  return true;
}

module.exports = {
  keyEnv: 'WORKTABS_CODEX_MCP_KEY',
  client: 'codex',
  launchArgs,
  caller,
  awaitCaller,
  processes,
  delivery,
  messageText,
  start,
  settings: {
    allow: () => t('Allow Codex to use Worktabs tools'),
    off: () => t('When on, Worktabs gives each Codex it starts its own token and connects it. Nothing to copy or edit.'),
    earlier: (count) => t('{count} started before this was turned on. Restart its tab to connect it.', { count }),
    none: () => t('Codex connects when it starts in a tab.'),
  },
  setup: {
    where: () => t('Add to ~/.codex/config.toml:'),
    text: (endpoint, token) => `[mcp_servers.worktabs]\nurl = "${endpoint}"\nhttp_headers = { Authorization = "Bearer ${token}" }`,
  },
};
