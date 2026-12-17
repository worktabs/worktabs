const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const actions = new Set(['list_workspaces', 'list_conversations', 'send_message', 'start_conversation', 'create_worktree', 'return_events']);
const name = /^[a-zA-Z0-9_-]{1,64}$/;
const selector = /^(claude|codex):[a-zA-Z0-9_-]{1,200}$/;

function onlyKeys(value, keys) {
  return value && Object.keys(value).every(key => keys.includes(key));
}

function assignmentScope(scope) {
  if (scope.actions.includes('return_events') && !scope.actions.includes('start_conversation')) return false;
  if (scope.actions.includes('start_conversation')) {
    if (scope.conversations !== '*' || !Array.isArray(scope.providers) || !scope.providers.length ||
        !scope.providers.every(p => ['codex', 'claude'].includes(p))) return false;
  } else if (scope.providers !== undefined) return false;
  const checkout = scope.checkout;
  if (!scope.actions.includes('create_worktree')) return checkout === undefined;
  return onlyKeys(checkout, ['repository', 'branch']) && typeof checkout.repository === 'string' &&
    name.test(checkout.repository) && typeof checkout.branch === 'string' &&
    /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,120}$/.test(checkout.branch);
}

function validParent(client) {
  const parent = client.parent;
  if (!parent) return parent === undefined && !client.workspaces.some(s =>
    s.actions.includes('start_conversation') || s.actions.includes('create_worktree'));
  return onlyKeys(parent, ['workspace', 'conversation']) &&
    typeof parent.conversation === 'string' && selector.test(parent.conversation) &&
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
      scope.conversations.every(item => typeof item === 'string' && selector.test(item))));
}

function validClients(clients) {
  const unique = (rows, key) => new Set(rows.map(row => row[key])).size === rows.length;
  return Array.isArray(clients) && clients.length > 0 && clients.every(client =>
    onlyKeys(client, ['id', 'tokenHash', 'workspaces', 'parent']) && typeof client.id === 'string' && name.test(client.id) &&
    typeof client.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(client.tokenHash) &&
    Array.isArray(client.workspaces) && client.workspaces.every(validScope) && validParent(client) &&
    unique(client.workspaces, 'alias') && unique(client.workspaces, 'folder')) &&
    unique(clients, 'id') && unique(clients, 'tokenHash');
}

// Only a digest goes in the app profile. No access on incomplete saves,
// removal, duplicate credentials or an unsupported permission.
function readGrants(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return null;
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
    if (onlyKeys(data, ['port', 'clients']) && Number.isInteger(data.port) && data.port > 0 && data.port <= 65535 && validClients(data.clients)) return data;
  } catch {
    // No file is the default.
  }
  return null;
}

function authenticate(read, port, authorization) {
  const match = /^Bearer ([0-9a-f]{64})$/i.exec(authorization || '');
  if (!match) return null;
  const config = read();
  if (!config || config.port !== port) return null;
  const hash = crypto.createHash('sha256').update(match[1]).digest();
  return config.clients.find(client => crypto.timingSafeEqual(Buffer.from(client.tokenHash, 'hex'), hash)) || null;
}

module.exports = { readGrants, authenticate };
