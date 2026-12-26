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
  const background = conversations.reduce((sum, { background = 0 }) => sum + background, 0);
  if (background === 1) risks.push(t('Claude is running a background command. It will stop.'));
  else if (background) risks.push(t('Claude is running {count} background commands. They will stop.', { count: background }));
  return risks;
}

module.exports = { sessionRisks };
