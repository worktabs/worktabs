// The client settings the Local MCP page offers to copy. The page loads this as a plain script;
// the tests require it.

/**
 * What to put in another program's own MCP settings. Never shared or project files: the token is a
 * credential.
 * @param {string | undefined} own the form of an agent's own settings file, with {token} where the
 *   token goes (LocalMcpSettings.agentWords), or none for any other program
 * @param {string} endpoint
 * @param {string} token
 */
function mcpSetup(own, endpoint, token) {
  return own === undefined ? `URL: ${endpoint}\nAuthorization: Bearer ${token}` : own.replace('{token}', () => token);
}

if (typeof module === 'object') module.exports = { mcpSetup };
