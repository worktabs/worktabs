// Local MCP access for the Claude Code and Codex processes Worktabs launches. Settings turns an
// agent on in local-mcp.json, which holds no token. Each wrapper asks the hook server for a token
// when it starts its agent and puts it only in that process's environment. Worktabs keeps only
// the token's digest, in memory, bound to the tab, the wrapper process and the agent: turning
// the agent off, turning local MCP off or stopping the tab drops it, so access stops at once.
const crypto = require('node:crypto');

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

/** @typedef {'claude' | 'codex'} Agent */
/** @typedef {{ agent: Agent, tabId: string, procId: string }} Holder */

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

class AgentTokens {
  /** @param {{ random?: (size: number) => Buffer }} [options] */
  constructor({ random = crypto.randomBytes } = {}) {
    this.random = random;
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
  dropTab(tabId) { this.drop(h => h.tabId === tabId); }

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
 * The conversation a Claude Code process runs now, as its hooks report it (X-Wrapper-Proc): one
 * claude process runs one conversation at a time, so its token names that one. A Codex
 * app-server runs many threads, so its token names none.
 * @param {{ procs: Map<string, string>, sessions: Map<string, any> }} sessions the conversation store
 * @param {Map<string, { folder: string }>} tabs
 * @param {Holder} holder
 * @returns {Caller | null}
 */
function callerOf(sessions, tabs, holder) {
  if (holder.agent !== 'claude') return null;
  const id = sessions.procs.get(holder.procId);
  const session = id && sessions.sessions.get(id);
  const tab = tabs.get(holder.tabId);
  if (!session || !tab || session.provider === 'codex' || session.tabId !== holder.tabId ||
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
 * What the hook server answers a wrapper (HookServer.agentToken). A token goes out only while
 * local MCP is on and listening on its port, the agent is on, and the tab is one whose agents
 * Worktabs connects: a token for a listener that is not there would only make the agent report a
 * failed server.
 * @param {{ tokens: AgentTokens, read: () => any, listener: () => { port: number, state: string } | null,
 *   localTab: (tabId: string) => boolean }} options read: the result of readGrants
 */
function agentLauncher({ tokens, read, listener, localTab }) {
  return {
    /** @param {string} agent @param {string} tabId @param {string} procId @param {unknown} key the wrapper's key */
    issue(agent, tabId, procId, key) {
      if (!isAgent(agent) || !tokens.keyOf(agent, key) || !localTab(tabId)) return null;
      const config = read();
      if (!config?.agents?.[agent]?.enabled) return null;
      const status = listener();
      if (status?.state !== 'listening' || status.port !== config.port) return null;
      return { token: tokens.issue(agent, tabId, procId), args: launchArgs(agent, `http://127.0.0.1:${config.port}/mcp`) };
    },
    /** @param {string} agent @param {string} tabId @param {string} procId @param {unknown} key */
    release(agent, tabId, procId, key) {
      if (isAgent(agent) && tokens.keyOf(agent, key)) tokens.release(agent, tabId, procId);
    },
  };
}

module.exports = { AgentTokens, agentLauncher, agents, callerOf, clientIds, isAgent, keyEnv, launchArgs, names, perTab,
  serverName, tokenEnv, withAgents, withParent };
