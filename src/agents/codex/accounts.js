// Codex's sign-in, as the account modules ask about it (providers.js).
module.exports = {
  // The variable that selects the account's folder.
  home: 'CODEX_HOME',
  // Variables that sign in another way than by that folder.
  conflicts: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL'],
  // The arguments that ask the CLI for the sign-in state. It reports the state on stderr and uses
  // a nonzero exit when signed out, which fails the call, so any answer says signed in.
  statusArgs: ['login', 'status'],
  isSignedIn: () => true,
};
