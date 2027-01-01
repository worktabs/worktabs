// What each agent is called: `label` as the product's name, `short` in running text. A file of
// its own, with no requires: the pages load it as a plain script (their index.html), and
// agents.js builds its list from it.
const AGENT_NAMES = {
  claude: { label: 'Claude Code', short: 'Claude' },
  codex: { label: 'Codex', short: 'Codex' },
  antigravity: { label: 'Antigravity', short: 'Antigravity' },
};

if (typeof module === 'object') module.exports = { AGENT_NAMES };
