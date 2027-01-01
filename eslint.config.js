const js = require('@eslint/js');
const globals = require('globals');

// The sidebar and dialog pages load their files as plain <script> tags (index.html), so each
// file sees what the files before it declared at the top level.
const PAGE_SHARED = ['AGENT_NAMES', 'createSessionDates', 'pageLanguage', 'activityText', 't', 'translator', 'toolCredits', 'runPending', 'showKeyPresses', 'textElementFor', 'loadStored', 'store'];
const SIDEBAR_SHARED = [
  'sidebarModel', 'SidebarData', 'elapsedText', 'sinceText', 'listText', 'recentChecks', 'ownChecks',
  'checkLabel', 'checksLines', 'pressHold', 'hoverIntent', 'attachProjectPicker', 'createSidebarSessions', 'createSidebarRows', 'createGithubBar',
  'createUpdateCard', 'createAppUpdateCard', 'createDistroCard', 'createInstallFailuresCard', 'createUsageFooter', 'attachSidebarResize', 'createPageTheme', 'createIcons',
  'createPullSelectors', 'createUnclonedSection',
];
const DIALOG_SHARED = [
  'listText', 'createAppUpdateCard', 'createUpdateCard', 'followSettingsUpdates',
  'extensionAction', 'extensionNode', 'extensionUpdateChanged', 'extensionBusyListeners',
  'el', 'dialogButton', 'dialogCheckbox', 'answer', 'dialogKey', 'formKey', 'addFormKey', 'cloneFormKey', 'settingsFormKey', 'settingsDialog',
  'createIcons', 'createPageTheme', 'showAccountProfiles', 'readAgentChoices', 'showAddForm', 'hideAddForm', 'showCloneForm', 'hideCloneForm',
  'showSettingsForm', 'hideSettingsForm', 'showExtensionManager', 'hideExtensionManager',
  'mcpSetup', 'showLocalMcp', 'resetLocalMcp', 'changedSources', 'showRepoSources', 'resetRepoSources', 'repoSourceChoices', 'repoLocationChanges', 'takeTypedGithubHost', 'changedLocations', 'githubHostEntry',
  'refreshExtensions', 'showExtensionError', 'extensionIdEntry', 'shownChoice', 'showExtraSettings',
];
const HARNESS_SHARED = ['localDate', 'createInstructionMap', 'usageModel', 'timeModel', 'pullModel', 'stalledModel', 'securityModel', 'createSecurityCharts', 'createSecurityView', 'createStalledCard', 'createUsagePanel', 'showTeamScope', 'activityAxis', 'harnessModel', 'createPageTheme', 'createIcons', 'createSessionList', 'createScopeControls', 'showAgents', 'attachHeader', 'attachStartup'];
const readonly = (names) => Object.fromEntries(names.map((name) => [name, 'readonly']));

// An agent's name as a fallback (`x || 'claude'`, `agent = 'claude'`, `x === 'codex' ? 'Codex' :
// 'Claude'`) makes every other agent pass as that one (#580).
const AGENT_NAME = '/^(claude|codex|antigravity|Claude|Codex|Antigravity|Claude Code)$/';
const AGENT_FALLBACKS = [
  `LogicalExpression[operator!='&&'] > Literal.right[value=${AGENT_NAME}]`,
  `AssignmentExpression[operator=/^(\\|\\||\\?\\?)=$/] > Literal.right[value=${AGENT_NAME}]`,
  `AssignmentPattern > Literal.right[value=${AGENT_NAME}]`,
  `ConditionalExpression > Literal.alternate[value=${AGENT_NAME}]`,
  `ConditionalExpression[test.operator=/^!==?$/] > Literal.consequent[value=${AGENT_NAME}]`,
].map((selector) => ({
  selector,
  message: 'Do not fall back to an agent: another one would pass as it. Use the agent that the conversation or request names, refuse an unknown one (requireAgent), and look up what differs by its id (AGENTS, AGENT_NAMES).',
}));

