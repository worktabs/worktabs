const { t } = require('../../i18n');

// Google's hub shares MCP settings across conversations. A manual client can connect,
// but its token cannot identify a parent or confirm submission of a draft.
/** @type {import('../providers').DraftMcpRules} */
module.exports = {
  draftOnly: true,
  setup: {
    where: () => t('Add to "mcpServers" in ~/.gemini/config/mcp_config.json. This grants access across Antigravity projects.'),
    text: (endpoint, token) => JSON.stringify({ worktabs: { serverUrl: endpoint,
      headers: { Authorization: 'Bearer ' + token } } }, null, 2),
  },
};
