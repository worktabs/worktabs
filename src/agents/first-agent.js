// Ask before restoring tabs or preparing any extensions. Canceling must leave
// the next launch free to ask again, including after a failed settings write.
const { t } = require('../i18n');
const { providerOf } = require('./providers');
const { AGENTS, extensionListForAgents } = require('./agents');

/**
 * @param {import('../config').Config} config
 * @param {(options: object) => Promise<{response: number, checkboxChecked: boolean}>} ask
 * @param {typeof import('../config').saveConfig} save
 * @param {ReturnType<typeof import('./antigravity/permissions').createAntigravityPermissions>} antigravityPermissions
 */
async function chooseFirstAgent(config, ask, save, antigravityPermissions) {
  if (!config.needsAgentChoice) return true;
  // A button per agent, in this order, then the one that quits.
  const offered = Object.keys(AGENTS);
  const { response, checkboxChecked } = await ask({
    message: t('Which agent should open in new tabs?'),
    detail: [t('Worktabs installs extensions from Open VSX. You can change this later in Settings > Agents.'),
      t('Antigravity is unavailable in hosted SSH browsers.')].join(' '),
    checkboxLabel: t('Enable all agents'),
    buttons: [...offered.map((id) => AGENTS[id].label), t('Quit')],
    cancelId: offered.length,
  });
  const defaultAgent = offered[response];
  if (!defaultAgent) return false;
  const agents = checkboxChecked ? offered : [defaultAgent];
  const choice = { agents, defaultAgent };
  for (const id of agents) {
    const approval = providerOf(id)?.chat.approval;
    if (!approval || !config.unsetApprovals.includes(approval.key)) continue;
    const { message, detail, buttons } = approval.question();
    const answer = await ask({
      message,
      detail: [detail, t("Check the mode next to the chat input. Your organization's rules still apply.")].join('\n\n'),
      buttons: [...buttons, t('Quit')],
      cancelId: buttons.length,
    });
    if (answer.response !== 0 && answer.response !== 1) return false;
    choice[approval.key] = answer.response === 0 ? 'manual' : approval.automatic;
  }
  let useAuto = false;
  if (agents.includes('antigravity') && antigravityPermissions?.read() === '') {
    const answer = await ask({
      message: t('Use Auto for Antigravity?'),
      detail: t('Auto lets Antigravity approve some commands and edits without asking. This changes the global default, including outside Worktabs. Project and organization rules still apply.'),
      buttons: [t('Use Auto'), t('Keep current settings'), t('Quit')],
      cancelId: 2,
    });
    if (answer.response !== 0 && answer.response !== 1) return false;
    useAuto = answer.response === 0;
  }
  try {
    save({ ...config, ...choice }, Object.keys(choice));
  } catch (error) {
    await ask({ type: 'error', message: t('Could not save the agent choice.'), detail: error.message, buttons: [t('Quit')] });
    return false;
  }
  if (useAuto && !antigravityPermissions.save('auto', '')) {
    await ask({ type: 'error', message: t('Could not save the Antigravity permission preset. Reopen Settings and check the current preset.') });
  }
  config.unsetApprovals = config.unsetApprovals.filter(key => !Object.hasOwn(choice, key));
  Object.assign(config, choice, { extensions: extensionListForAgents(agents, config.extensions), needsAgentChoice: false });
  return true;
}

module.exports = { chooseFirstAgent };
