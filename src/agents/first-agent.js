// Ask before restoring tabs or preparing any extensions. Canceling must leave
// the next launch free to ask again, including after a failed settings write.
const { t } = require('../i18n');
const { AGENTS, extensionListForAgents } = require('./agents');

/**
 * @param {import('../config').Config} config
 * @param {(options: object) => Promise<{response: number, checkboxChecked: boolean}>} ask
 * @param {typeof import('../config').saveConfig} save
 */
async function chooseFirstAgent(config, ask, save) {
  if (!config.needsAgentChoice) return true;
  const { response, checkboxChecked } = await ask({
    message: t('Which agent should open in new tabs?'),
    detail: t('Worktabs installs extensions from Open VSX. You can change this later in Settings > Agents.'),
    checkboxLabel: t('Enable both agents'),
    buttons: [AGENTS.claude.label, AGENTS.codex.label, t('Quit')],
    cancelId: 2,
  });
  if (response !== 0 && response !== 1) return false;
  const defaultAgent = response === 0 ? 'claude' : 'codex';
  const agents = checkboxChecked ? ['claude', 'codex'] : [defaultAgent];
  const choice = { agents, defaultAgent, branchAgent: 'default' };
  try {
    save({ ...config, ...choice }, ['agents', 'defaultAgent', 'branchAgent']);
  } catch (error) {
    await ask({ type: 'error', message: t('Could not save the agent choice.'), detail: error.message, buttons: [t('Quit')] });
    return false;
  }
  Object.assign(config, choice, { extensions: extensionListForAgents(agents, config.extensions), needsAgentChoice: false });
  return true;
}

module.exports = { chooseFirstAgent };
