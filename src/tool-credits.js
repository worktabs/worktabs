// Loaded by the dialog and header pages, and required by the downloaders and IPC.
// Add a sponsor URL only when the project publishes a funding destination.
/** @type {Record<string, { name: string, repo: string, license: string, sponsor?: string }>} */
const toolCredits = {
  server: { name: 'code-server', repo: 'coder/code-server', license: 'MIT' },
  office: { name: 'What’s My Agent Doing', repo: 'Charonyuu/whatsmyagentdoing', license: 'MIT' },
  rungraph: { name: 'Rungraph', repo: 'fayzan123/rungraph', license: 'MIT' },
  zoetrope: { name: 'Zoetrope', repo: 'furkankly/zoetrope', license: 'MIT' },
};

// Never pass a URL from a renderer to the shell.
function toolUrl(id, action) {
  if (typeof id !== 'string' || !Object.hasOwn(toolCredits, id)) return null;
  const tool = toolCredits[id];
  if (action === 'source') {
    const pin = require('./harness/visualizers.json')[id];
    return pin ? `https://github.com/${tool.repo}/tree/${pin.commit}` : null;
  }
  if (action === 'repo') return 'https://github.com/' + tool.repo;
  if (action === 'sponsor' && tool.sponsor?.startsWith('https://')) return tool.sponsor;
  return null;
}

if (typeof module === 'object') module.exports = { toolCredits, toolUrl };
