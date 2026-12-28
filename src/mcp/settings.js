// What the Local MCP page in Settings reads and changes. Every change is
// written to local-mcp.json at once. The listener reads that file on each
// request, so turning access off, revoking a token or changing what a
// client may do applies without a restart. Only starting the listener or
// moving it to another port needs one. Each agent with local MCP gets its own
// switch: Worktabs connects the processes it launches (agent-tokens.js).
const crypto = require('node:crypto');
const http = require('node:http');
const { inspectGrants, validGrants, presets, agentPresets } = require('./grants');
const { expandGrants, presetActions } = require('./access');
const { destinationTools } = require('./destinations');
const { replaceFileSync } = require('../replace-file');
const { mcpAgents, mcpOf } = require('../agents/providers');

const defaultPort = 48741;

/**
 * @typedef {{ port: number, state: 'starting' | 'listening' | 'failed', code: string | null }} ListenerStatus
 * @typedef {{ id: string, token: string }} Issued
 * @typedef {{ agent: string, tabId: string, procId: string }} AgentProc
 */

/** @param {string} value */
function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'client';
}

/** @param {unknown} value */
function validName(value) {
  return typeof value === 'string' && !!value.trim() && value.trim().length <= 64 && !/[\x00-\x1f\x7f]/.test(value);
}

/** @param {unknown} value */
function validPort(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 1024 && /** @type {number} */ (value) <= 65535;
}

/**
 * One JSON-RPC request to the listener, as a client would send it.
 * @param {number} port
 * @param {string | null} token
 * @param {object} message
 * @returns {Promise<{ status: number, body: any }>}
 */
function post(port, token, message) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/mcp', timeout: 5000,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (text.length < 1024 * 1024) text += chunk; });
      res.on('end', () => {
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { /* Reported as an unexpected reply. */ }
        resolve({ status: res.statusCode || 0, body });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(JSON.stringify(message));
  });
}

class LocalMcpSettings {
  /**
   * @param {{ file: string, controlPort?: number | string | null, tabs: Map<string, any>,
   *   discover: { conversations: (client: any, action: string) => Iterable<any> },
   *   listener: () => ListenerStatus | null, random?: (size: number) => Buffer, request?: typeof post,
   *   tokens?: InstanceType<typeof import('./agent-tokens').AgentTokens> | null, agentProcs?: () => AgentProc[] }} options
   *   agentProcs: the agents' processes running now in the tabs whose agents Worktabs connects
   */
  constructor({ file, controlPort = null, tabs, discover, listener, random = crypto.randomBytes, request = post,
    tokens = null, agentProcs = () => [] }) {
    this.file = file;
    this.controlPort = Number(controlPort) || null;
    this.tabs = tabs;
    this.discover = discover;
    this.listener = listener;
    this.random = random;
    this.request = request;
    this.tokens = tokens;
    this.agentProcs = agentProcs;
  }

  /** Refuse to rewrite a file Worktabs cannot read: it may hold hand-made grants. */
  load() {
    const read = inspectGrants(this.file);
    if (read.status === 'invalid') throw new Error('invalid');
    return read.config ? structuredClone(read.config) : { enabled: false, port: defaultPort, clients: [] };
  }

  /** @param {any} config */
  save(config) {
    if (!validGrants(config)) throw new Error('invalid');
    replaceFileSync(this.file, JSON.stringify(config, null, 2) + '\n');
  }

  /** @param {any} config */
  issue(config) {
    let token;
    let tokenHash;
    do {
      token = this.random(32).toString('hex');
      tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    } while (config.clients.some(/** @param {any} c */ c => c.tokenHash === tokenHash));
    return { token, tokenHash };
  }

  /**
   * @param {any} config
   * @param {string} name
   * @param {string} preset
   * @param {string} read
   * @returns {Issued}
   */
  add(config, name, preset, read) {
    if (!validName(name) || !presets.includes(preset)) throw new Error('invalid');
    const base = slug(name.trim());
    let id = base;
    for (let n = 2; config.clients.some(/** @param {any} c */ c => c.id === id); n++) id = base + '-' + n;
    const { token, tokenHash } = this.issue(config);
    config.clients.push({ id, name: name.trim(), tokenHash, read, access: { preset, exclude: [] } });
    return { id, token };
  }

  /** @param {any} config @param {string} id */
  client(config, id) {
    const client = config.clients.find(/** @param {any} c */ c => c.id === id);
    if (!client) throw new Error('missing');
    return client;
  }

