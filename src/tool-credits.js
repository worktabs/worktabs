// Loaded by the dialog and header pages, and required by the downloaders and IPC.
// Add a sponsor URL only when the project publishes a funding destination.
/** @type {Record<string, { name: string, repo: string, license: string, version?: string, sponsor?: string }>} */
const toolCredits = {
  server: { name: 'code-server', repo: 'coder/code-server', license: 'MIT' },
  office: { name: 'What’s My Agent Doing', repo: 'Charonyuu/whatsmyagentdoing', version: '0.8.4', license: 'MIT' },
  rungraph: { name: 'Rungraph', repo: 'fayzan123/rungraph', version: '0.8.1', license: 'MIT' },
  zoetrope: { name: 'Zoetrope', repo: 'furkankly/zoetrope', version: '0.2.0', license: 'MIT' },
};

// Never pass a URL from a renderer to the shell.
function toolUrl(id, action) {
  if (typeof id !== 'string' || !Object.hasOwn(toolCredits, id)) return null;
  const tool = toolCredits[id];
  if (action === 'repo') return 'https://github.com/' + tool.repo;
  if (action === 'sponsor' && tool.sponsor?.startsWith('https://')) return tool.sponsor;
  return null;
}

if (typeof module === 'object') module.exports = { toolCredits, toolUrl };
