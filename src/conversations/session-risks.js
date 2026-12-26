const { t } = require('../i18n');
const { AGENTS } = require('../agents/agents');

// A tab's most urgent badge can be an error while another conversation is still working.
// Stopping must consider every busy conversation, including those from another provider.
// Background commands that outlive a finished turn stop with the tab too.
function sessionRisks(conversations) {
  const seen = new Set();
  const risks = conversations.flatMap(({ agent, state }) => {
    if (state !== 'working' && state !== 'waiting') return [];
    const key = `${agent}:${state}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const name = AGENTS[agent].short;
    return [state === 'working'
      ? t('{agent} is working. The turn in progress will be interrupted.', { agent: name })
      : t('{agent} is waiting for approval. The turn in progress will be interrupted.', { agent: name })];
  });
  const background = new Map();
  for (const { agent, background: count } of conversations) {
    if (count) background.set(agent, (background.get(agent) || 0) + count);
  }
  for (const [agent, count] of background) {
    const name = AGENTS[agent].short;
    risks.push(count === 1
      ? t('{agent} is running a background command. It will stop.', { agent: name })
      : t('{agent} is running {count} background commands. They will stop.', { agent: name, count }));
  }
  return risks;
}

module.exports = { sessionRisks };
