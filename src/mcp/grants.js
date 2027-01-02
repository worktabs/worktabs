const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withParent } = require('./agent-tokens');
const { mcpAgents, mcpOf, providerOf } = require('../agents/providers');

const actions = new Set(['list_workspaces', 'list_conversations', 'send_message', 'start_conversation', 'create_worktree', 'return_events']);
const name = /^[a-zA-Z0-9_-]{1,64}$/;
// "<agent>:<conversation ID>", of an agent that takes part in local MCP.
const selector = /^([^:]*):[a-zA-Z0-9_-]{1,200}$/;
const selectorAgent = value => selector.exec(value)?.[1];
const presets = ['view', 'send'];
// Git checks a branch name as well. This keeps options and odd characters out first.
const branchName = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,120}$/;
// Delegating needs a parent conversation to report to. Worktabs knows it only for the agents it
// launched (agent-tokens.js callerOf), never for another program.
const agentPresets = [...presets, 'delegate'];

function onlyKeys(value, keys) {
  return value && Object.keys(value).every(key => keys.includes(key));
}

function assignmentScope(scope) {
  if (scope.actions.includes('return_events') && !scope.actions.includes('start_conversation')) return false;
  if (scope.actions.includes('start_conversation')) {
    if (scope.conversations !== '*' || !Array.isArray(scope.providers) || !scope.providers.length ||
        !scope.providers.every(agent => providerOf(agent)?.mcp)) return false;
  } else if (scope.providers !== undefined) return false;
  const checkout = scope.checkout;
  if (!scope.actions.includes('create_worktree')) return checkout === undefined;
  return onlyKeys(checkout, ['repository', 'branch']) && typeof checkout.repository === 'string' &&
    name.test(checkout.repository) && typeof checkout.branch === 'string' && branchName.test(checkout.branch);
}

function validParent(client) {
  const parent = client.parent;
  if (!parent) return parent === undefined && !client.workspaces.some(s =>
    s.actions.includes('start_conversation') || s.actions.includes('create_worktree'));
  return onlyKeys(parent, ['workspace', 'conversation']) &&
    typeof parent.conversation === 'string' && mcpOf(selectorAgent(parent.conversation)) &&
    client.workspaces.some(s => s.alias === parent.workspace && s.actions.includes('list_conversations') &&
      (s.conversations === '*' || s.conversations.includes(parent.conversation)));
}

// Match the spelling stored by Worktabs, including case. Resolving a path
// on disk would risk waking a distribution just to decide what to list.
function validScope(scope) {
  return onlyKeys(scope, ['folder', 'alias', 'actions', 'conversations', 'providers', 'checkout']) &&
    typeof scope.folder === 'string' && path.isAbsolute(scope.folder) &&
    typeof scope.alias === 'string' && name.test(scope.alias) &&
    Array.isArray(scope.actions) && scope.actions.length > 0 && scope.actions.every(action => actions.has(action)) &&
    assignmentScope(scope) && (!scope.actions.includes('send_message') || scope.actions.includes('list_conversations')) &&
    (scope.conversations === '*' || (Array.isArray(scope.conversations) &&
      scope.conversations.every(item => typeof item === 'string' && providerOf(selectorAgent(item))?.mcp)));
}

const unique = (rows, key) => new Set(rows.map(row => key ? row[key] : row)).size === rows.length;

// Settings writes access by exclusion. Worktabs expands it for each request
// against the tabs open then, so later worktrees and clones are included.
function validAccess(access, allowed = presets) {
  return onlyKeys(access, ['preset', 'exclude']) && allowed.includes(access.preset) &&
    Array.isArray(access.exclude) && access.exclude.length <= 1000 &&
    access.exclude.every(folder => typeof folder === 'string' && folder.length <= 4096 && path.isAbsolute(folder)) &&
    unique(access.exclude);
}

// This level applies to all granted conversations, including individually selected ones.
const validRead = read => read === undefined || ['status', 'overview', 'recent'].includes(read);

