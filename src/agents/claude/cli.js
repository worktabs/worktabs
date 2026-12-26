// Claude Code's command line, as the shared modules ask about it (providers.js): data and pure
// functions only. agent-cli.js finds and runs it, and asks for this module, so this one must not
// require agent-cli.js.
const os = require('os');
const { t } = require('../../i18n');
const { parseLinuxPath } = require('../../wsl/wsl');

// An alias, not a model ID: the extension's CLI maps it to the newest Sonnet, so names follow
// new models with each extension update. Measured on 2026-10-11 (CLI 2.1.296), Haiku 5.5 was
// at most a second faster, since CLI start-up takes most of the time, and it mixed up feat and
// fix more often (#199).
const NAMING_MODEL = 'sonnet';

module.exports = {
  // What to say when it cannot be run.
  missing: () => t('The Claude Code extension or its executable is missing or incompatible. Enable Claude in Settings and open a tab to install it, or reinstall it through Settings > Extensions and updates.'),
  missingInWsl: (distro) => t('The Claude Code extension or its executable is missing or incompatible in WSL {distro}. Enable Claude in Settings and open a tab in that distribution to install it, or import a matching Linux extension in Settings > Extensions and updates.', { distro }),
  // Where the binary is inside the extension for this platform; `executable` adds .exe on Windows.
  binary: ({ executable }) => ['resources', 'native-binary', executable('claude')],
  // A branch name question: claude -p without tools, MCP servers, slash commands or the user's
  // settings (their hooks would run for it), and without keeping the conversation, which would
  // show among the user's Claude conversations. Here in the temporary folder, so that no
  // project's agent guide goes along.
  naming: ({ folder, instruction, prompt }) => ({
    args: ['-p', prompt, '--model', NAMING_MODEL, '--system-prompt', instruction, '--no-session-persistence',
      '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', ''],
    cwd: parseLinuxPath(folder) ? '/tmp' : os.tmpdir(),
  }),
};
