// Local MCP access for the Claude Code and Codex processes Worktabs launches. Settings turns an
// agent on in local-mcp.json, which holds no token. Each wrapper asks the hook server for a token
// when it starts its agent and puts it only in that process's environment. Worktabs keeps only
// the token's digest, in memory, bound to the tab, the wrapper process and the agent: turning
// the agent off, turning local MCP off or stopping the tab drops it, so access stops at once.
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const agents = /** @type {const} */ (['claude', 'codex']);
// Not "worktabs": the setup help names a hand-made entry that way. --mcp-config replaces a user
// entry of the same name (checked with claude 2.1.353), and Codex merges dotted -c keys into
// one, so the managed connection must never share its name.
const serverName = 'worktabs-app';
// A new name: main.js deletes the WORKTABS_MCP_TOKEN of an old prototype from its environment.
const tokenEnv = 'WORKTABS_AGENT_MCP_TOKEN';
// Every process in a tab inherits the hook token, including the agents and the commands they
// run, so it cannot tell which agent asks. Each agent's wrapper proves it with its own key,
// given in the tab's environment, and removes both keys from its agent's environment: neither
// agent, nor anything it runs, can get a token for the other one.
const keyEnv = { claude: 'WORKTABS_CLAUDE_MCP_KEY', codex: 'WORKTABS_CODEX_MCP_KEY' };
// What the tools see as the client. Hand-made client IDs cannot contain "@", so these never
// match one in local-mcp.json.
const clientIds = { claude: 'claude-code@worktabs', codex: 'codex@worktabs' };
const names = { claude: 'Claude Code', codex: 'Codex' };
// A wrapper that crashed never releases its token. Its tab stopping does, and this bounds what
// a tab holds until then.
const perTab = 64;
// The Worktabs tool calls the Codex wrappers saw start, kept to tell which thread makes each one:
// the newest ones, for a while.
const callLimit = 256;
const callAge = 10 * 60 * 1000;
// How long a call waits for its wrapper's report: the wrapper sees the call start as Codex sends
// it, and its report takes another hop to Worktabs.
const callWait = 3000;

/** @typedef {'claude' | 'codex'} Agent */
/** @typedef {{ agent: Agent, tabId: string, procId: string }} Holder */
/** @typedef {{ threadId: string, turnId: string, at: number }} Call */

/** @param {unknown} value @returns {value is Agent} */
function isAgent(value) {
  return agents.includes(/** @type {any} */ (value));
}

/**
 * The arguments a wrapper puts in front of its agent's own. Neither holds the token: Claude Code
 * expands ${VAR} in an --mcp-config header, and Codex reads the bearer token from the variable
 * that bearer_token_env_var names.
 * @param {Agent} agent
 * @param {string} url
 */
function launchArgs(agent, url) {
  if (agent === 'claude') {
    // One argument with "=": --mcp-config takes several values, and the separate form would take
    // a subcommand after it ("auth status") for one.
    return ['--mcp-config=' + JSON.stringify({ mcpServers: { [serverName]: {
      type: 'http', url, headers: { Authorization: 'Bearer ${' + tokenEnv + '}' },
    } } })];
  }
  return ['-c', `mcp_servers.${serverName}.url=${JSON.stringify(url)}`,
    '-c', `mcp_servers.${serverName}.bearer_token_env_var=${JSON.stringify(tokenEnv)}`];
}

class AgentTokens extends EventEmitter {
  /** @param {{ random?: (size: number) => Buffer, now?: () => number }} [options] */
  constructor({ random = crypto.randomBytes, now = Date.now } = {}) {
    super();
    this.random = random;
    this.now = now;
    /** @type {Map<string, Call>} tab, process and call ID -> the Codex thread and turn that made it */
    this.calls = new Map();
    /** @type {Map<string, Holder>} digest (hex) -> holder */
    this.held = new Map();
    // Discovery and delivery bind their references to a client's tokenHash. Each agent's
    // processes share one client, so they share a value no token hashes to.
    /** @type {Record<Agent, string>} */
    this.hashes = { claude: random(32).toString('hex'), codex: random(32).toString('hex') };
    /** @type {Record<Agent, string>} each wrapper's key, for the tabs' environment (keyEnv) */
    this.keys = { claude: random(32).toString('hex'), codex: random(32).toString('hex') };
  }

  /** @param {Agent} agent @param {unknown} key */
  keyOf(agent, key) {
    const expected = Buffer.from(this.keys[agent]);
    return typeof key === 'string' && key.length === expected.length && crypto.timingSafeEqual(Buffer.from(key), expected);
  }

