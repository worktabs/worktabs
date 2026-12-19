// Stateless Streamable HTTP on its own loopback listener. No development
// handlers, browser origins, prompts, session cookies or token files.
const http = require('node:http');
const path = require('node:path');
const { readGrants, authenticate } = require('./grants');
const { expandGrants } = require('./access');
const { callerOf, withAgents } = require('./agent-tokens');
const { discovery } = require('./discovery');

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
      return ok({ tools: tools.map(({ name, description, inputSchema }) => ({
        name, description, inputSchema: inputSchema || { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: !inputSchema },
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

function createMcpServer(read, tools, tokens = null, caller = null) {
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const reject = status => {
      res.writeHead(status, { Connection: 'close' }).end();
      req.resume();
    };
    const port = req.socket.localPort;
    if (req.headers.origin !== undefined || req.headers.host !== '127.0.0.1:' + port ||
        req.headersDistinct.host?.length !== 1) return reject(403);
    if (req.url !== '/mcp') return reject(404);
    const grant = (message = null) => authenticate(read, port, req.headers.authorization, tokens, caller, message);
    if (req.headersDistinct.authorization?.length !== 1 || !grant()) return reject(401);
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
      // Which Codex thread makes a tool call is known once its wrapper reports the call, which
      // can come just after the call itself (AgentTokens.waitCall).
      const holder = tokens?.holderOf(req.headers.authorization);
      if (holder?.agent === 'codex' && message?.method === 'tools/call') {
        await tokens?.waitCall(holder.tabId, holder.procId, message.params?._meta?.callId);
      }
      // A client can keep the body open across a revocation.
      const client = grant(message);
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
  const read = () => expandGrants(withAgents(readGrants(file), tokens), tabs);
  const port = read()?.port;
  if (!port || port === Number(controlPort)) return;
  const discover = discovery(tabs, sessions);
  const { Delivery } = require('./delivery');
  const { ClaudeInboxes } = require('./claude-inbox');
  const delivery = runtime && new Delivery({ ...runtime, read, port, discover, claude: new ClaudeInboxes() });
  const { Assignments } = require('./assignments');
  const assignments = delivery && new Assignments({ delivery, tabs, sessions, runtime,
    file: path.join(path.dirname(file), 'mcp-assignments.json') });
  const server = createMcpServer(read, client => [
    ...discover.tools(client, delivery), ...(assignments ? assignments.tools(client) : []),
  ], tokens, (holder, message) => callerOf(sessions, tabs, holder, message, tokens));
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
    const remember = (tabId, proc, sessionId, inbox, source) => delivery.claude.remember(tabId, proc, sessionId, inbox, source);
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
      runtime.hooks.on?.('claude-inbox', remember);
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
      runtime.hooks.off?.('claude-inbox', remember);
      for (const tabId of tabs.keys()) { delivery.clear(tabId); assignments.clear(tabId); }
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

module.exports = { createMcpServer, startLocalMcp, listenerStatus };
