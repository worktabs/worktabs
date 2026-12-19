// The client settings the Local MCP page offers to copy. The page loads this as a plain script;
// the tests require it.

/**
 * What to put in each client's own MCP settings. Never shared or project files: the token is a
 * credential.
 * @param {'claude' | 'codex' | 'other'} kind
 * @param {string} endpoint
 * @param {string} token
 */
function mcpSetup(kind, endpoint, token) {
  if (kind === 'claude') {
    return JSON.stringify({ worktabs: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } } }, null, 2);
  }
  if (kind === 'codex') {
    return `[mcp_servers.worktabs]\nurl = "${endpoint}"\nhttp_headers = { Authorization = "Bearer ${token}" }`;
  }
  return `URL: ${endpoint}\nAuthorization: Bearer ${token}`;
}

if (typeof module === 'object') module.exports = { mcpSetup };
