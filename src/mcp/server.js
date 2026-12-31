// Stateless Streamable HTTP on its own loopback listener. No development
// handlers, browser origins, prompts, session cookies or token files.
const http = require('node:http');
const path = require('node:path');
const { readGrants, authenticate } = require('./grants');
const { expandGrants, settleGrants } = require('./access');
const { excludedFolders } = require('./excluded-folders');
const { callerOf, withAgents } = require('./agent-tokens');
const { discovery } = require('./discovery');
const { destinations } = require('./destinations');
const { mcpAgents, mcpOf } = require('../agents/providers');

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const limit = 16 * 1024;
const object = value => value && typeof value === 'object' && !Array.isArray(value);

async function respond(message, tools) {
  const { id, method, params } = message || {};
  const valid = typeof id === 'string' || Number.isSafeInteger(id);
  const failure = (code, reason) => ({ jsonrpc: '2.0', id: valid ? id : null, error: { code, message: reason } });
  if (message?.jsonrpc !== '2.0' || typeof method !== 'string' || !method ||
      (params !== undefined && !object(params)) || 'result' in message || 'error' in message) {
    return failure(-32600, 'Invalid request');
  }
  if (id === undefined) return null;
  if (!valid) return failure(-32600, 'Invalid request ID');
  const ok = result => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      if (typeof params?.protocolVersion !== 'string') return failure(-32602, 'Invalid protocol version');
      return ok({
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'worktabs', version: require('../../package.json').version },
      });
    case 'ping': return ok({});
    case 'tools/list':
      return ok({ tools: tools.map(({ name, description, inputSchema, readOnly }) => ({
        name, description, inputSchema: inputSchema || { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: readOnly ?? !inputSchema },
      })) });
    case 'tools/call': {
      const tool = tools.find(item => item.name === params?.name);
      const args = params?.arguments;
      const validArgs = tool?.valid ? object(args) && tool.valid(args)
        : args === undefined || (object(args) && !Object.keys(args).length);
      if (!tool || !validArgs) {
        return failure(-32602, 'Unknown tool or invalid arguments');
      }
      try {
        return ok({ content: [{ type: 'text', text: JSON.stringify(await tool.run(args)) }] });
      } catch {
        return ok({ isError: true, content: [{ type: 'text', text: 'Worktabs tool failed.' }] });
      }
    }
    default: return failure(-32601, 'Method not found');
  }
}

// `stored` gives the clients without what `read` adds for the open tabs, and `settled` waits until
// that can be told for one of them.
function createMcpServer(read, tools, tokens = null, caller = null, stored = read, settled = null) {
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const reject = status => {
      res.writeHead(status, { Connection: 'close' }).end();
      req.resume();
    };
    const port = req.socket.localPort;
    if (req.headers.origin !== undefined || req.headers.host !== '127.0.0.1:' + port ||
        req.headersDistinct.host?.length !== 1) return reject(403);
    if (req.url !== '/mcp') return reject(404);
    // Reading what a client may see starts lookups of its excluded folders, so the token comes first.
    const known = () => authenticate(stored, port, req.headers.authorization, tokens);
    if (req.headersDistinct.authorization?.length !== 1 || !known()) return reject(401);
    if (req.method !== 'POST') return reject(405);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reject(415);
    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && !versions.includes(String(version))) return reject(400);

    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= limit) chunks.push(chunk);
      else if (!res.writableEnded) reject(413);
    });
    req.on('end', async () => {
      if (bytes > limit) return;
      let message;
      try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { return reject(400); }
      // For some agents, which conversation makes a tool call is known once the wrapper reports
      // the call, which can come just after the call itself (AgentTokens.waitCall).
      const holder = tokens?.holderOf(req.headers.authorization);
      const awaitCaller = message?.method === 'tools/call' && mcpOf(holder?.agent)?.awaitCaller;
      if (awaitCaller) await awaitCaller(tokens, holder, message);
      // A client can keep the body open across a revocation.
      const holds = known();
      if (holds) await settled?.(holds);
      const client = holds && authenticate(read, port, req.headers.authorization, tokens, caller, message);
      if (!client) return reject(401);
      try {
        const reply = await respond(message, tools(client));
        if (!reply) return res.writeHead(202).end();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(reply));
      } catch {
        reject(500);
      }
    });
  });
}

/** @type {WeakMap<http.Server, { port: number, state: 'starting' | 'listening' | 'failed', code: string | null }>} */
const statuses = new WeakMap();

/**
 * Where a listener from startLocalMcp is, for Settings to tell a running
 * listener from one that needs a restart or could not take its port.
 * @param {http.Server | undefined} server
 */
function listenerStatus(server) {
  return server && statuses.get(server) || null;
}

/**
 * @param {InstanceType<typeof import('./agent-tokens').AgentTokens> | null} [tokens] the agents' launch tokens
 */