  status() {
    const read = inspectGrants(this.file);
    const config = read.config;
    const enabled = !!config && config.enabled !== false;
    const port = config?.port ?? defaultPort;
    const listener = this.listener();
    let state = 'off';
    if (read.status === 'invalid') state = 'invalid';
    else if (enabled) {
      if (port === this.controlPort) state = 'control-port';
      else if (listener?.port === port && listener.state === 'listening') state = 'listening';
      else if (listener?.port === port && listener.state === 'failed') state = listener.code === 'EADDRINUSE' ? 'port-in-use' : 'failed';
      else if (listener?.port === port) state = 'starting';
      else state = 'restart';
    }
    const expanded = config ? expandGrants(config, this.tabs) : { clients: [] };
    return {
      file: read.status, enabled, port, defaultPort, state,
      endpoint: `http://127.0.0.1:${port}/mcp`,
      clients: (config?.clients || []).map(/** @param {any} client */ client => ({
        id: client.id, name: client.name || client.id,
        managed: !client.access,
        preset: client.access?.preset ?? null, read: client.read ?? 'status',
        exclude: client.access?.exclude ?? [],
        visible: this.visible(expanded.clients.find(/** @param {any} c */ c => c.id === client.id)),
      })),
      agents: Object.fromEntries(mcpAgents().map(agent => [agent, this.agentStatus(config, agent)])),
    };
  }

  /**
   * The words of each agent's card and setup help, for the page to show with `status`: a page
   * cannot ask an agent's module. It puts the token in place of {token} in `setup`.
   * @param {{ endpoint: string, agents: Record<string, { earlier: number }> }} status
   */
  agentWords({ endpoint, agents }) {
    return Object.fromEntries(Object.entries(agents).map(([agent, { earlier }]) => {
      const { settings, setup } = mcpOf(agent);
      return [agent, { allow: settings.allow(), off: settings.off(), earlier: settings.earlier(earlier), none: settings.none(),
        where: setup.where(), setup: setup.text(endpoint, '{token}') }];
    }));
  }

  /**
   * An agent's switch, and which of its processes have access. A process started before the
   * agent was turned on has none until it starts again: Claude Code in a new conversation,
   * Codex when its tab restarts.
   * @param {any} config @param {string} agent
   */
  agentStatus(config, agent) {
    const saved = config?.agents?.[agent];
    const holders = this.tokens ? this.tokens.holders(agent) : [];
    const held = new Set(holders.map(h => h.tabId + '\0' + h.procId));
    const running = this.agentProcs().filter(p => p.agent === agent);
    return {
      enabled: !!saved?.enabled,
      preset: saved?.access.preset ?? 'view', read: saved ? saved.read ?? 'status' : 'overview',
      exclude: saved?.access.exclude ?? [],
      connected: holders.length,
      earlier: running.filter(p => !held.has(p.tabId + '\0' + p.procId)).length,
    };
  }

  /** @param {any} client */
  visible(client) {
    const repositories = new Set();
    let workspaces = 0;
    for (const scope of client.workspaces) {
      if (!scope.actions.includes('list_workspaces')) continue;
      for (const tab of this.tabs.values()) {
        if (tab.folder !== scope.folder) continue;
        workspaces++;
        if (tab.repo) repositories.add(tab.repo);
      }
    }
    let conversations = 0;
    let waiting = 0;
    for (const item of this.discover.conversations(client, 'list_conversations')) {
      conversations++;
      if (item.row.display?.state === 'waiting') waiting++;
    }
    const actions = new Set([...client.workspaces.flatMap(/** @param {any} s */ s => s.actions),
      ...(client.access ? presetActions[/** @type {keyof typeof presetActions} */ (client.access.preset)] : [])]);
    return { repositories: repositories.size, workspaces, conversations, waiting,
      tools: ['list_workspaces', 'list_conversations', 'send_message'].filter(name => actions.has(name)).length +
        destinationTools(client).length + Number(client.read === 'recent' && actions.has('list_conversations')) };
  }

  /**
   * Turning on creates no client: the agents have their own switches, and
   * a client is only for another program. Turning off also drops the
   * agents' tokens, so their sessions need to start again after turning on.
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    const config = this.load();
    config.enabled = !!enabled;
    this.save(config);
    if (!enabled) this.tokens?.dropAll();
    return {};
  }

  /**
   * Turns an agent on or off, or changes what it may do. Off keeps its
   * access for the next time and drops its tokens at once.
   * @param {string} agent
   * @param {{ enabled?: boolean, preset?: string, read?: string, exclude?: string[] }} changes
   */
  setAgent(agent, changes) {
    if (!mcpOf(agent)) throw new Error('invalid');
    const config = this.load();
    const saved = config.agents?.[agent];
    const preset = changes.preset ?? saved?.access.preset ?? 'view';
    const exclude = changes.exclude ?? saved?.access.exclude ?? [];
    if (!agentPresets.includes(preset) || !Array.isArray(exclude) || !exclude.every(item => typeof item === 'string')) throw new Error('invalid');
    const enabled = changes.enabled ?? saved?.enabled ?? false;
    const read = changes.read ?? (saved ? saved.read ?? 'status' : 'overview');
    config.agents = { ...config.agents, [agent]: { enabled: !!enabled, read, access: { preset, exclude: [...new Set(exclude)] } } };
    this.save(config);
    if (!enabled) this.tokens?.dropAgent(agent);
    return {};
  }

