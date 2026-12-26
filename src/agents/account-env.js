const path = require('path');
const { t } = require('../i18n');
const { PROVIDERS, providerOf } = require('./providers');

/**
 * @param {Record<string, string> | undefined} env
 * @param {boolean} linux
 * @param {string} [agent] Which agent will receive a branch naming task.
 * @returns {Record<string, string> | undefined}
 */
function checkedAccountEnv(env, linux, agent = '') {
  if (env === undefined) return;
  const invalid = () => new Error(t('Invalid account settings. Choose an account again.'));
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw invalid();
  const dirs = {};
  const paths = linux ? path.posix : path;
  // Only the variables that select an agent's account are taken.
  const homes = Object.values(PROVIDERS).map((provider) => provider.accounts?.home);
  for (const [key, value] of Object.entries(env)) {
    if (!homes.includes(key)) throw invalid();
    if (typeof value !== 'string' || /[\0\r\n]/.test(value) || !paths.isAbsolute(value) ||
        paths.normalize(value) !== value || paths.parse(value).root === value) throw invalid();
    if (paths === path.win32 && !/^[A-Za-z]:\\/.test(value)) throw invalid();
    dirs[key] = value;
  }
  if (!Object.keys(dirs).length) return;
  if (agent && !dirs[providerOf(agent)?.accounts?.home]) throw invalid();
  return dirs;
}

module.exports = { checkedAccountEnv };