function validClient(client) {
  if (!onlyKeys(client, ['id', 'name', 'tokenHash', 'workspaces', 'parent', 'access', 'read']) || !validRead(client.read) ||
      typeof client.id !== 'string' || !name.test(client.id) ||
      typeof client.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(client.tokenHash)) return false;
  if (client.name !== undefined && !(typeof client.name === 'string' && client.name.trim() &&
      client.name.length <= 64 && !/[\x00-\x1f\x7f]/.test(client.name))) return false;
  if (client.access !== undefined) return client.workspaces === undefined && client.parent === undefined && validAccess(client.access);
  return Array.isArray(client.workspaces) && client.workspaces.every(validScope) && validParent(client) &&
    unique(client.workspaces, 'alias') && unique(client.workspaces, 'folder');
}

function validClients(clients) {
  return Array.isArray(clients) && clients.every(validClient) && unique(clients, 'id') && unique(clients, 'tokenHash');
}

// The agents Worktabs connects by itself (agent-tokens.js). No token or digest is stored: each
// launch gets its own, kept in memory.
function validAgents(agents) {
  return agents === undefined || (!!agents && typeof agents === 'object' && !Array.isArray(agents) &&
    onlyKeys(agents, mcpAgents()) && Object.values(agents).every(agent =>
      !!agent && typeof agent === 'object' && onlyKeys(agent, ['enabled', 'access', 'read']) && validRead(agent.read) &&
      typeof agent.enabled === 'boolean' && validAccess(agent.access, agentPresets)));
}

/** @param {any} data */
function validGrants(data) {
  return onlyKeys(data, ['enabled', 'port', 'clients', 'agents']) && (data.enabled === undefined || typeof data.enabled === 'boolean') &&
    Number.isInteger(data.port) && data.port > 0 && data.port <= 65535 && validClients(data.clients) && validAgents(data.agents);
}

/**
 * Reads the file whether or not local MCP is on. Settings needs to tell a
 * missing file from one it must not overwrite.
 * @param {string} file
 * @returns {{ status: 'missing' | 'invalid' | 'ok', config?: any }}
 */
function inspectGrants(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    return { status: /** @type {any} */ (error).code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  try {
    if (!stat.isFile() || stat.size > 256 * 1024) return { status: 'invalid' };
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
    if (validGrants(data)) return { status: 'ok', config: data };
  } catch {
    // Treated as invalid below.
  }
  return { status: 'invalid' };
}

// Only a digest goes in the app profile. No access on incomplete saves,
// removal, duplicate credentials, an unsupported permission or when turned
// off. A file without "enabled" predates Settings and stays on.
function readGrants(file) {
  const { config } = inspectGrants(file);
  return config && config.enabled !== false ? config : null;
}

/**
 * The client a bearer token belongs to: one in local-mcp.json, or the agent whose process
 * Worktabs gave the token, while that agent is on (agent-tokens.js).
 * @param {() => any} read
 * @param {number} port
 * @param {string | undefined} authorization
 * @param {InstanceType<typeof import('./agent-tokens').AgentTokens> | null} [tokens]
 * @param {((holder: import('./agent-tokens').Holder, message: any) => import('./agent-tokens').Caller | null) | null} [caller]
 *   the conversation that makes the request, which becomes its client's parent
 * @param {any} [message] the JSON-RPC request, once read
 */
function authenticate(read, port, authorization, tokens = null, caller = null, message = null) {
  const match = /^Bearer ([0-9a-f]{64})$/i.exec(authorization || '');
  if (!match) return null;
  const config = read();
  if (!config || config.port !== port) return null;
  const hash = crypto.createHash('sha256').update(match[1]).digest();
  const client = config.clients.find(client => !client.agent && crypto.timingSafeEqual(Buffer.from(client.tokenHash, 'hex'), hash));
  if (client) return client;
  const holder = tokens?.match(hash);
  const agent = holder && config.clients.find(client => client.agent === holder.agent);
  // The agent's client as configured, plus the calling conversation as its parent: delivery
  // rebuilds the same client to compare it with the current grant.
  return agent ? withParent(agent, caller?.(holder, message)) : null;
}

module.exports = { readGrants, inspectGrants, validGrants, authenticate, presets, agentPresets, branchName };