function startLocalMcp(file, controlPort, tabs, sessions, runtime = null, tokens = null) {
  const stored = () => withAgents(readGrants(file), tokens);
  const read = () => expandGrants(stored(), tabs);
  // Delivery and assignments check with this one that what they do may go on.
  const readInProgress = () => expandGrants(stored(), tabs, excludedFolders, true);
  const settled = () => settleGrants(stored()?.clients, tabs);
  const port = read()?.port;
  if (!port || port === Number(controlPort)) return;
  const discover = discovery(tabs, sessions);
  const { Delivery } = require('./delivery');
  // The inboxes of the agents whose sessions have their own, which last as long as the listener.
  const inboxes = new Map(mcpAgents().flatMap(agent => {
    const open = mcpOf(agent).delivery?.inboxes;
    return open ? [[agent, open()]] : [];
  }));
  const delivery = runtime && new Delivery({ ...runtime, read: readInProgress, settled, port, discover, inboxes });
  const { Assignments } = require('./assignments');
  const assignments = delivery && new Assignments({ delivery, tabs, sessions, runtime,
    file: path.join(path.dirname(file), 'mcp-assignments.json') });
  const network = runtime?.destinations && destinations({ tabs, ...runtime.destinations });
  const server = createMcpServer(read, client => [
    ...discover.tools(client, delivery), ...(assignments ? assignments.tools(client) : []), ...(network ? network.tools(client) : []),
  ], tokens, (holder, message) => callerOf(sessions, tabs, holder, message, tokens), stored, client => settleGrants([client], tabs));
  server.once('listening', () => server.once('close', sessions.trackExchanges()));
  if (delivery) {
    const submitted = assignments.submitted.bind(assignments);
    const { replies } = assignments;
    // A report can end a turn before the transcript confirms the assignment that started it.
    const capture = (...end) => { replies.capture(...end); assignments.ended(...end); };
    const schedule = () => replies.schedule();
    const changed = tabId => assignments.changed(tabId);
    const observe = (session, records) => delivery.observe(session, records);
    const observePeer = (session, records) => {
      delivery.observePeer(session, records);
      assignments.observePeer(session, records);
    };
    // Each inbox comes with a report the hook server passes on by its agent's own event.
    const remembers = [...delivery.inboxes.keys()].map(agent => [mcpOf(agent).delivery.event,
      (tabId, proc, sessionId, inbox, source) => delivery.inboxes.get(agent).remember(tabId, proc, sessionId, inbox, source)]);
    server.once('listening', () => {
      runtime.hooks.delivery = delivery;
      runtime.hooks.assignments = assignments;
      sessions.on('submitted', submitted);
      sessions.on('assignment-end', capture);
      sessions.on('change', schedule);
      sessions.on('change', changed);
      delivery.links.connected = schedule;
      schedule();
      sessions.on('transcript-attachments', observe);
      sessions.on('transcript-peer', observePeer);
      for (const [event, remember] of remembers) runtime.hooks.on?.(event, remember);
    });
    server.once('close', () => {
      runtime.hooks.delivery = null;
      runtime.hooks.assignments = null;
      sessions.off('submitted', submitted);
      sessions.off('assignment-end', capture);
      sessions.off('change', schedule);
      sessions.off('change', changed);
      delivery.links.connected = null;
      replies.closed = true;
      sessions.off('transcript-attachments', observe);
      sessions.off('transcript-peer', observePeer);
      for (const [event, remember] of remembers) runtime.hooks.off?.(event, remember);
      for (const tabId of tabs.keys()) { delivery.clear(tabId); assignments.clear(tabId); }
      assignments.ledger.close();
    });
  }
  const status = { port, state: /** @type {'starting' | 'listening' | 'failed'} */ ('starting'), code: /** @type {string | null} */ (null) };
  statuses.set(server, status);
  server.once('listening', () => { status.state = 'listening'; });
  server.on('error', error => {
    if (status.state === 'starting') Object.assign(status, { state: 'failed', code: /** @type {any} */ (error).code || null });
    console.error('Worktabs could not start the local MCP listener.');
  });
  server.listen(port, '127.0.0.1');
  return server;
}

// The largest reply passed back to a WSL agent: far above any tool result.
const replyLimit = 4 * 1024 * 1024;

/**
 * Sends a request that a WSL agent relayed (wsl-agent.js relayMcp) to the listener on `port`, as
 * its agent would have sent it, and resolves the reply to pass back. The listener checks it as
 * any other request: only the headers it reads go on.
 * @param {number} port
 * @param {{ headers?: Record<string, unknown>, body?: unknown }} request
 * @param {number} [timeout] creating a worktree waits for git
 * @returns {Promise<{ status: number, type?: string, body?: string }>}
 */
