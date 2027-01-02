const os = require('node:os');
const { parseLinuxPath } = require('../../wsl/wsl');
const { t } = require('../../i18n');

module.exports = {
  missing: () => t('Open Antigravity in a local tab to install its command line, then retry.'),
  missingInWsl: distro => t('Open Antigravity in a WSL tab for {distro} to install its command line, then retry.', { distro }),
  // Google installs and updates this binary independently of the VSIX. Never search the worktree or PATH.
  homeBinary: executable => ['.gemini', 'bin', executable('agy')],
  naming: ({ folder, instruction, prompt }) => ({
    args: ['--sandbox', '--mode', 'plan', '--settings', JSON.stringify({ toolPermission: 'strict' }), '--disable-slash-commands', '--print', `${instruction}\n\n${prompt}`],
    cwd: parseLinuxPath(folder) ? '/tmp' : os.tmpdir(),
  }),
};
