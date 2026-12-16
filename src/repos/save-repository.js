const { t } = require('../i18n');
const { normalizeFolder } = require('../wsl/wsl');

// A retry can follow another successful addition while the dialog was open. Build the
// candidate from the current list every time and publish it only after the write succeeds.
/** @param {string} folder
 * @param {{ config: { repos: string[] }, saveConfig: Function, messageBox: Function, cloned?: boolean }} options
 */
async function saveRepository(folder, { config, saveConfig, messageBox, cloned = false }) {
  const key = normalizeFolder(folder).toLowerCase();
  while (!config.repos.some((repo) => normalizeFolder(repo).toLowerCase() === key)) {
    const repos = [...config.repos, folder];
    try {
      saveConfig({ ...config, repos }, ['repos']);
      config.repos = repos;
      return true;
    } catch (error) {
      const answer = await messageBox({
        type: 'error',
        message: cloned ? t('The repository was cloned, but its location could not be saved.')
          : t('The repository location could not be saved.'),
        detail: [folder, error.message, cloned
          ? t('Retry to save the location without cloning again. You can also use “Add repository…” later.')
          : t('Retry after fixing the settings file or choose “Add repository…” later.')].join('\n\n'),
        buttons: [t('Cancel'), t('Retry')], defaultId: 1, cancelId: 0,
      });
      if (answer?.response !== 1) return false;
    }
  }
  return true;
}

module.exports = { saveRepository };
