// Codex's command line, as the shared modules ask about it (providers.js): data and pure functions
// only. agent-cli.js finds and runs it, and asks for this module, so this one must not require
// agent-cli.js.
const { t } = require('../../i18n');
const { parseLinuxPath } = require('../../wsl/wsl');

module.exports = {
  // What to say when it cannot be run.
  missing: () => t('The Codex extension or its executable is missing or incompatible. Enable Codex in Settings to install it from Open VSX, or check for updates and select an Open VSX version or import Codex in Settings > Extensions and updates.'),
  missingInWsl: (distro) => t('The Codex extension or its executable is missing or incompatible in WSL {distro}. Enable Codex in Settings and open a tab in that distribution to install it from Open VSX, or import a matching Linux Codex extension in Settings > Extensions and updates.', { distro }),
  // Where the binary is inside the extension for this platform; `executable` adds .exe on Windows.
  binary: ({ system, machine, executable }) => ['bin', `${system}-${machine}`, executable('codex')],
  // A branch name question: codex exec in a read-only sandbox where the repository is, with the
  // instruction in the prompt so no project instructions need to be trusted for the format.
  naming: ({ folder, instruction, prompt }) => ({
    args: ['exec', '--sandbox', 'read-only', `${instruction}\n\n${prompt}`],
    cwd: parseLinuxPath(folder)?.path || folder,
  }),
};