  /**
   * @param {Agent} agent
   * @param {string} tabId
   * @param {string} procId
   */
  issue(agent, tabId, procId) {
    // One process holds one token for its agent: a wrapper asks once, at launch.
    this.release(agent, tabId, procId);
    const mine = [...this.held].filter(([, holder]) => holder.tabId === tabId);
    for (const [digest] of mine.slice(0, Math.max(0, mine.length - perTab + 1))) this.held.delete(digest);
    const token = this.random(32).toString('hex');
    this.held.set(crypto.createHash('sha256').update(token).digest('hex'), { agent, tabId, procId });
    return token;
  }

  /** @param {Buffer} digest the SHA-256 of a presented token */
  match(digest) {
    return this.held.get(digest.toString('hex')) || null;
  }

  /** @param {string | undefined} authorization an HTTP Authorization header */
  holderOf(authorization) {
    const match = /^Bearer ([0-9a-f]{64})$/i.exec(authorization || '');
    return match ? this.match(crypto.createHash('sha256').update(match[1]).digest()) : null;
  }

  /**
   * A Worktabs tool call a Codex wrapper saw start in one of its threads.
   * @param {string} tabId @param {string} procId
   * @param {{ callId?: unknown, threadId?: unknown, turnId?: unknown }} input
   */
  call(tabId, procId, { callId, threadId, turnId }) {
    const valid = (/** @type {unknown} */ value) => typeof value === 'string' && value.length > 0 && value.length <= 200;
    if (!valid(callId) || !valid(threadId) || !valid(turnId)) return;
    const key = JSON.stringify([tabId, procId, callId]);
    const now = this.now();
    for (const [old, call] of this.calls) if (now - call.at > callAge) this.calls.delete(old);
    this.calls.delete(key);
    this.calls.set(key, { threadId: /** @type {string} */ (threadId), turnId: /** @type {string} */ (turnId), at: now });
    if (this.calls.size > callLimit) this.calls.delete(/** @type {string} */ (this.calls.keys().next().value));
    this.emit('call', key);
  }

  /** @param {string} tabId @param {string} procId @param {unknown} callId */
  callOf(tabId, procId, callId) {
    if (typeof callId !== 'string') return null;
    const call = this.calls.get(JSON.stringify([tabId, procId, callId]));
    return call && this.now() - call.at <= callAge ? call : null;
  }

  /**
   * The call once its wrapper has reported it, or null after a while: the report and the call
   * travel separately.
   * @param {string} tabId @param {string} procId @param {unknown} callId @param {number} [wait]
   * @returns {Promise<Call | null>}
   */
  async waitCall(tabId, procId, callId, wait = callWait) {
    if (typeof callId !== 'string') return null;
    const found = this.callOf(tabId, procId, callId);
    if (found) return found;
    const key = JSON.stringify([tabId, procId, callId]);
    return new Promise(resolve => {
      const done = (/** @type {Call | null} */ call) => {
        clearTimeout(timer);
        this.off('call', listen);
        resolve(call);
      };
      const listen = (/** @type {string} */ added) => { if (added === key) done(this.callOf(tabId, procId, callId)); };
      const timer = setTimeout(() => done(null), wait);
      this.on('call', listen);
    });
  }

  /** @param {(holder: Holder) => boolean} test */
  drop(test) {
    for (const [digest, holder] of this.held) if (test(holder)) this.held.delete(digest);
  }

  /** @param {Agent} agent @param {string} tabId @param {string} procId */
  release(agent, tabId, procId) {
    this.drop(h => h.agent === agent && h.tabId === tabId && h.procId === procId);
  }

  /** @param {Agent} agent */
  dropAgent(agent) { this.drop(h => h.agent === agent); }

  /** @param {string} tabId */
  dropTab(tabId) {
    this.drop(h => h.tabId === tabId);
    for (const key of this.calls.keys()) if (JSON.parse(key)[0] === tabId) this.calls.delete(key);
  }

  dropAll() { this.held.clear(); }

  /** @param {Agent} agent @returns {Holder[]} */
  holders(agent) {
    return [...this.held.values()].filter(h => h.agent === agent);
  }
}

/**
 * The config with a client for each agent Settings turned on. A client exists only while its
 * agent is on, so delivery's check that a client still exists fails once it is turned off.
 * @param {any} config the result of readGrants
 * @param {AgentTokens | null} tokens
 */
function withAgents(config, tokens) {
  if (!config || !tokens || !config.agents) return config;
  const extra = agents.filter(agent => config.agents[agent]?.enabled).map(agent => ({
    id: clientIds[agent], name: names[agent], agent, tokenHash: tokens.hashes[agent],
    access: config.agents[agent].access,
  }));
  return extra.length ? { ...config, clients: [...config.clients, ...extra] } : config;
}

/** @typedef {{ folder: string, conversation: string }} Caller */