// These modules kept tables and lists of the agents, or could again, which a third agent would be
// missing from (#583, #584, #585).
const AGENT_LISTLESS = [
  'src/agents/first-agent.js', 'src/window/message-box.js', 'src/dialog/accounts.js', 'src/sidebar/rows.js',
  'src/tabs/tab-lifecycle.js', 'src/tabs/tab-ports.js', 'src/conversations/session-risks.js',
  'src/conversations/secondary-sidebar.js', 'src/conversations/chat-startup.js',
  'src/agents/agent-cli.js', 'src/agents/account-env.js', 'src/agents/account-profiles.js', 'src/agents/project-accounts.js',
  'src/agents/usage-accounts.js', 'src/agents/usage-polling.js', 'src/agents/usage-refresh.js', 'src/repos/task.js',
  'src/conversations/hook-events.js', 'src/window/view-state.js', 'src/sidebar/usage-footer.js',
  'src/mcp/access.js', 'src/mcp/agent-tokens.js', 'src/mcp/assignments.js', 'src/mcp/delivery.js', 'src/mcp/grants.js',
  'src/mcp/server.js', 'src/mcp/settings.js', 'src/dialog/local-mcp.js', 'src/dialog/mcp-setup.js',
  'src/usage/usage-logs.js', 'src/usage/worktree-paths.js', 'src/usage/usage-sources.js', 'src/usage/token-usage.js',
  'src/usage/usage-view.js', 'src/harness/harness-view-data.js', 'src/window/visualizer.js', 'src/harness-view/overview.js',
];
const AGENT_TABLES = [
  'Property[key.name=/^(claude|codex|antigravity)$/]',
  'Property[key.value=/^(claude|codex|antigravity)$/]',
  'ArrayExpression > Literal[value=/^(claude|codex|antigravity)$/]',
  // /^(claude|codex|antigravity):/ lists them as well.
  'Literal[regex.pattern=/claude|codex|antigravity/]',
].map((selector) => ({
  selector,
  message: 'Do not list the agents here: go through PROVIDERS in src/agents/providers.js, and put what differs in the agent\'s own module.',
}));

// Modules that ask an agent's own module (src/agents/providers.js) instead of comparing agent names
// (#581, #582, #583, #584). Add a module here once it compares none.
const AGENT_NEUTRAL = [
  'src/agents/providers.js',
  'src/conversations/conversation-store.js', 'src/conversations/claude-observer.js',
  'src/conversations/activity-recovery.js',
  'src/window/session-overview.js', 'src/mcp/discovery.js',
  'src/conversations/chat-frames.js', 'src/conversations/chat-file-links.js', 'src/conversations/chat-panel.js',
  'src/conversations/conversation-opening.js', 'src/conversations/first-conversation.js',
  'src/conversations/seen-conversations.js', 'src/tabs/tab-view.js', 'helper-extension/extension.js',
  // These still name Claude Code's and Codex's data: the pinned viewers' grants, the colors of
  // their models and the one string of their shares.
  'src/harness/visualizer-tools.js', 'src/harness-view/usage-model.js', 'src/harness-view/usage.js',
  'src/harness-view/security-model.js', 'src/harness-view/security.js',
  ...AGENT_LISTLESS,
];
const AGENT_COMPARISONS = [
  `BinaryExpression[operator=/^[!=]==?$/] > Literal[value=${AGENT_NAME}]`,
  `SwitchCase > Literal.test[value=${AGENT_NAME}]`,
].map((selector) => ({
  selector,
  message: 'Do not compare agent names here: ask the agent\'s own module (providerOf in src/agents/providers.js), and give it the ability if it has none.',
}));

module.exports = [
  { ignores: ['node_modules/', 'dist/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      // A leading underscore marks a name kept on purpose (a skipped argument or destructured part).
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // Best-effort cleanups (removing a temporary file, killing a process) ignore their errors.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Control characters are matched on purpose: terminal output and XML text are cleaned of them.
      'no-control-regex': 'off',
    },
  },
  { files: ['src/**/*.js', 'helper-extension/**/*.js'], rules: { 'no-restricted-syntax': ['error', ...AGENT_FALLBACKS] } },
  // A later entry replaces the rule's options, so the fallbacks are listed again.
  { files: AGENT_NEUTRAL, rules: { 'no-restricted-syntax': ['error', ...AGENT_FALLBACKS, ...AGENT_COMPARISONS] } },
  { files: AGENT_LISTLESS, rules: { 'no-restricted-syntax': ['error', ...AGENT_FALLBACKS, ...AGENT_COMPARISONS, ...AGENT_TABLES] } },
  {
    files: ['src/sidebar/**/*.js', 'src/dialog/**/*.js', 'src/harness-view/**/*.js', 'src/i18n/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, ...globals.node, ...readonly(PAGE_SHARED) } },
    // A file that declares one of the shared names is where it comes from, not a redeclaration.
    rules: {
      'no-redeclare': ['error', { builtinGlobals: false }],
      // What a file declares at the top level is used by the files after it.
      'no-unused-vars': ['error', { vars: 'local', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
  { files: ['src/sidebar/**/*.js'], languageOptions: { globals: readonly(SIDEBAR_SHARED) } },
  // settings.js opens and closes the settings dialog that dialog.js keeps.
  { files: ['src/dialog/**/*.js'], languageOptions: { globals: { ...readonly(DIALOG_SHARED), settingsDialog: 'writable' } } },
  { files: ['src/harness-view/**/*.js'], languageOptions: { globals: readonly(HARNESS_SHARED) } },
];
