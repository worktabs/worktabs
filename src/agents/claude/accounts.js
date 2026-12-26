// Claude Code's sign-in, as the account modules ask about it (providers.js).
module.exports = {
  // The variable that selects the account's folder.
  home: 'CLAUDE_CONFIG_DIR',
  // Variables that sign in another way than by that folder.
  conflicts: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL'],
  // The arguments that ask the CLI for the sign-in state, and whether its answer says signed in.
  statusArgs: ['auth', 'status', '--json'],
  isSignedIn: (output) => JSON.parse(output).loggedIn === true,
};