function forwardMcp(port, { headers = {}, body = '' }, timeout = 6 * 60 * 1000) {
  const text = typeof body === 'string' ? body : '';
  /** @type {Record<string, string | number>} */
  const sent = { 'Content-Length': Buffer.byteLength(text) };
  for (const name of ['authorization', 'content-type', 'mcp-protocol-version']) {
    if (typeof headers?.[name] === 'string') sent[name] = /** @type {string} */ (headers[name]);
  }
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: sent, timeout }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes <= replyLimit) chunks.push(chunk);
      });
      res.on('end', () => resolve(bytes > replyLimit ? { status: 502 } : {
        status: res.statusCode || 502,
        type: typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', () => resolve({ status: 502 }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 502 }));
    req.end(text);
  });
}

/**
 * Answers what a WSL distribution's agent asks (WslCodeServerManager 'ask'): its wrappers' token
 * requests, its agents' requests to local MCP, and whether a prompt being submitted carries a
 * message the user attached in Review (route prompt, as HookServer answers UserPromptSubmit on
 * this machine). It also links a Codex wrapper's delivery stream, which the agent holds, and takes
 * its receipts (routes deliveries and receipt, as HookServer takes /deliveries and /receipt here).
 * Only a token Worktabs gave an agent process of that distribution, in one of its tabs, goes on to
 * the listener.
 * @param {{ manager: { instances: Map<string, unknown>, procId: (pid: string) => string, mcpUrl: string | null,
 *     deliveryStream?: (link: number) => import('./links').Stream & { onClose: (fn: () => void) => void } },
 *   tokens: { holderOf: (authorization: unknown) => { tabId: string, procId: string } | null },
 *   hooks: { tokenAnswer: (route: string, tabId: unknown, procId: string, key: unknown, raw: string, url?: string | null) => { status: number, body?: string } },
 *   listener: () => { port: number, state: string } | null,
 *   localInput?: (tabId: string, input: any) => any }} options localInput: the hook input with
 *   the app's paths for the distribution's Linux paths (localHookInput)
 */
function wslRelay({ manager, tokens, hooks, listener, localInput = (_tabId, input) => input }) {
  /** @param {any} request @param {(reply: { status: number, type?: string, body?: string }) => void} reply */
  return (request, reply) => {
    if (request.route === 'mcp') {
      const holder = tokens.holderOf(request.headers?.authorization);
      if (!holder || !manager.instances.has(holder.tabId) || !holder.procId.startsWith(manager.procId(''))) return reply({ status: 401 });
      const status = listener();
      if (status?.state !== 'listening') return reply({ status: 503 });
      forwardMcp(status.port, request).then(reply);
      return;
    }
    if (request.route === 'prompt') {
      const delivery = /** @type {any} */ (hooks).delivery;
      if (typeof request.tab !== 'string' || !manager.instances.has(request.tab) || typeof request.proc !== 'string' || !delivery?.inbox.size) {
        return reply({ status: 204 });
      }
      let input;
      try { input = JSON.parse(String(request.body ?? '')); } catch { return reply({ status: 204 }); }
      if (input?.hook_event_name !== 'UserPromptSubmit') return reply({ status: 204 });
      Promise.resolve(delivery.context(request.tab, request.proc, localInput(request.tab, input)))
        .then((context) => reply(context ? { status: 200, type: 'application/json', body: JSON.stringify(context) } : { status: 204 }),
          () => reply({ status: 204 }));
      return;
    }
    if (request.route === 'deliveries' || request.route === 'receipt') {
      const links = /** @type {any} */ (hooks).delivery?.links;
      const known = typeof request.tab === 'string' && manager.instances.has(request.tab) && typeof request.proc === 'string';
      if (!links || !known || !manager.deliveryStream) return reply({ status: 404 });
      if (request.route === 'receipt') {
        const { id, status, turn, thread } = request.receipt || {};
        const ok = links.receipt(request.tab, request.proc, request.key, id, status, turn, thread);
        return reply({ status: ok ? 204 : 404 });
      }
      if (!Number.isInteger(request.link) || !links.authorized(request.tab, request.proc, request.key)) return reply({ status: 404 });
      const stream = manager.deliveryStream(request.link);
      const link = links.open(request.tab, request.proc, request.key, stream);
      if (!link) return reply({ status: 409 });
      stream.onClose(link.close);
      reply({ status: 200 });
      links.connected?.();
      return;
    }
    if (typeof request.tab !== 'string' || !manager.instances.has(request.tab) || typeof request.proc !== 'string') return reply({ status: 204 });
    reply(hooks.tokenAnswer(request.route, request.tab, request.proc, request.key, String(request.body ?? ''), manager.mcpUrl));
  };
}

module.exports = { createMcpServer, forwardMcp, startLocalMcp, listenerStatus, wslRelay };