  /** For "Open local-mcp.json": a missing file is written off, as Settings would. */
  ensureFile() {
    const read = inspectGrants(this.file);
    if (read.status === 'missing') this.save(this.load());
    return this.file;
  }

  /** @param {number} port */
  setPort(port) {
    if (!validPort(port) || port === this.controlPort) throw new Error('port');
    const config = this.load();
    config.port = port;
    this.save(config);
    return {};
  }

  /** @param {string} name @param {string} preset */
  addClient(name, preset, read = 'overview') {
    const config = this.load();
    const issued = this.add(config, name, preset, read);
    this.save(config);
    return { issued };
  }

  /**
   * Entries made by hand keep their scopes. Settings changes only their name.
   * @param {string} id
   * @param {{ name?: string, preset?: string, read?: string, exclude?: string[] }} changes
   */
  updateClient(id, changes) {
    const config = this.load();
    const client = this.client(config, id);
    if (changes.name !== undefined) {
      if (!validName(changes.name)) throw new Error('invalid');
      client.name = changes.name.trim();
    }
    if (changes.preset !== undefined || changes.exclude !== undefined || changes.read !== undefined) {
      if (!client.access) throw new Error('managed');
      if (changes.read !== undefined) client.read = changes.read;
      const preset = changes.preset ?? client.access.preset;
      const exclude = changes.exclude ?? client.access.exclude;
      if (!presets.includes(preset) || !Array.isArray(exclude) || !exclude.every(item => typeof item === 'string')) throw new Error('invalid');
      client.access = { preset, exclude: [...new Set(exclude)] };
    }
    this.save(config);
    return {};
  }

  /** @param {string} id */
  rotate(id) {
    const config = this.load();
    const client = this.client(config, id);
    const { token, tokenHash } = this.issue(config);
    client.tokenHash = tokenHash;
    this.save(config);
    return { issued: { id, token } };
  }

  /** @param {string} id */
  removeClient(id) {
    const config = this.load();
    this.client(config, id);
    config.clients = config.clients.filter(/** @param {any} c */ c => c.id !== id);
    this.save(config);
    return {};
  }

  /**
   * Checks a client's connection the way the client would, without sending
   * a message or waking a tab. With no token, it checks that the listener
   * answers and refuses a request without one, and what the client would see.
   * @param {string} id
   * @param {string | null} [token]
   */
  async test(id, token = null) {
    const status = this.status();
    const client = status.clients.find(c => c.id === id);
    if (!client) return { result: 'missing' };
    if (status.state !== 'listening') return { result: status.state };
    if (token !== null) {
      token = token.trim().replace(/^Bearer\s+/i, '');
      const config = inspectGrants(this.file).config;
      const stored = config?.clients.find(/** @param {any} c */ c => c.id === id);
      if (!/^[0-9a-f]{64}$/i.test(token) || !stored ||
          crypto.createHash('sha256').update(token).digest('hex') !== stored.tokenHash) return { result: 'wrong-token' };
    }
    const call = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    try {
      if (token === null) {
        const { status: code } = await this.request(status.port, null, call(1, 'ping'));
        if (code !== 401) return { result: 'unexpected' };
        return { result: 'ok', authenticated: false, ...client.visible };
      }
      const replies = [];
      for (const [n, method, params] of /** @type {[number, string, any][]} */ ([
        [1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'worktabs-settings', version: '1' } }],
        [2, 'tools/list'], [3, 'tools/call', { name: 'list_workspaces' }], [4, 'tools/call', { name: 'list_conversations' }],
      ])) {
        if (n > 2 && !replies[1].tools.some(/** @param {any} t */ t => t.name === params.name)) { replies.push(null); continue; }
        const reply = await this.request(status.port, token, call(n, method, params));
        if (reply.status === 401) return { result: 'unauthorized' };
        if (reply.status !== 200 || !reply.body?.result || reply.body.result.isError) return { result: 'unexpected' };
        replies.push(reply.body.result);
      }
      const parse = /** @param {any} result */ result => result ? JSON.parse(result.content[0].text) : [];
      const workspaces = parse(replies[2]);
      const conversations = parse(replies[3]);
      return { result: 'ok', authenticated: true, tools: replies[1].tools.length,
        workspaces: workspaces.length, repositories: new Set(workspaces.map(/** @param {any} w */ w => w.repository).filter(Boolean)).size,
        conversations: conversations.length,
        waiting: conversations.filter(/** @param {any} c */ c => c.attention?.state === 'waiting').length };
    } catch (error) {
      return { result: /** @type {any} */ (error).code === 'ECONNREFUSED' ? 'not-listening' : 'unexpected' };
    }
  }
}

module.exports = { LocalMcpSettings, defaultPort };