/**
 * The conversation that makes a request.
 * - Claude Code: the one its process runs now, as its hooks report it (X-Wrapper-Proc). One
 *   claude process runs one conversation at a time, so its token names that one.
 * - Codex: one app-server runs many threads, so its token names none. A tool call carries its
 *   call ID (_meta.callId), and the wrapper reports which thread started that call
 *   (AgentTokens.call). The thread must be the one Codex names in the call as well, run by that
 *   process, in the turn that made the call.
 * Requests other than a tool call name no conversation for Codex.
 * @param {{ procs: Map<string, string>, sessions: Map<string, any> }} sessions the conversation store
 * @param {Map<string, { folder: string }>} tabs
 * @param {Holder} holder
 * @param {any} [message] the JSON-RPC request
 * @param {AgentTokens | null} [tokens]
 * @returns {Caller | null}
 */
function callerOf(sessions, tabs, holder, message = null, tokens = null) {
  const tab = tabs.get(holder.tabId);
  if (!tab) return null;
  if (holder.agent === 'codex') {
    const meta = message?.method === 'tools/call' ? message.params?._meta : null;
    const call = meta && tokens?.callOf(holder.tabId, holder.procId, meta.callId);
    if (!call || meta['x-codex-turn-metadata']?.thread_id !== call.threadId || !/^[a-zA-Z0-9_-]{1,200}$/.test(call.threadId)) return null;
    const session = sessions.sessions.get(`codex:${holder.tabId}:${call.threadId}`);
    if (!session || session.tabId !== holder.tabId || session.owner !== holder.procId || session.turnId !== call.turnId) return null;
    return { folder: tab.folder, conversation: 'codex:' + call.threadId };
  }
  const id = sessions.procs.get(holder.procId);
  const session = id && sessions.sessions.get(id);
  if (!session || session.provider === 'codex' || session.tabId !== holder.tabId ||
      session.owner !== holder.procId || !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) return null;
  return { folder: tab.folder, conversation: 'claude:' + id };
}

/**
 * An agent's client with the conversation that called as its parent, while that conversation's
 * folder is granted. The parent keeps its folder: aliases change as tabs open and close.
 * Delivery rebuilds the same client from it to check that the grant still holds.
 * @param {any} client an agent's client after expandGrants
 * @param {Caller | null | undefined} caller
 */
function withParent(client, caller) {
  const scope = caller && client.workspaces?.find(/** @param {any} s */ s =>
    s.folder === caller.folder && s.actions.includes('list_conversations'));
  return scope ? { ...client, parent: { workspace: scope.alias, conversation: caller.conversation, folder: caller.folder } } : client;
}

/**
 * What the hook server answers a wrapper (HookServer.tokenAnswer). A token goes out only while
 * local MCP is on and listening on its port, the agent is on, and the tab is one whose agents
 * Worktabs connects: a token for a listener that is not there would only make the agent report a
 * failed server. A WSL tab's wrapper asks through its WSL agent, which passes the address that
 * relays to the listener (url); a request that comes another way than its tab's gets nothing.
 * @param {{ tokens: AgentTokens, read: () => any, listener: () => { port: number, state: string } | null,
 *   tabKind: (tabId: string) => 'local' | 'wsl' | null }} options read: the result of readGrants;
 *   tabKind: where a tab's agents run, or null for a tab Worktabs does not connect
 */
function agentLauncher({ tokens, read, listener, tabKind }) {
  return {
    /**
     * @param {string} agent @param {string} tabId @param {string} procId @param {unknown} key the wrapper's key
     * @param {string | null} [url] where a WSL agent relays local MCP; null from this machine
     */
    issue(agent, tabId, procId, key, url = null) {
      if (!isAgent(agent) || !tokens.keyOf(agent, key) || tabKind(tabId) !== (url ? 'wsl' : 'local')) return null;
      const config = read();
      if (!config?.agents?.[agent]?.enabled) return null;
      const status = listener();
      if (status?.state !== 'listening' || status.port !== config.port) return null;
      return { token: tokens.issue(agent, tabId, procId), args: launchArgs(agent, url || `http://127.0.0.1:${config.port}/mcp`) };
    },
    /** @param {string} agent @param {string} tabId @param {string} procId @param {unknown} key */
    release(agent, tabId, procId, key) {
      if (isAgent(agent) && tokens.keyOf(agent, key)) tokens.release(agent, tabId, procId);
    },
    /**
     * A Codex wrapper saw one of its threads start a Worktabs tool call. Only a process holding a
     * Codex token can make that call, so only its reports count.
     * @param {string} tabId @param {string} procId @param {any} input
     */
    call(tabId, procId, input) {
      if (tokens.holders('codex').some(h => h.tabId === tabId && h.procId === procId)) tokens.call(tabId, procId, input);
    },
  };
}

module.exports = { AgentTokens, agentLauncher, agents, callerOf, clientIds, isAgent, keyEnv, launchArgs, names, perTab,
  serverName, tokenEnv, withAgents, withParent };
