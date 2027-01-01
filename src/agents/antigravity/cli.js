const os = require('node:os');
const path = require('node:path');
const { t } = require('../../i18n');

module.exports = {
  missing: () => t('Open Antigravity in a local tab to install its command line, then retry.'),
  missingInWsl: () => t('Antigravity is available in local tabs only.'),
  // Google installs and updates this binary independently of the VSIX. Never search the worktree or PATH.
  localBinary: executable => path.join(os.homedir(), '.gemini', 'bin', executable('agy')),
  naming: ({ instruction, prompt }) => ({
    args: ['--sandbox', '--mode', 'plan', '--settings', JSON.stringify({ toolPermission: 'strict' }), '--disable-slash-commands', '--print', `${instruction}\n\n${prompt}`],
    cwd: os.tmpdir(),
  }),
};
