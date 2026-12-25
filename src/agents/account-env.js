const path = require('path');
const { t } = require('../i18n');

// Only the two agent homes belong in a launch override. A malformed selection must
// stop the launch before a client can use the default account instead.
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
  for (const [key, value] of Object.entries(env)) {
    if (key !== 'CLAUDE_CONFIG_DIR' && key !== 'CODEX_HOME') throw invalid();
    if (typeof value !== 'string' || /[\0\r\n]/.test(value) || !paths.isAbsolute(value) ||
        paths.normalize(value) !== value || paths.parse(value).root === value) throw invalid();
    if (paths === path.win32 && !/^[A-Za-z]:\\/.test(value)) throw invalid();
    dirs[key] = value;
  }
  if (!Object.keys(dirs).length) return;
  if (agent && !(agent === 'codex' ? dirs.CODEX_HOME : dirs.CLAUDE_CONFIG_DIR)) throw invalid();
  return dirs;
}

module.exports = { checkedAccountEnv };
