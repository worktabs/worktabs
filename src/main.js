// Worktabs: one browser VS Code (code-server) per git worktree, shown as tabs, with the
// state of the Claude Code sessions in each tab (working / waiting for approval / done) as
// tab badges.
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  app,
  BaseWindow,
  Menu,
  Notification,
  WebContentsView,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  net,
  screen,
  session,
  shell,
  webContents,
  webFrameMain,
} = require('electron');

const { createWindow, loadPages, followWindow } = require('./window/window-startup');
const { createActivity } = require('./network/activity');
const { createConnections } = require('./network/connections');
const { createSecurityFeed, feedRecord, feedSource, environmentOf } = require('./network/security-feed');
const { createHistory } = require('./network/history');
const { createNewHosts } = require('./network/new-hosts');
const { supportsEnvProxy } = require('./network/core-env');
const { createAnalysisService } = require('./analysis-service');
const { createCoreService } = require('./network/core-service');
const { APP: APP_SOURCE, createElectronOutbound, electronPaths, hostAddressReader, workbenchServices } = require('./network/electron-outbound');
const { createRulesStore } = require('./network/rules-store');
const { createPrompts } = require('./network/prompts');
const { createSecurityActions } = require('./network/security-actions');
const { securityStatus } = require('./network/security-status');
const { createLaunchGuard, notStartedError } = require('./network/launch-guard');
const { modeFor, modeOf: outboundModeOf, scopeChain } = require('./network/policy');
const { WEBVIEW_HOST } = require('./tabs/tab-preload');
const { gitMessage, run, runAt, runGit } = require('./commands');
const { cloneRepo, hasGhq, placeFolder } = require('./repos/clone');
const { CodeServerManager } = require('./code-server/code-server');
const { DEFAULT_SETTINGS } = require('./code-server/code-server-launch');
const { createServerRegistry } = require('./code-server/server-registry');
const { WslCodeServerManager } = require('./code-server/code-server-wsl');
const { configureSsh, parseSshPath, sshHost, configuredFolder } = require('./wsl/ssh');
const { effectiveEditorSettings } = require('./code-server/editor-defaults');
const { loadConfig, saveConfig, saveReleaseAge } = require('./config');
const { createAccountProfiles } = require('./agents/account-profiles');
const { createProjectAccounts } = require('./agents/project-accounts');
const { createAntigravityPermissions } = require('./agents/antigravity/permissions');
const { chooseFirstAgent } = require('./agents/first-agent');
const { migrateRepoSources, saveSourceChoice } = require('./repos/repo-sources');
const { createSourcesPane } = require('./repos/sources-pane');
const { readSshHosts } = require('./wsl/ssh-config');
const { startLocalMcp, listenerStatus, wslRelay } = require('./mcp/server');
const { LocalMcpSettings } = require('./mcp/settings');
const { discovery: mcpDiscovery } = require('./mcp/discovery');
const { exclusionTargets } = require('./mcp/access');
const { AgentTokens, agentLauncher, agentProcs } = require('./mcp/agent-tokens');
const { readGrants } = require('./mcp/grants');
const { controlToken, startControlServer, writeControlToken } = require('./window/control');
const { createControlHandlers } = require('./window/control-handlers');
const { createGithubPages } = require('./repos/github-pages');
const { createGithubView } = require('./window/github-view');
const { createMenus, groupName } = require('./window/menus');
const { createSettingsActions } = require('./window/settings-actions');
const { extraExtensions } = require('./window/general-settings');
const { registerIpc } = require('./window/ipc-routes');
const { appIpcRoutes } = require('./window/ipc-table');
const { localHookInput, wireHooks } = require('./conversations/hook-events');
const { createConversationPulls } = require('./repos/conversation-pulls');
const { createWorkPlaces } = require('./conversations/work-places');
const { createTabPair } = require('./tabs/tab-pair');
const { createTabStore } = require('./tabs/tab-store');
const { createPairDivider } = require('./window/pair-divider');
const { createWindowLayout, overlayColors } = require('./window/window-layout');
const { viewPreferences } = require('./window/web-preferences');
const {
  approvedPulls,
  branchPulls,
  forgetHostLookups,
  gitProtocol,
  githubRemote,
  githubRepo,
  hasBranchPage,
  lookup: githubLookup,
  mergedPulls,
  ownedRepos,
  pageUrl,
  pullRework,
  pullStates,
  readGithubRepo,
  readRemotes,
  repoVisibility,
  setGithubHosts,
  signedInHosts,
} = require('./repos/github');
const { checksUrl, mergedAtHead } = require('./repos/github-queries');
const { HookServer } = require('./conversations/hooks');
const { ConversationStore, nextConversation } = require('./conversations/conversation-store');
const { RolloutProgress } = require('./conversations/activity-recovery');
const { ClaudeObserver } = require('./conversations/claude-observer');
const { HarnessRecord } = require('./harness/harness-record');
const { prepareWeb, startWeb } = require('./harness/visualizer-tools');
const { teamSources, startTeam } = require('./harness/team-sources');
const { createVisualizer } = require('./window/visualizer');
const { createPullMemo, createStalledFeed, readChanges, readWorktreeCounts, readWorktreeFacts } = require('./repos/stalled');
const { usageSources } = require('./usage/usage-sources');
const { createUsageFeed } = require('./usage/usage-view');
const { worktreeLister } = require('./usage/worktree-paths');
const { ActivityLog } = require('./conversations/activity-log');
const { sessionOverview } = require('./window/session-overview');
const { harnessViewData, harnessRepos, recordedRepos } = require('./harness/harness-view-data');
const { SeenConversations } = require('./conversations/seen-conversations');
const { displayLocale, language, messages, resolveLanguage, setLanguage, t, withLanguagePack } = require('./i18n');
const { downloadRelease, ensureCodeServer } = require('./code-server/install');
const { installWrapper } = require('./agents/mac-claude-wrap');
const { AGENTS, agentsForLocation, isAgentExtension, managedAgentSettings, normalizeAgent } = require('./agents/agents');
const { mcpOf, providerOf } = require('./agents/providers');
const { settingsDialog } = require('./window/message-box');
const { createDialogView } = require('./window/dialog-view');
const { createHarnessView } = require('./window/harness-view');
const { createCloseGuard } = require('./window/window-close');
const { placeholderUrl: placeholderPage, tabPlaceholder } = require('./window/placeholder');
const { createThemeState } = require('./window/theme-state');
const { createViewState } = require('./window/view-state');
const { parseLaunchArgs } = require('./conversations/notifications');
const { createPanelWidths } = require('./conversations/panel-widths');
const { WEBVIEW_FRAME, agentChatFrames, shownConversations, visibleAgentFrames } = require('./conversations/chat-frames');
const { createChatPanel } = require('./conversations/chat-panel');
const { createImmersiveChat } = require('./conversations/immersive-chat');
const { createReviewCount } = require('./conversations/review-count');
const { createHelperClient, helperAgent } = require('./tabs/helper-client');
const { hostKeyAction } = require('./window/host-keys');
const { createSessionNotices } = require('./conversations/session-notices');
const { createTabRisks } = require('./tabs/tab-risks');
const { SettingsSync } = require('./code-server/settings-sync');
const { applyShellEnv, readShellEnv } = require('./shell-env');
const { groupStopMessage } = require('./tabs/tab-close');
const { TabLifecycle } = require('./tabs/tab-lifecycle');
const { hostedViews } = require('./tabs/hosted-views');
const { applyLaunchButtons } = require('./tabs/agent-launch-buttons');
const { closeTabPage, createTabViews } = require('./tabs/tab-view');
const { createChatStartupWatch } = require('./conversations/chat-startup');
const { createWebviewSites } = require('./tabs/webview-sites');
const { StartupGate } = require('./tabs/startup-gate');
const { createAppUpdates } = require('./code-server/app-updates');
const { createOpenVsx } = require('./code-server/open-vsx');
const { releaseVersions } = require('./code-server/obsolete');
const { prepareCodeServer, wrapperProblem } = require('./code-server/startup-preparation');
const { createUpdateProbe, UPDATE_PROBE_ID } = require('./code-server/update-probe');
const { isGitFolder, readRepoCache, repoCatalog, writeRepoCache } = require('./repos/repo-catalog');
const { RepositoryService } = require('./repos/repository-service');
const { createWorktreeAdding } = require('./repos/worktree-adding');
const { createWorktreeRemoval } = require('./repos/worktree-removal');
const { createCloneCoordinator } = require('./repos/clone-coordinator');
const { checkedTask, describeTask, firstPrompt, suggestBranch } = require('./repos/task');
const { codeServerBuildSha256, findUpdates, getJson, startupExtensions } = require('./code-server/updates');
const { releaseAgeDays } = require('./code-server/release-age');
const { createSelfUpdate } = require('./self-update/self-update');
const { fetchReleases, newestRelease } = require('./self-update/releases');
const { updateTarget } = require('./self-update/target');
const { removeLeftovers, stageRelease, stagingPaths } = require('./self-update/stage');
const { readSwapResult, swapCommand, swapScript } = require('./self-update/swap');
const { ExtensionImports, installedExtensions: localExtensions, localTarget, readVsix } = require('./code-server/extension-imports');
const { AccountUsage, usageTrackers } = require('./agents/usage-accounts');
const { ONBOARDING_SETTINGS, isOtherWorktree, onboardingSettings, createCodexGuidance } = require('./agents/agent-onboarding');
const { createConversationOpening } = require('./conversations/conversation-opening');
const { REFRESH_EVERY } = require('./agents/usage-refresh');
const { UsagePolling } = require('./agents/usage-polling');
const { keepPage, sleep, within } = require('./util');
const { listDistros, normalizeFolder, parseLinuxPath, parseWslPath, wslDistro } = require('./wsl/wsl');
const { fileStat } = require('./wsl/wsl-files');
const {
  addWorktree,
  branchLinks,
  currentBranch,
  deleteBranch,
  gitWorktrees,
  ignoredOnlyHere,
  listWorktrees,
  repositoryOf,
  planWorktree,
  removableWorktree,
  removeWorktree,
  repoRoot,
  setBranchLink,
  unsharedCommits,
  worktreeChanges,
} = require('./repos/worktrees');

const PARTITION = 'persist:worktabs';
// The views that show code-server's workbench (the tabs and the update probe). Their preload
// serves the webviews from sites of their own (tab-preload.js, webview-sites.js); their frames,
// webviews included, also run the preload registered on their session (codex-frame-preload.js).
const TAB_PRELOAD = path.join(__dirname, 'tabs', 'tab-preload.js');
const WORKBENCH_VIEW = Object.freeze({ partition: PARTITION, preload: TAB_PRELOAD, backgroundThrottling: false, nodeIntegrationInSubFrames: true });
const CODEX_FRAME_PRELOAD = path.join(__dirname, 'codex', 'codex-frame-preload.js');
const webviewSites = createWebviewSites();
// Cookies on 127.0.0.1 are shared across ports. Give each SSH host its own
// session so the tunnel never carries credentials from another host.
const sshSessions = new Map();

// Link a remote webview to its own running instance. Never resolve a
// remote port by searching another host's managers or the local session.
function panelServer(contents, port) {
  const tab = pageTabs.get(contents.id);
  if (tab ? tab.view?.webContents !== contents : !updateProbeContents.has(contents.id)) return null;
  if (!tab || !parseLinuxPath(tab.folder)) return config.devCodeServerDir ? null : codeServers.local();
  const manager = codeServers.forFolder(tab.folder);
  const instance = manager.instances.get(tab.id);
  if (!instance?.started || instance.port !== port || manager.hosted) return null;
  return { codeServerDir: manager.codeServerDir, extensionsDir: manager.extensionsDir, files: manager.files,
    ports: () => manager.ports(), signal: instance.connection.signal };
}

function workbenchSession(folder) {
  const remote = parseSshPath(folder);
  if (!remote) return { partition: PARTITION, sites: webviewSites };
  const host = sshHost(remote.distro);
  if (!sshSessions.has(host)) {
    const partition = 'persist:worktabs-ssh-' + crypto.createHash('sha256').update(host).digest('hex');
    const sites = createWebviewSites();
    const storage = session.fromPartition(partition);
    protectSession(storage, 'tabs');
    storage.registerPreloadScript({ type: 'frame', id: 'worktabs-codex-frame', filePath: CODEX_FRAME_PRELOAD });
    sites.attach(storage, panelServer);
    sshSessions.set(host, { partition, sites });
  }
  return sshSessions.get(host);
}

// Sets an instance's session cookie, and has its webviews get it too.
function connectInstance(port, cookie, folder = '') {
  const { partition, sites } = workbenchSession(folder);
  instancePorts.set(folder, Number(port));
  sites.connect(port, cookie);
  return session.fromPartition(partition).cookies.set({ url: `http://127.0.0.1:${port}/`, path: '/', sameSite: 'lax', ...cookie });
}

// Outside the asar archive in the packaged app, since Windows cannot run an exe from inside it
// and code-server cannot read a VSIX there.
const NATIVE_DIR = app.isPackaged ? path.join(process.resourcesPath, 'native') : path.join(__dirname, '..', 'native');
function availableAgents(tab) {
  const host = sshHost(parseSshPath(tab?.folder)?.distro);
  return agentsForLocation(config.agents, !!host && config.hostedSshHosts.includes(host));
}

function tabAgent(tab) {
  const enabled = availableAgents(tab);
  return enabled.length ? normalizeAgent(tab?.provider, enabled, config.defaultAgent) : null;
}

// Only the tab that needs a missing agent waits for it. WSL prepares its own packages.
async function agentReady(tab) {
  if (parseLinuxPath(tab.folder)) return;
  const agent = tabAgent(tab);
  if (hasAgent(agent)) return;
  const name = AGENTS[agent].label;
  showTabPlaceholder(tab, 'starting', t('Installing {name} from Open VSX…', { name }));
  try {
    await ensureAgent(agent);
  } catch (error) {
    throw Object.assign(new Error(t('Could not install {name} from Open VSX: {error} Select the tab to try again, or import {name} in Settings > Extensions and updates.', { name, error: error.message }), { cause: error }), { retryable: true });
  }
}

function managedSettings() {
  return {
    ...managedAgentSettings({ agents: config.agents, wrapper: WRAP_EXE, permissionMode: config.permissionMode, locale: config.resolvedLocale }),
    ...effectiveEditorSettings(config.editorSettings),
    // Worktabs updates the shared extensions directory after testing the new versions.
    'extensions.autoUpdate': 'off',
    'extensions.autoCheckUpdates': false,
  };
}

function refreshResolvedExtensions() {
  const imported = extensionImports.records(localTarget()).map((record) => record.id).filter((id) => !isAgentExtension(id));
  config.resolvedExtensions = withLanguagePack([...new Set([...config.extensions, ...imported])], config.resolvedLocale);
}

// Chromium treats hidden views and covered windows as hidden and throttles their timers. The
// Claude panel's webview then stops answering the extension, and sessions in background tabs
// stall for minutes (stage 0 finding), so every tab keeps running at full speed.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// The menu macOS cannot do without: the standard editing shortcuts (Cmd+C, Cmd+V, Cmd+A) come
// with it, and without one they do nothing anywhere in the window. It leaves out the items whose
// shortcuts are VS Code's: Close (Cmd+W) closes an editor tab, New (Cmd+N) opens an editor. It
// is set once the UI language is known (see app.whenReady below).
/** @returns {import('electron').MenuItemConstructorOptions[]} */
function macMenuTemplate() {
  return [
    { role: 'appMenu' },
    { role: 'editMenu', label: t('Edit') },
    { label: t('Window'), submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
  ];
}

// No application menu: its accelerators would take Ctrl+W / Ctrl+T / Ctrl+Tab from VS Code.
if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
// Same as the installer's appId, so Windows attributes notifications to the app. A development
// run gets its own: Electron gives it a Start menu shortcut (Electron.lnk) with this ID, and one
// sharing the installed app's ID takes over its notifications, which then show as "Electron" and
// start a bare Electron when clicked.
app.setAppUserModelId(app.isPackaged ? 'io.github.worktabs.worktabs' : 'io.github.worktabs.worktabs.dev');

// Development: WORKTABS_DATA_DIR gives a separate instance (its own tabs, browser storage and
// single-instance lock) that runs next to the installed app. WORKTABS_HIDDEN keeps its window
// hidden for scripted checks.
if (process.env.WORKTABS_DATA_DIR) app.setPath('userData', path.resolve(process.env.WORKTABS_DATA_DIR));

// app.quit() does not stop the rest of this file, so what a second instance must not do (touch the
// shared data folder) checks this too.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();

// An old prototype passed a credential in the environment. Do not forward
// it to the login shell, editor, or extensions. Grants now use digests.
delete process.env.WORKTABS_MCP_TOKEN;

// On macOS and Linux, an app started from Finder, the Dock or the desktop's menu may have no PATH
// from the shell's start-up files:
// ghq, gh and claude would not be found (see shell-env.js). Read while Electron starts, and taken
// before the first command runs.
const shellEnvReady = process.platform !== 'win32'
  ? readShellEnv().then((env) => applyShellEnv(process.env, env))
  : Promise.resolve();

const dataDir = app.getPath('userData');
const CORE_NAME = process.platform === 'win32' ? 'worktabs-core.exe' : 'worktabs-core';
const coreExe = path.join(NATIVE_DIR, ...(app.isPackaged ? [] : ['core', 'target', 'release']), CORE_NAME);
const analysis = createAnalysisService({ exe: coreExe });
const accountProfiles = process.platform === 'win32' ? createAccountProfiles({ dataDir }) : null;

// ---- Outbound rules (docs/outbound.md) -------------------------------------------------------

// Read before the first request, so a session never sends one under no rules. Monitor, which
// blocks nothing, when there is no rules file. The core gets each change once it exists.
let outboundRulesChanged = () => {};
const outboundRules = createRulesStore({
  file: path.join(dataDir, 'outbound-rules.json'), trustedFile: path.join(dataDir, 'outbound-trusted.json'),
  ask: (options) => messageBox(options), log: (line) => console.error(line), changed: () => outboundRulesChanged(),
});
outboundRules.load();
/** @param {import('./network/activity').ActivityEvent['source']} source */
const rootOf = (source) => source.kind === 'workload' ? [...tabs.values()].find((tab) => tab.folder === source.worktree)?.root ?? null : null;
const outboundActivity = createActivity({ first: (event, connection) => outboundHosts.seen({ ...feedRecord(event, environmentOf), root: rootOf(event.source) }, connection) });
// Every decision, kept on this machine for the Security view's Report (docs/outbound.md#history).
const outboundHistory = createHistory({ dir: dataDir, analyze: analysis.analyze, log: (line) => console.error(line) });
outboundHistory.load();
// The hosts tabs reached for the first time, until the user marks them as checked.
const outboundHosts = createNewHosts({
  dir: dataDir, replay: outboundHistory.all, recover: outboundHistory.recoverHosts, log: (line) => console.error(line),
});
const hostsReady = outboundHosts.load();
outboundActivity.subscribe((event) => outboundHistory.add(feedRecord(event, environmentOf)));
// The connections the core relays that have not ended yet, for the Security view.
const outboundConnections = createConnections();
outboundConnections.subscribe(() => outboundHosts.opened(outboundConnections.list().map((item) => ({ ...item, source: feedSource(item.source, environmentOf), root: rootOf(item.source) }))));
// What the Security view reads (set up with the harness view below).
let securityFeed = null;
// The port of the code-server serving each folder in the workbench sessions (connectInstance):
// the tabs' local services. The update probe connects with no folder ('').
const instancePorts = new Map();
const updateProbeContents = new Set();
// The tab each workbench page belongs to, until the page is destroyed: a closing tab leaves the open
// tabs while its page stays a moment to save its state, and the page's script still runs.
/** @type {Map<number, any>} */
const pageTabs = new Map();
const sessionNames = new WeakMap();
const protectedSessions = new WeakSet();
const outbound = createElectronOutbound({
  rules: () => outboundRules.current(), activity: outboundActivity, ask: (question) => coreService.decide(question),
  sourceOf: outboundSource, localServices: outboundLocalServices, log: (line) => console.error(line),
});
// Every session gets the rules when it is created, before its first request; the ones Worktabs
// names are named before they load anything. A session nobody named has unknown sources.
function protectSession(ses, name = undefined) {
  if (name) sessionNames.set(ses, name);
  if (protectedSessions.has(ses)) return;
  protectedSessions.add(ses);
  outbound.attach(ses, () => sessionNames.get(ses) || 'other');
}
app.on('session-created', (ses) => protectSession(ses));
// Asked by each frame of a tab before its page runs (tab-preload.js).
ipcMain.on('outbound:cuts-webrtc', (event) => {
  event.returnValue = outbound.cutsWebRtc(outboundSource('tabs', { webContentsId: event.sender.id }));
});
// Every link the app hands to the system browser goes through the rules first.
const openLink = outbound.opener((url) => shell.openExternal(url), {
  unchecked: () => void messageBox({
    type: 'warning', message: t('The link was not opened'),
    detail: t('Your outbound rules have to be checked before a link opens, and Worktabs’ core, which checks them, could not start. Restart Worktabs and try again. The Security view lists what was stopped.'),
  }),
});
// A page clicked in a chat. A denied one opens in the editor instead, so nothing is said.
const openFile = outbound.fileOpener((file) => shell.openPath(file));

// Who sent a request: a tab's workbench is that tab's worktree, Worktabs' own pages and the main
// process are the app. Anything else is unknown, and never borrows the scope of the tab in front.
// In the tabs' sessions a request with no page (a service worker's) could be any tab's, so it must
// pass the app's rules and those of every tab that is open or closing: a tab's script cannot
// leave its worktree's rules through a service worker while the tab is there.
/** @returns {import('./network/policy').Source | import('./network/policy').Source[]} */
function outboundSource(name, { webContentsId: contentsId }) {
  if (name === 'app' || name === 'header' || name === 'github') return APP_SOURCE;
  if (name !== 'tabs') return { kind: 'unknown' };
  if (typeof contentsId === 'number') {
    if (updateProbeContents.has(contentsId)) return APP_SOURCE;
    const tab = pageTabs.get(contentsId);
    if (tab) return tabSource(tab, contentsId);
  }
  const shown = new Set(pageTabs.values());
  return [{ kind: 'unknown' }, ...[...pageTabs].map(([id, tab]) => tabSource(tab, id)),
    ...[...tabs.values()].filter((tab) => !shown.has(tab)).map((tab) => tabSource(tab, null))];
}

// The contents id is given for a page that may be destroyed, whose id can no longer be read.
/** @returns {import('./network/policy').Source} */
function tabSource(tab, contentsId = tab.view?.webContents.id) {
  return { kind: 'workload', worktree: tab.folder, ...(tab.repo ? { repository: tab.repo } : {}), launch: `${tab.id}:${contentsId}` };
}

// The exact local endpoints a request may use in every mode: the open visualizer for the header,
// and in the tabs' sessions the requesting owner's own running code-server (workbenchServices).
function outboundLocalServices(name, source, destination, { initiatorOrigin }) {
  if (name === 'header') {
    const service = visualizer.localService();
    return service ? [service] : [];
  }
  if (name !== 'tabs') return [];
  return workbenchServices({ source, initiatorOrigin, destination, tabs: tabs.values(), ports: instancePorts, probe: updateProbeContents.size > 0, webviewHost: WEBVIEW_HOST });
}
const extensionImports = new ExtensionImports(path.join(dataDir, 'extension-imports'));
// The wrapper the Claude Code extension runs for every claude (claudeCode.claudeProcessWrapper).
// Windows brings its claude-wrap.exe along; elsewhere the app writes the wrapper into its own
// data folder at start, since the wrapper names the binary that runs it.
const WRAP_EXE = process.platform === 'win32'
  ? path.join(NATIVE_DIR, 'claude-wrap.exe')
  : path.join(dataDir, 'bin', 'claude-wrap');
const config = loadConfig(path.join(__dirname, '..'), dataDir, app.isPackaged);
// Only recording or a blocking mode starts the proxy process.
const coreService = createCoreService({
  exe: coreExe,
  enabled: () => config.outboundRecording, blocks: outboundBlocks, activity: outboundActivity, connections: outboundConnections, rulesText: () => outboundRules.current().text,
  hostAddresses: hostAddressReader(), log: (line) => console.error(line), ask: askOutbound,
  statusChanged: () => securityFeed?.refresh(),
});
// Whether any scope has a mode that blocks, where the core decides Electron's requests and links.
function outboundBlocks() {
  const { policy } = outboundRules.current();
  return Boolean(policy) && [policy, ...policy.scopes].some(({ mode }) => mode !== 'monitor');
}
outboundRulesChanged = () => {
  coreService.rulesChanged();
  securityFeed?.refresh();
};

// Approvals (docs/outbound.md#approvals): the core's questions about the connections it holds,
// as cards in the Security view, a count on its button and an OS notification. The core asks only
// where it can hold a connection. Only the app answers the core, and only from its own page
// (security-actions.js), so nothing a workload sends can approve a connection.
const outboundPrompts = createPrompts({
  added: (view) => {
    if (harness.header().mode !== 'security' || !win?.isFocused()) notifyApproval(view, () => harness.openSecurity());
  },
});
outboundPrompts.subscribe(() => harness.sync());

/** @param {import('./network/core-service').Question} question */
function askOutbound(question) {
  const { policy } = outboundRules.current();
  const asked = policy ? modeFor(policy, scopeChain(question.source)) : null;
  const scope = asked ? asked.scope.replace(/:.*$/, '') : null;
  return outboundPrompts.ask(question, { environment: environmentOf(question.source), mode: asked?.mode || null, scope });
}

// What a tab's programs (code-server, extensions, agents, terminals) can do with the rules: a local
// tab's through the core's proxy (core-service.js coverage); WSL and SSH tabs are not covered yet.
function outboundCapability(tab) {
  const environment = environmentOf({ kind: 'workload', worktree: tab.folder });
  if (/^(wsl|ssh):/.test(environment)) return /** @type {import('./network/coverage').Capability} */ ({ path: 'workloads', environment, level: 'none', state: 'active' });
  return { ...coreService.coverage(tab.id).capability, environment };
}

// The Security view's chips: the mode, the rules, and each environment of the open tabs.
function outboundStatus() {
  return securityStatus({
    rules: outboundRules.current(), app: electronPaths(),
    tabs: [...tabs.values()].map((tab) => {
      const capability = outboundCapability(tab);
      return { environment: capability.environment, capability, watched: coreService.coverage(tab.id).watched, source: { kind: 'workload', worktree: tab.folder, ...(tab.repo ? { repository: tab.repo } : {}) } };
    }),
  });
}

// The approval cards' buttons and the rules made from a card or a row. A row is read here by its
// number, from the activity (Live) or the history (Report), and a new destination by its host,
// never taken from the page.
const securityActions = createSecurityActions({
  rules: outboundRules, prompts: outboundPrompts,
  row: (ref) => {
    if ('newHost' in ref) return outboundHosts.get(ref.newHost);
    if ('report' in ref) return outboundHistory.get(ref.report);
    const event = outboundActivity.recent().find((item) => item.seq === ref.live);
    return event ? feedRecord(event, environmentOf) : null;
  },
  // A rule blocks where the connection's way out enforces: Electron's paths (a tab's workbench
  // and webviews too) always do; a tab's programs only where their way out does. A card's
  // connection is held by the core, which asks only where it enforces.
  enforced: ({ path, source }) => {
    if (path === null || !['core-local', 'workloads'].includes(path) || source.kind !== 'workload') return true;
    const tab = [...tabs.values()].find((item) => item.folder === source.worktree);
    return Boolean(tab) && outboundCapability(tab).level === 'enforce';
  },
});

// A worktree in Strict or Offline whose programs cannot get that mode starts only after the user
// says so (docs/outbound.md#launching-unprotected).
const launchGuard = createLaunchGuard({
  ask: (options) => messageBox(options),
  // A repository's own mode is known once its lookup ends.
  ready: (tab) => tab.repoLookup,
  modeOf: (tab) => {
    const { policy } = outboundRules.current();
    return policy ? outboundModeOf(policy, { kind: 'workload', worktree: tab.folder, ...(tab.repo ? { repository: tab.repo } : {}) }) : null;
  },
  paths: (tab) => [outboundCapability(tab)],
  worktreeOf: (tab) => tab.folder, nameOf: (tab) => tab.name,
  environmentName: (tab) => {
    const environment = outboundCapability(tab).environment;
    if (environment.startsWith('wsl:')) return t('WSL · {distro}', { distro: environment.slice(4) });
    if (environment.startsWith('ssh:')) return t('SSH · {host}', { host: environment.slice(4) });
    return { windows: 'Windows', macos: 'macOS' }[environment] || 'Linux';
  },
});
configureSsh(config);
setGithubHosts(config.githubHosts);
fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
const hooks = new HookServer({ logFile: path.join(dataDir, 'logs', 'hooks.log') });
const sessions = new ConversationStore();
const claudeObserver = new ClaudeObserver(sessions, {
  rollouts: new RolloutProgress({ homeOf: id => tabs.get(id)?.codexHome }),
}).start();
// The live agents' record is independent of Dashboard's optional log scans.
const harnessRecord = new HarnessRecord({ dataDir });
// What Activity observes, kept for Dashboard's Time view and for the timeline after a restart
// (activity-log.js). Rows take back their intervals as the tabs are restored, so this is set up
// before them.
const activityLog = new ActivityLog({ dataDir, timelines: () => sessions.timelines() });
sessions.recall = (id) => activityLog.recall(id);
// The families' states after each change; a conversation without a known folder is the tab's.
function syncActivity() {
  activityLog.sync(sessions.families().map((family) => ({
    id: family.id, state: family.state, folder: family.cwd || tabs.get(family.tabId)?.folder || '',
  })));
}
// The usage limits of the agents' default sign-ins.
const usageLimits = usageTrackers(dataDir);
const usagePolling = new UsagePolling({
  trackers: usageLimits,
  enabled: () => config.agents,
  options: () => ({ extensionsDir: config.resolvedExtensionsDir, cwd: dataDir }),
  changed: () => pushState(),
  log: (record) => fs.appendFile(path.join(dataDir, 'logs', 'usage-refresh.log'), `${JSON.stringify(record)}\n`, () => {}),
});
let usageRefreshTimer;

// The VS Code settings the tabs of each repository's worktrees share.
const userSettings = new SettingsSync({
  dir: path.join(dataDir, 'repos'),
  defaults: DEFAULT_SETTINGS,
  log: (line) => fs.appendFileSync(path.join(dataDir, 'logs', 'settings.log'), `${new Date().toISOString()} ${line}\n`),
});
const projectAccounts = accountProfiles && createProjectAccounts({
  profiles: accountProfiles, dataDir, extensionsDir: config.resolvedExtensionsDir,
  openTabs: () => tabs.values(), busy: () => dialogs.has(dialog => dialog.kind === 'worktree'),
  warn: message => messageBox({ type: 'warning', message }),
});

let accounts;
try {
  accounts = accountProfiles?.enabled() ? projectAccounts : null;
} catch {
  // Keep the launch checks active when saved assignments are unreadable.
  accounts = projectAccounts;
}

const accountUsage = new AccountUsage({ trackers: usageLimits, betaEnabled: () => Boolean(accounts) });

function setMultipleAccounts(enabled) {
  if (!accountProfiles) return { error: t('Project accounts are unavailable.') };
  try {
    const profiles = accountProfiles.setEnabled(enabled);
    accounts = enabled ? projectAccounts : null;
    pushState();
    return { profiles };
  } catch (error) {
    return { error: error.message };
  }
}

function suggestProjectBranch(repo, task) {
  return suggestBranch(repo, task, {
    agent: tabAgent({ folder: repo }), extensionsDir: config.resolvedExtensionsDir, accountEnvFor: accounts?.suggestionEnv,
  });
}

// Tab identity, selection, and pending starts are owned outside Electron.
const startup = new StartupGate();
const lifecycle = new TabLifecycle(tabDependencies());
const tabs = lifecycle.tabs;
const tabPorts = lifecycle.ports;
const { stopRisks, riskLines, confirmStop, confirmCloseTogether, suspendIdleTabs } = createTabRisks({
  tabs, sessions, messageBox, inFront: (tab) => tabPair.inFront(tab),
  persistent: (tab) => !!codeServers.forFolder(tab.folder)?.persistent,
  hosted: (tab) => hosted.uses(tab),
  idleMinutes: () => config.idleSuspendMinutes, suspend: (tab, options) => lifecycle.suspend(tab, options),
});
// The chat of one tab beside the code of another (tab-pair.js).
const tabPair = createTabPair({
  tabs, activeId: () => lifecycle.activeId, view: () => tabStore.view(), idOf: tabIdFor,
  worktrees: () => repositories.worktrees, present: (folder) => !removing.has(folder.toLowerCase()) && folderPresent(folder),
  rows: (tab) => sessions.displayRows(tab.id), shownIds: (tab) => seenConversations.shownIds(tab),
  open: (folder) => { openTab(folder, { activate: false }); }, start: startServer,
  changed: (list) => {
    const both = tabPair.shown();
    if (both) {
      divider.show();
      // The view of a chat alone is wider than its place, so the code goes in front of it.
      raiseView(both.code.view);
    }
    layout();
    showTabs();
    immersiveChat.paired(list);
  },
});
// Where the helper extension in each running tab's VS Code listens: id -> { port, token }.
const helpers = new Map();
const { callHelper, applySettings } = createHelperClient(helpers, {
  remote: (id) => helperAgent(tabs.get(id)?.folder, (folder) => codeServers.forFolder(folder)),
});
// Worktrees being removed (lowercase folder paths), shown as such in the side bar.
const removing = new Set();
// Repositories of the account being cloned (repoKey in clone.js), shown as such in the side bar.
const cloning = new Set();
// The code-server manager of the tabs on Windows, and those of the WSL distributions in use.
const codeServers = createServerRegistry({ createWsl: createWslServers });
const dashboardUsage = createUsageFeed({
  enabled: config.usageFromLogs,
  tokens: {
    dataDir, analyze: analysis.analyze, isAnalysisRunning: analysis.isRunning, sources: () => usageSources(codeServers, config.antigravityHistory),
    log: (line) => fs.appendFile(path.join(dataDir, 'logs', 'token-usage.log'), `${new Date().toISOString()} ${line}\n`, () => {}),
    worktrees: worktreeLister({
      repos: () => (repositories.list || []).map((repo) => repo.path),
      cached: (repo) => repositories.worktrees.get(repo.toLowerCase()),
      read: (repo) => gitWorktrees(repo),
    }),
  },
  pulls: { dataDir, remote: githubRemote, mergedPulls, pullRework },
  knownFolders, runGit, activity: activityLog,
  openPull: (target) => void openNumbered(target.folder, 'pull', target.number),
  openSettings: () => openSettingsDialog('general', 'usageFromLogs'),
});
let tokenUsageTimer;
let win;
let sidebar;
// The title bar, which expands behind the sidebar to show the Harness report.
let harnessView;

// The colors of the VS Code theme in the tab in front, which the side bar and the placeholder
// pages take (see theme.js).
const theme = createThemeState({
  remoteTheme: (tab) => chatRequest(tab, 'theme'),
  file: path.join(dataDir, 'theme.json'), views: () => ({ win, dialogView: appDialogs.view(), harnessView, githubView: github.view() }), tabs,
  systemDark: () => nativeTheme.shouldUseDarkColors,
  activeId: () => lifecycle.activeId, changed: () => pushState(),
  sent: (colors) => {
    harness.sendTheme(colors);
    if (win && process.platform !== 'darwin') win.setTitleBarOverlay(overlayColors(colors, nativeTheme.shouldUseDarkColors));
  },
});
const readTheme = (tab) => theme.read(tab);

function tabIdFor(folder) {
  const hash = crypto.createHash('sha1').update(normalizeFolder(folder).toLowerCase()).digest('hex');
  return `t${hash.slice(0, 10)}`;
}

// A page in the colors of the side bar's theme. `progress`: placeholder.js.
function placeholderUrl(title, detail = '', progress = null) {
  return placeholderPage(title, detail, theme.current(), language(), progress);
}

// ---- State shown in the tab bar ----------------------------------------------------------

const stateView = createViewState({
  deliveryState: (tab, id) => {
    const entry = hooks.delivery?.inbox.get(id);
    if (entry?.tabId === tab.id) return entry.status;
    // A message that reached Claude through its inbox, which the panel does not show.
    return hooks.delivery?.unread(tab.id, id) ? 'delivered' : null;
  },
  lifecycle, sessions, tabAgent, settingsPage: () => dialogs.current?.kind === 'settings' ? appDialogs.view()?.webContents : null,
  update: () => updateCoordinator.displayState, appUpdate: () => selfUpdate.state, removing, cloning,
  repoUsed: () => tabStore.repoUsed(), repoPrompted: () => tabStore.repoPrompted(), agents: () => availableAgents(tabs.get(lifecycle.activeId)), accountUsage,
  harness: () => ({ open: harness.current() }), pair: () => tabPair.folder(),
  installFailures: () => failedInstalls(),
  shown: (tab) => seenConversations.shownIds(tab), pulls: (tab, urls) => conversationPulls.view(tab, urls), theme: () => theme.current(), views: () => ({ win, sidebar, harnessView }),
});
const viewState = stateView.viewState;

// A declaration, as dependencies made above take it before this line runs.
function pushState() {
  harness.sync();
  stateView.push();
  conversationPulls.gather();
  // Tabs opened, closed or found their repository: the Security view's chips follow.
  securityFeed?.refresh();
}

let tabSaveTimer = null;
let tabsRestored = false;

const panelWidths = createPanelWidths({ tabs, inFront: (tab) => tab.id === lifecycle.activeId, save: saveTabs, view: () => tabStore.view() });
const tabStore = createTabStore({
  file: path.join(dataDir, 'tabs.json'), lifecycle, panelWidths,
  present: folderPresent,
});

// Looking into a WSL folder would start its distribution, holding up the caller; a folder that is
// gone shows when its tab starts.
function folderPresent(folder) {
  return configuredFolder(folder) && (Boolean(parseLinuxPath(folder)) || fs.existsSync(folder));
}

function saveTabs() {
  return tabStore.save();
}

async function tellTabsUnread() {
  const { response } = await messageBox({
    type: 'warning', buttons: [t('Restart'), t('Continue without them')], defaultId: 0, cancelId: 1, noLink: true,
    message: t('Your tabs from last time could not be read'),
    detail: t('Another program may be using {file}. Worktabs leaves the file as it is, so tabs you open now are not saved. Restart to try again.', { file: path.join(dataDir, 'tabs.json') }),
  });
  if (response === 0) restartApp();
}

// Repository lookups and conversation events can arrive in bursts. Quitting flushes them.
function scheduleTabSave() {
  clearTimeout(tabSaveTimer);
  tabSaveTimer = setTimeout(saveTabs, 500);
}

// What VS Code web kept in the browser for the instances that listened on `ports`, which no tab
// keeps any more (tab-ports.js): deleted, so that a tab given one of them later starts empty. Not
// the cookies: they are not kept apart by port, so the other tabs' would go too.
/** @type {import('electron').ClearStorageDataOptions['storages']} */
const ORIGIN_STORAGES = ['filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage'];

function clearPortStorage(ports) {
  const partitions = [PARTITION, ...[...sshSessions.values()].map((entry) => entry.partition)];
  return Promise.all(partitions.flatMap((partition) => ports.map((port) =>
    session.fromPartition(partition).clearStorageData({ origin: `http://127.0.0.1:${port}`, storages: ORIGIN_STORAGES }).catch(() => {}))));
}

// ---- Layout --------------------------------------------------------------------------------

const windowLayout = createWindowLayout({
  header: () => ({ open: harness.isOpen(), ...harness.header() }),
  file: path.join(dataDir, 'window.json'), screen, tabs, view: tabStore.view, pair: () => tabPair.shown(), panelWidths,
  views: () => ({ win, sidebar, dialogView: appDialogs.view(), harnessView, githubView: github.view(), divider: divider.view() }),
});
const layout = (force = false) => windowLayout.layout(force);

function addView(view) {
  view.setBackgroundColor(theme.background());
  raiseView(view);
}

// Above the other tabs, and behind the divider and the header.
function raiseView(view) {
  const others = win.contentView.children.filter((child) => child !== view);
  win.contentView.addChildView(view, others.indexOf(others.includes(divider.view()) ? divider.view() : harnessView));
}

const divider = createPairDivider({
  makeView: (preload) => {
    const view = new WebContentsView({ webPreferences: viewPreferences({ preload }) });
    addView(view);
    view.setBackgroundColor('#00000000');
    return view;
  },
  active: () => tabs.get(lifecycle.activeId), inFront: (tab) => lifecycle.current(tab) && tabPair.inFront(tab), ended: () => windowLayout.endSplit(null),
});

// The tabs in front show together, and are hidden together behind a page of the app.
function showTabs() {
  for (const tab of tabs.values()) tab.view.setVisible(inView(tab));
}

// ---- Dialogs -------------------------------------------------------------------------------

// The app draws its dialogs itself, over the whole window and in the colors of the VS Code theme
// (src/dialog/): Electron's are Windows' task dialogs, white whatever the theme. One at a time;
// the others wait.
const appDialogs = createDialogView({
  views: () => ({ win, sidebar }), layout,
  createView: () => {
    const view = new WebContentsView({ webPreferences: viewPreferences({ preload: path.join(__dirname, 'dialog', 'preload.js') }) });
    view.setBackgroundColor('#00000000');
    keepPage(view.webContents);
    return view;
  },
  focused: () => webContents.getFocusedWebContents(),
  activeTab: () => tabs.get(lifecycle.activeId), theme: () => theme.current(),
  refreshSeen: () => {
    seenConversations.refresh();
    stateView.push();
  },
  covering: () => github.view()?.getVisible() ? github.view().webContents : (harness.isOpen() ? harnessView.webContents : null),
});
const dialogs = appDialogs.dialogs;

// A declaration, as dependencies made above take it before this line runs.
function messageBox(options) {
  return appDialogs.messageBox(options);
}

// ---- Tabs ----------------------------------------------------------------------------------

const hosted = hostedViews({
  systemDark: () => nativeTheme.shouldUseDarkColors,
  tabFor: (id) => pageTabs.get(id),
  current: (tab) => lifecycle.current(tab),
  managerFor: (tab) => codeServers.forFolder(tab.folder),
});

const createTabView = createTabViews({
  applyButtons: (tab) => applyLaunchButtons(tab, config.editorSettings), vsCodeLoaded: (tab) => panelWidths.follow(tab),
  report: (tab, agent, input) => {
    if (config.agents.includes(agent) && (agent === 'antigravity' || !parseLinuxPath(tab.folder))) sessions.report(agent, tab.id, input, null);
  },
  guidance: createCodexGuidance(path.join(dataDir, 'codex-guidance.json')),
  makeView: (tab) => new WebContentsView({ webPreferences: viewPreferences({
    ...WORKBENCH_VIEW, partition: workbenchSession(tab.folder).partition,
  }) }),
  frameOf: (processId, routingId) => webFrameMain.fromId(processId, routingId),
  folderFromUrl: (url, tab) => {
    const current = codeServers.forFolder(tab.folder);
    const managers = current?.host ? [current] : codeServers.all().filter((manager) => !manager.host);
    return managers.map((manager) => manager.folderFromUrl(url)).find(Boolean);
  },
  openFile: (file, tab) => openFile(file, tabSource(tab)),
  openTab, openExternal: (url, tab) => openLink(url, tabSource(tab)), hostKeys: handleHostKeys,
  current: (tab) => lifecycle.current(tab), approvalMode: () => config.codexApprovalMode, changed: pushState,
  chatLoaded: (tab, agent) => chatStartupWatch.watch(tab, agent), input: (tab) => seenConversations.soon(tab),
  pageGone: (tab, { replaced = false } = {}) => {
    if (immersiveChat.forget(tab)) pushState();
    if (replaced && lifecycle.current(tab)) lifecycle.reloaded(tab);
  },
});

// An agent chat that does not start in a tab is told once for each version of its extension,
// with the previous version to go back to (chat-startup.js).
const chatStartupWatch = createChatStartupWatch({
  current: (tab) => lifecycle.current(tab), chatFrames: (tab, agent) => agentChatFrames(tab.view.webContents, agent),
  versions: agentExtensionVersions, ask: messageBox,
  rollback: (id) => rollbackExtension(id, localTarget()), reload: reloadTab, log: (line) => logUpdate(`chat: ${line}`),
});

// The version of the agent's extension that a tab runs, and the previous one that Settings can go
// back to: only for an extension imported for this machine. A WSL tab runs the extensions of
// another target, so neither is known there.
function agentExtensionVersions(tab, agent) {
  const id = AGENTS[agent].extension.toLowerCase();
  if (parseLinuxPath(tab.folder)) return { id, version: '', previous: null };
  const record = extensionImports.records(localTarget()).find((item) => item.id === id);
  if (record) return { id, version: record.version, previous: record.previous?.version || null };
  try {
    return { id, version: localExtensions(config.resolvedExtensionsDir).find((item) => item.id === id)?.version || '', previous: null };
  } catch {
    return { id, version: '', previous: null };
  }
}

// Electron and app services adapt the lifecycle's small operations here. They do not decide
// whether an asynchronous result still belongs to a tab or to its current server start.
function tabDependencies() {
  return {
    idOf: tabIdFor,
    resolveFolder: normalizeFolder,
    describe: (folder, provider = config.defaultAgent) => ({
      name: path.basename(folder), branch: null,
      provider: tabAgent({ folder, provider }),
    }),
    mount: (tab) => {
      tab.view = createTabView(tab);
      const pageId = tab.view.webContents.id;
      pageTabs.set(pageId, tab);
      tab.view.webContents.once('destroyed', () => pageTabs.delete(pageId));
      tab.view.webContents.on('focus', () => divider.focusedOn(tab));
      tab.view.setVisible(false);
      addView(tab.view);
      layout();
    },
    unmount: (tab) => {
      win.contentView.removeChildView(tab.view);
      tabPair.closed(tab);
      closeTabPage(tab.view.webContents);
    },
    restoredWslRepo: (folder, saved) => repositories.restoredWslRepo(folder, saved),
    lookupRepo: async (tab) => {
      const [{ repo, outside }, root] = await Promise.all([repositoryOf(tab.folder), repoRoot(tab.folder)]);
      // Local MCP exclusions show a tab without a repository only when Git said so (excluded-folders.js).
      return { repo, root, linkedWorktree: isOtherWorktree(root, repo), outsideGit: outside };
    },
    lookupBranch: (tab) => currentBranch(tab.folder),
    // Also runs once the repository lookup is done, which records the prompts from before it.
    used: (tab) => {
      tabStore.markTabUsed(tab);
      tabStore.markTabPrompted(tab, sessions.tabPromptAt(tab.id));
    },
    prepare: (tab) => startup.wait().then(() => agentReady(tab)).then(async () => {
      if (!await launchGuard.check(tab)) throw notStartedError(tab.name);
    }),
    managerFor: (tab) => codeServers.forFolder(tab.folder),
    stopFailed: (error) => messageBox({ type: 'error', message: t('Could not stop the SSH editor. Reconnect before closing this tab.'), detail: error.message }),
    groupStopFailed: (report) => messageBox({ type: 'error', ...groupStopMessage(report) }),
    canStart: (tab) => updateCoordinator.canStart(tab),
    accountOptions: tab => accounts?.tabOptions(tab),
    startOptions: (tab) => ({ shareSettings: sharedTabSettings(tab) }),
    connect: (tab, { port, cookie }) => hosted.uses(tab) ? undefined : connectInstance(port, cookie, tab.folder),
    navigate: (tab, url) => tab.view.webContents.loadURL(hosted.uses(tab) ? hosted.page(tab) : url),
    placeholder: showTabPlaceholder,
    log: (line) => fs.appendFileSync(path.join(dataDir, 'logs', 'tabs.log'), `${new Date().toISOString()} ${line}\n`),
    exitError: (code) => t('code-server ended (code {code}). Select the tab to restart it.', { code }),
    cleanup: clearTabRuntime,
    cancelReveal: (tab, reason) => conversationOpening.cancelPending(tab, reason),
    startupChanged: () => harness.sync(),
    holdCover: (tab) => hosted.uses(tab) ? null : immersiveChat.hold(tab),
    revealProgress: (tab, event) => conversationOpening.progress(tab, event),
    activate: (tab) => {
      harness.tabActivated();
      tabPair.activated(tab);
      immersiveChat.activated(tabPair.code());
      showTabs();
      seenConversations.refresh();
      // A hidden view can take keyboard focus (electron#54321), so focus this one explicitly;
      // with a dialog up, once it has gone (dialog-view.js).
      if (!dialogs.current) tab.view.webContents.focus();
      if (tab.theme) theme.set(tab.theme);
    },
    confirm: (tab, action) => confirmStop(tab, action),
    confirmTogether: (tabList, name) => confirmCloseTogether(tabList, name),
    canClose: () => Boolean(win),
    reload: (tab) => tab.view.webContents.reload(),
    metadata: (tab) => ({ provider: tabAgent(tab), conversations: sessions.history(tab.id) }),
    restoreMetadata: (tab, entry) => sessions.restoreHistory(tab.id, entry.conversations),
    clearStorage: clearPortStorage,
    save: saveTabs,
    scheduleSave: scheduleTabSave,
    changed: pushState,
  };
}

function showTabPlaceholder(tab, state, detail, progress) {
  const page = tabPlaceholder(tab.name, state, detail, startup.status === 'pending', AGENTS[tabAgent(tab)]?.short, progress);
  tab.view.webContents.loadURL(placeholderUrl(page.title, page.detail, page.progress));
}

function openTab(folder, options) {
  return lifecycle.open(folder, options);
}

// The SHA-256 a code-server build is checked against when no update check is downloading it
// (the first start, WSL): codeServerBuildSha256 in updates.js.
function lookupCodeServerSha256(version, name) {
  return codeServerBuildSha256(version, name, {
    minimumDays: releaseAgeDays(config, 'code-server'),
    runGh: (args) => runAt(null, 'gh', args, 20000),
    log: logUpdate,
  });
}

// The code-server manager of a WSL distribution's tabs (server-registry.js makes one per
// distribution).
function createWslServers(distro) {
  const host = sshHost(distro);
  const manager = new WslCodeServerManager({
    distro,
    persistent: !!host && config.persistentSshHosts.includes(host),
    hosted: !!host && config.hostedSshHosts.includes(host),
    dataDir,
    version: () => config.codeServerVersion,
    download: (options) => downloadRelease({ dataDir, lookupSha256: lookupCodeServerSha256, ...options }),
    extensionSpecs: target => extensionSpecs(target).filter(spec =>
      !manager.hosted || typeof spec === 'string' || spec.id !== AGENTS.antigravity.extension.toLowerCase()),
    // A Linux package is prepared per architecture and installed by the distribution.
    // A failed download should not keep a tab of the other agent from opening.
    beforeSync: async (target, onProgress) => {
      for (const agent of agentsForLocation(config.agents, manager.hosted)) {
        if (hasAgent(agent, target)) continue;
        const name = AGENTS[agent].label;
        onProgress(t('Installing {name} from Open VSX…', { name }));
        await ensureAgent(agent, target, { whenIdle: true }).catch((error) => logUpdate(`${name} for ${target} not taken: ${error.message}`));
      }
    },
    galleryInstallSpec: (id, target) => galleryInstallSpec(id, target),
    galleryInstalled: (id, target, distro) => galleryInstalled(id, target, distro),
    galleryFailed: (id, target, version, error, distro) => galleryFailed(id, target, version, error, distro),
    windowsExtensionsDir: config.resolvedExtensionsDir,
    hooks: host ? { token: crypto.randomBytes(24).toString('hex') } : hooks,
    locale: config.resolvedLocale,
    managedSettings: managedSettings(),
    log: logUpdate,
    // Local MCP reaches WSL tabs through their WSL agent. SSH tabs are not connected.
    agentEnv: host ? undefined : agentTokens.env(),
    // Codex in WSL gets its messages through the agent (wslRelay). SSH tabs get no delivery.
    deliveryKey: host ? undefined : (id) => tabs.has(id) ? hooks.delivery?.prepare(tabs.get(id)) : undefined,
  });
  manager.on('exit', onServerExit);
  // What the distribution's agent relays for local MCP. SSH tabs are not connected.
  const relay = wslRelay({ manager, tokens: agentTokens, hooks, listener: () => listenerStatus(localMcpServer),
    localInput: (tabId, input) => localHookInput(tabs.get(tabId)?.folder, input) });
  manager.on('ask', (request, reply) => (host ? reply({ status: 404 }) : relay(request, reply)));
  // Hooks and the helper extension's requests from the distribution, through its agent.
  // A Claude Code session's inbox comes with its SessionStart. SSH hosts get no delivery.
  manager.on('request', (route, tabId, procId, raw, inbox) => {
    if (host && (!manager.instances.has(tabId) || route === 'explore')) return;
    hooks.receive(route, tabId, procId, raw, host ? null : inbox);
  });
  manager.on('proc-exit', (procId) => {
    sessions.endProc(procId);
    // claude gives no token back: it replaces its wrapper, which cannot release it at exit.
    agentTokens.drop((holder) => holder.procId === procId);
  });
  return manager;
}

// The distributions of the listed repositories, as the last run left the list, and of the open
// tabs (see prepareWsl in server-registry.js).
async function prepareWsl() {
  const repos = repositories.list || (await refreshRepos());
  codeServers.prepareWsl([...repos.map((repo) => repo.path), ...[...tabs.values()].map((tab) => tab.folder)]);
}

function onServerExit(tabId, code, owner) {
  lifecycle.exited(tabId, code, owner);
}

function startServer(tab) {
  return lifecycle.start(tab);
}

function sharedTabSettings(tab) {
  if (!tab.repo) return null;
  return (target) => userSettings.attach({
    ...target,
    tabId: tab.id,
    repo: tab.repo,
    managed: { ...target.managed, ...onboardingSettings(tab.linkedWorktree) },
    unshared: ONBOARDING_SETTINGS,
    worktreeTabs: () => worktreeTabIds(tab.repo),
    apply: (changes) => applySettings(tab.id, changes),
  });
}

// The tabs of a repository's worktrees, open or not: the first time one of them starts, their
// settings make those the repository's tabs share.
async function worktreeTabIds(repo) {
  const worktrees = await gitWorktrees(repo).catch(() => []);
  return worktrees.map((worktree) => tabIdFor(worktree.path));
}

function activateTab(id) {
  lifecycle.activate(id);
}

// Branches and worktrees also change outside the app (a checkout in a terminal or Claude
// itself), so they are read again when the window comes to the front and when a Claude
// turn ends. The side bar reads the worktrees of `repos` (every expanded one when null).
async function refreshGit(tabList = [...tabs.values()], repos = null) {
  const changed = await Promise.all(
    tabList.map(async (tab) => {
      const branch = await currentBranch(tab.folder);
      if (branch === tab.branch) return false;
      tab.branch = branch;
      return true;
    }),
  );
  if (changed.some(Boolean)) pushState();
  // Not only those of `repos`: an agent may have merged one in another repository.
  conversationPulls.refresh(repos ? 'now' : 'stale');
  if (sidebar && !sidebar.webContents.isDestroyed()) sidebar.webContents.send('worktrees:reload', repos);
}

function cycleTab(step) {
  if (!lifecycle.order.length) return;
  const index = Math.max(0, lifecycle.order.indexOf(lifecycle.activeId));
  activateTab(lifecycle.order[(index + step + lifecycle.order.length) % lifecycle.order.length]);
}

// Runtime state is cleared for both agents. Conversation rows stay, idle, for a stopped open tab;
// closing removes them. Reveal timers are cleared by the lifecycle on the captured tab.
function clearTabRuntime(tab, { keepRows }) {
  agentTokens.dropTab(tab.id);
  hooks.assignments?.clear(tab.id);
  hooks.delivery?.clear(tab.id);
  sessions.clearTab(tab.id, { keepRows });
  accountUsage.clearTab(tab.id);
  helpers.delete(tab.id);
  immersiveChat.forget(tab);
}

function closeTab(id, options) {
  return lifecycle.close(id, options);
}

function closeTabsTogether(ids, name) {
  return lifecycle.closeTogether(ids, name);
}

function suspendTab(tab, options) {
  return lifecycle.suspend(tab, options);
}

function restartServer(tab) {
  return lifecycle.restart(tab);
}

function reloadTab(tab) {
  return lifecycle.reload(tab);
}

// ---- Updates -------------------------------------------------------------------------------

function logUpdate(line) {
  fs.appendFileSync(path.join(dataDir, 'logs', 'updates.log'), `${new Date().toISOString()} ${line}\n`);
}

const probeInstance = createUpdateProbe({
  dataDir, config, servers: codeServers.local, reserved: (id) => tabPorts.reserved(id), clearPortStorage, startupExtensions,
  connect: connectInstance,
  hiddenView: () => {
    const view = new WebContentsView({ webPreferences: viewPreferences(WORKBENCH_VIEW) });
    const contentsId = view.webContents.id;
    updateProbeContents.add(contentsId);
    view.setVisible(false);
    addView(view);
    view.setBounds(windowLayout.contentBounds());
    // The probe has no tab, so normal tab registration ignores its helper.
    const registered = (id, endpoint) => {
      if (id === UPDATE_PROBE_ID) helpers.set(id, endpoint);
    };
    hooks.on('helper', registered);
    return {
      webContents: view.webContents,
      openChat: (agent) => callHelper(UPDATE_PROBE_ID, '/show-chat', { agent }),
      close: () => {
        hooks.off('helper', registered);
        helpers.delete(UPDATE_PROBE_ID);
        updateProbeContents.delete(contentsId);
        instancePorts.delete('');
        win.contentView.removeChildView(view);
        view.webContents.close();
      },
    };
  },
});

// status: 'none' | 'available' | 'preparing' (download) | 'waiting' (for the busy tabs named in
// `busy`) | 'applying' | 'done' | 'failed'. items: the updates, [{ kind, id, name, from, to }].
const {
  coordinator: updateCoordinator, applyOfferedUpdate, retryUpdate, checkForUpdates, checkLocalExtensionUpdates, cancelUpdate, dismissUpdate, releaseAgesChanged,
  updateRisks, extensionSpecs, rememberCandidate, extensionState, queueExtensionImports, useOpenVsx, repairExtension, rollbackExtension, pruneSnapshots,
  ensureAgent, hasAgent, galleryInstallSpec, galleryInstalled, galleryFailed, failedInstalls, dismissFailedInstalls, retryExtension, installHeldExtension, installEarly,
} = createAppUpdates({
  config, saveConfig, dataDir, tabs, servers: codeServers.local, wslServers: codeServers.wsl, extensionImports,
  pause: (tab) => {
    // A client update must leave supervised jobs running. Their extensions
    // are updated on the next clean start after the last editor stops.
    if (codeServers.forFolder(tab.folder)?.persistent) return;
    lifecycle.stop(tab);
    tab.view.webContents.loadURL(placeholderUrl(tab.name, t('Updating extensions')));
  },
  start: startServer, stopRisks, callHelper, helperExtensions, refreshResolvedExtensions, probe: probeInstance,
  afterRepair: async () => {
    // Let the repair release the update coordinator before the initial update check.
    if (await startup.retryAfterRepair()) setImmediate(startBackgroundServices);
  },
  messageBox, changed: pushState, log: logUpdate, find: findUpdates, conversations: (id) => sessions.conversations(id),
  // Chromium's network stack, so the system proxy settings apply to the downloads.
  openVsx: createOpenVsx({ fetch: (url, options) => net.fetch(url, options) }),
});
// Left behind by earlier versions of the app, which never deleted a replaced snapshot, or by a
// run that quit in the middle of an import. Only in the instance that holds the lock: another
// one, started while the first stages an import, would delete what has no record yet.
if (primaryInstance) pruneSnapshots();
// Kept for the tabs an earlier run left on a replaced version (obsolete.js). None runs now.
if (primaryInstance) {
  try { releaseVersions(config.resolvedExtensionsDir); }
  catch (error) { logUpdate(`could not let go of the replaced versions: ${error.message}`); }
}

// ---- Updates of Worktabs itself ------------------------------------------------------------

const SELF_UPDATE_DIR = path.join(dataDir, 'app-update');
const SELF_UPDATE_RESULT = path.join(SELF_UPDATE_DIR, 'result.json');
const SELF_UPDATE_FILE = path.join(dataDir, 'app-update.json');
const selfTarget = updateTarget({ execPath: process.execPath, resourcesPath: process.resourcesPath, isPackaged: app.isPackaged, exists: fs.existsSync });

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const selfUpdate = createSelfUpdate({
  currentVersion: app.getVersion(),
  appPath: selfTarget.appPath,
  reason: selfTarget.reason,
  previewReleases: config.previewReleases,
  savePreviewReleases: (previewReleases) => {
    saveConfig({ ...config, previewReleases }, ['previewReleases']);
    config.previewReleases = previewReleases;
  },
  find: async (options) => newestRelease(await fetchReleases({ runGh: (args) => runAt(null, 'gh', args, 20000), getJson }), app.getVersion(), {}, options),
  stage: (release, onProgress) => {
    const net = require('./self-update/net');
    return stageRelease({ release, appPath: selfTarget.appPath, dataDir, onProgress, ...net });
  },
  swap: ({ staged, container }, version, relaunch) => {
    fs.mkdirSync(SELF_UPDATE_DIR, { recursive: true });
    fs.rmSync(SELF_UPDATE_RESULT, { force: true });
    let script;
    if (process.platform !== 'win32') {
      script = path.join(SELF_UPDATE_DIR, 'swap.sh');
      fs.writeFileSync(script, swapScript());
    }
    const { command, args, env: values, verbatim } = swapCommand({
      pid: process.pid, appPath: selfTarget.appPath, staged, container, old: stagingPaths(selfTarget.appPath).old,
      version, result: SELF_UPDATE_RESULT, relaunch, script,
    });
    // The new version starts as from Explorer or Finder, not as a child of this one, but with the
    // data folder this one runs with.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key === 'WORKTABS_DATA_DIR' || !/^(ELECTRON_|WORKTABS_)/i.test(key)));
    // Not in the app's folder (its working folder when started from a shortcut): Windows does not
    // rename a folder that a process runs in.
    spawn(command, args, {
      cwd: SELF_UPDATE_DIR, detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim, env: { ...env, ...values },
    }).unref();
  },
  risks: async () => {
    const { busy, unobserved } = await updateRisks();
    // A code-server update in the middle of switching would be cut off.
    return { busy: updateCoordinator.busy ? [...busy, 'code-server'] : busy, unobserved };
  },
  quit: () => win?.close(),
  skipped: () => readJsonFile(SELF_UPDATE_FILE)?.skipped || '',
  skip: (version) => fs.writeFileSync(SELF_UPDATE_FILE, JSON.stringify({ skipped: version })),
  lastResult: () => {
    const text = fs.existsSync(SELF_UPDATE_RESULT) ? fs.readFileSync(SELF_UPDATE_RESULT, 'utf8') : null;
    fs.rmSync(SELF_UPDATE_RESULT, { force: true });
    return text === null ? null : readSwapResult(text);
  },
  changed: pushState, log: (line) => logUpdate(`worktabs: ${line}`),
});

// Checks for a new version of Worktabs at start and then twice a day, as the app may stay open
// for days. The timer runs either way and asks updateCheck each time, so that turning it on or
// off in Settings applies without a restart.
function startSelfUpdates() {
  if (!selfTarget.checkable) return;
  if (selfTarget.appPath) {
    try { removeLeftovers(selfTarget.appPath); }
    catch (error) { logUpdate(`worktabs: could not remove the last update's folders: ${error.message}`); }
  }
  selfUpdate.showLastResult();
  if (config.updateCheck) selfUpdate.check();
  setInterval(() => {
    if (config.updateCheck) selfUpdate.check();
  }, 12 * 60 * 60 * 1000);
}

// ---- Repositories and settings -------------------------------------------------------------

const REPOS_FILE = path.join(dataDir, 'repos.json');
const cachedRepos = readRepoCache(REPOS_FILE);
// "wsl" (every distribution) becomes the distributions the last list had repositories from,
// before that list is used, so that the same repositories show. Remove after 2027-01-20 (about
// v0.30): settings from v0.24 and earlier. See #485.
migrateRepoSources({ config, saveConfig, cached: cachedRepos?.repos ?? null, log: logRepos });
// A removed source must not wake a WSL distribution from the previous run.
if (cachedRepos) cachedRepos.repos = cachedRepos.repos.filter((repo) => {
  if (!configuredFolder(repo.path)) return false;
  if (!parseLinuxPath(repo.path) || parseSshPath(repo.path)) return true;
  return config.repos.includes(repo.path) || config.repoSources.some((source) =>
    repo.sources.some((name) => name.toLowerCase() === source.toLowerCase()));
});
const repositories = new RepositoryService({
  config: () => config,
  tabs: () => tabs,
  catalog: repoCatalog,
  remotes: readRemotes,
  visibility: repoVisibility,
  hosts: signedInHosts,
  owned: ownedRepos,
  pulls: approvedPulls,
  running: runningDistros,
  now: Date.now,
  write: (cache) => writeRepoCache(REPOS_FILE, cache),
  log: logRepos,
  changed: sendRepos,
}, cachedRepos);
const conversationPulls = createConversationPulls({
  // gh runs where the folder is: a tab that is not running must not start WSL or an SSH connection.
  linked: () => [...tabs.values()].filter((tab) => !parseLinuxPath(tab.folder) || tab.server === 'running')
    .map((tab) => ({ folder: tab.folder, repo: tab.repo, urls: sessions.linkedPulls(tab.id) })),
  states: pullStates, remote: (repo) => repositories.remotes.get(repo.toLowerCase()),
  // Tabs are restored before the shell's PATH is known, and a gh not found is remembered.
  hosts: async (folder) => { await shellEnvReady; return signedInHosts(folder); },
  githubRemote: async (repo) => { await shellEnvReady; return githubRemote(repo); },
  changed: pushState, log: logRepos,
});
const APPROVED_EVERY = 5 * 60 * 1000;
const APPROVED_AGAIN = 60 * 1000;

function logRepos(line) {
  fs.appendFileSync(path.join(dataDir, 'logs', 'repos.log'), `${new Date().toISOString()} ${line}\n`);
}

function repoMessage() { return repositories.message(); }
function unclonedView() { return repositories.uncloned(); }
function refreshRepos(options) { return repositories.refresh(options); }
function rememberWorktrees(repo, items) {
  repositories.remember(repo, items);
  const before = tabPair.folder();
  tabPair.refreshed(repo, items);
  stateView.refreshed(repo, items);
  // In Chat there may be no editor tab to signal the change in selection.
  if (before !== tabPair.folder()) stateView.push();
}
function refreshApproved(all = false) { return repositories.refreshApproved(all); }

function sendRepos() {
  harness.sync();
  if (sidebar && !sidebar.webContents.isDestroyed()) sidebar.webContents.send('repos:update', repoMessage());
}

// Listing running distributions never starts one. Periodic reads preserve sleeping caches.
async function runningDistros() {
  const { names } = await listDistros({ args: ['-l', '--running', '-q'] });
  return names && new Set(names.map((name) => name.toLowerCase()));
}

// The Locations page in Settings. After a change, SSH trusts only the hosts now chosen, and
// the list is read again (which also updates the side bar's card about new distributions, the
// repositories added by hand and, through the owned repositories, "Repositories not cloned").
// New githubHosts make every remote be read again. Hidden owners alone need no read: the
// section is worked out again as it is sent.
const sourcesPane = createSourcesPane({
  config, saveConfig, repos: () => repositories.list || [], listDistros, sshHosts: () => readSshHosts(),
  hasGhq: () => hasGhq(null), run, log: logRepos,
  showOpenDialog: (options) => dialog.showOpenDialog(win, options),
  changed: (keys) => {
    if (keys.includes('githubHosts')) {
      setGithubHosts(config.githubHosts);
      repositories.invalidateRemotes();
      // The side bar keeps what it read of each expanded repository's remote.
      if (sidebar && !sidebar.webContents.isDestroyed()) sidebar.webContents.send('repos:forget-github');
    }
    if (keys.length && keys.every((key) => key === 'hiddenGithubOwners')) {
      sendRepos();
      return;
    }
    configureSsh(config);
    refreshRepos({ again: true });
  },
});

// Settings, the repositories added by hand, and extensions picked by hand.
const antigravityPermissions = shellEnvReady.then(() => createAntigravityPermissions(os.homedir(), process.env));
const { saveSettings, setupAgents, addRepository, addRepositoryFromSettings, setUpdateCheck, addExtension, removeExtension, openConfigFile, browseExtensionSource, openDesktopCode } = createSettingsActions({
  config, antigravityPermissions, saveConfig, applySettings, applyButtons: applyLaunchButtons, tabs, servers: codeServers.local, wslServers: codeServers.wsl, managedSettings,
  extensionSpecs, refreshResolvedExtensions, ensureAgent, log: logUpdate,
  usagePolling, pushState, messageBox, showOpenDialog: (options) => dialog.showOpenDialog(win, options),
  openPath: (target) => shell.openPath(target), repositories, refreshRepos, repoRoot,
  rememberCandidate, readVsix, localExtensions, saveSources: sourcesPane.save,
  // A new stalled period shows on the Dashboard at once.
  dashboardChanged: () => visualizer.refreshStalled(),
  usageChanged: () => {
    // Stop a history scan even when only its Antigravity permission changed.
    dashboardUsage.setEnabled(false);
    dashboardUsage.setEnabled(config.usageFromLogs);
    void visualizer.refreshUsage();
  },
  outboundChanged: () => securityFeed?.refresh(),
});

// The Local MCP page in Settings. The listener itself starts once, when the app does.
const LOCAL_MCP_FILE = path.join(dataDir, 'local-mcp.json');
/** @type {import('node:http').Server | undefined} */
let localMcpServer;
// The tokens of the agent processes Worktabs connects to local MCP (Settings → Local MCP).
const agentTokens = new AgentTokens();
// Where a tab's agents run, for local MCP: WSL tabs reach the listener through their WSL agent.
// SSH tabs are left out: the listener would be open to the remote host.
/** @param {string} tabId @returns {'local' | 'wsl' | null} */
const agentTabKind = (tabId) => {
  const tab = tabs.get(tabId);
  if (!tab || parseSshPath(tab.folder)) return null;
  return parseLinuxPath(tab.folder) ? 'wsl' : 'local';
};
const agentTab = (/** @type {string} */ tabId) => !!agentTabKind(tabId);
const localMcp = new LocalMcpSettings({
  file: LOCAL_MCP_FILE, controlPort: config.controlPort, tabs, discover: mcpDiscovery(tabs, sessions),
  listener: () => listenerStatus(localMcpServer), tokens: agentTokens, agentProcs: () => agentProcs(sessions, agentTab),
});
hooks.agentTokens = agentLauncher({
  tokens: agentTokens, read: () => readGrants(LOCAL_MCP_FILE), listener: () => listenerStatus(localMcpServer), tabKind: agentTabKind,
});
const localMcpErrors = {
  invalid: () => t('local-mcp.json has an entry Worktabs cannot read. Open the file to fix it.'),
  port: () => t('Choose a port from 1024 to 65535 that Worktabs does not use for its control server.'),
  missing: () => t('This client no longer exists.'),
  managed: () => t('This client is set up in local-mcp.json. Change its access there.'),
};
/** @param {(...args: any[]) => any} action */
const localMcpAction = (action) => async (...args) => {
  try {
    return { ...await action(...args), state: await localMcpState() };
  } catch (error) {
    const message = localMcpErrors[/** @type {keyof typeof localMcpErrors} */ (error.message)];
    if (!message) throw error;
    return { error: message(), state: await localMcpState() };
  }
};
async function localMcpState() {
  const { clients, agents } = localMcp.status();
  const exclude = [...clients, ...Object.values(agents)].flatMap((holder) => holder.exclude);
  const targets = await exclusionTargets(repositories.list || [], tabs, exclude);
  // Read again: the lookups above can change what each client sees.
  const state = localMcp.status();
  return { ...state, agentWords: localMcp.agentWords(state), targets };
}

// Quits like closing the window, then starts again. With an update ready, the update's own
// restart does both.
let relaunchRequested = false;
function restartApp() {
  if (['ready', 'waiting'].includes(selfUpdate.state.status)) return selfUpdate.restart();
  relaunchRequested = true;
  win?.close();
}

// One Settings dialog at a time. Resolves once it shows, not when it closes.
// `focus`: the field to put the focus on, for a link that opens Settings at one option.
async function openSettingsDialog(section = 'general', focus = '') {
  const permissions = await antigravityPermissions;
  if (!win) return;
  let profiles;
  try {
    profiles = accounts ? accountProfiles.list() : undefined;
  } catch (error) {
    return messageBox({ type: 'error', message: error.message });
  }
  return appDialogs.openOnce(settingsDialog(config, {
    antigravityPermissionPreset: permissions.read(),
    accountProfiles: profiles, section, focus, appVersion: app.getVersion(), canCheckApp: selfTarget.checkable,
    // Only the extensions the user added: Worktabs adds the agents' and the language pack itself.
    extensions: extraExtensions(config.extensions),
    // What "Follow the system" stands for, now (the app took it at start).
    systemLanguage: resolveLanguage('', app.getPreferredSystemLanguages()),
  }));
}

// Shows a folder in the file manager, or with `select` an item selected in its folder. On
// Windows that is a new tab of the front Explorer window, or a new window (claude-wrap.exe
// --explore); started by the app, it may bring the window to the front. Elsewhere the shell opens
// it (in Finder, or the Linux desktop's file manager), as Windows does without the wrapper.
function openInExplorer(target, { select = false } = {}) {
  if (process.platform !== 'win32' || !fs.existsSync(WRAP_EXE)) {
    if (select) shell.showItemInFolder(target);
    else shell.openPath(target);
    return;
  }
  execFile(WRAP_EXE, [select ? '--explore-select' : '--explore', target], { windowsHide: true }, () => {});
}

// VSIX files of the app's helper extension (helper-extension/, packed by npm run build:native).
// Without one the app still works, just without the commands it adds.
function helperExtensions() {
  try {
    return fs.readdirSync(NATIVE_DIR).filter((file) => file.endsWith('.vsix')).map((file) => path.join(NATIVE_DIR, file));
  } catch {
    return [];
  }
}

// ---- Adding and removing worktrees ---------------------------------------------------------

const { addWorktreeDialog, addingTo, addWorktreeTab, suggestWorktreeBranch } = createWorktreeAdding({
  accountLabel: repo => accounts?.label(repo, tabAgent({ folder: repo })), defaultAgent: repo => tabAgent({ folder: repo }), suggestBranch: suggestProjectBranch,
  dialogs, windowOpen: () => Boolean(win), remotes: () => repositories.remotes, githubRepo, addWorktree,
  setBranchLink, gitMessage, firstPrompt, openTab, tabs, forgetFocus: appDialogs.forgetFocus,
  send: (channel, ...args) => {
    if (sidebar && !sidebar.webContents.isDestroyed()) sidebar.webContents.send(channel, ...args);
  },
  refreshGit, messageBox,
});

const { removalCheck, confirmRemoveWorktree, removeWorktreeNow } = createWorktreeRemoval({
  tabs, removing, tabIdFor, stopRisks, conversations: (id) => sessions.conversations(id),
  worksIn: (id, folder) => sessions.worksIn(id, folder),
  messageBox, openTab, closeTab, pushState, refreshGit, serversFor: codeServers.forFolder, clearPortStorage,
  forgetPort: (id) => tabPorts.forget(id), saveTabs, notifyBranchDeleted: (branch, tip) => notifyBranchDeleted(branch, tip),
  removableWorktree, worktreeChanges, unsharedCommits, ignoredOnlyHere, githubRepo, branchLinks,
  branchPulls, mergedAtHead, removeWorktree, deleteBranch, gitMessage,
});

// ---- Cloning repositories of the account ---------------------------------------------------

// Where to clone, cloning, and the dialog that asks where are in clone-coordinator.js; the menus
// and the native folder picker are here.
const { ownedRepo, isCloning, clonePlaces, refreshDistros, hideOwner, startClone, openCloneDialog, openUrlDialog, dialogRequests: cloneRequests } = createCloneCoordinator({
  config, saveConfig, repositories, cloning, dialogs, messageBox, pushState, sendRepos, refreshRepos,
  cloned: (folder) => {
    if (sidebar && !sidebar.webContents.isDestroyed()) sidebar.webContents.send('repos:cloned', folder);
  },
  log: logRepos,
  pickFolder: async ({ title, defaultPath }) => {
    const result = await dialog.showOpenDialog(win, { title, defaultPath, properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0] || null;
  },
  windowOpen: () => Boolean(win),
  hasGhq, gitProtocol, cloneRepo, placeFolder, listDistros,
  // A URL over SSH may name a Host of ~/.ssh/config; the listed remotes are read by the host it
  // stands for.
  sshHostname: (folder, host) => githubLookup.sshHostname(folder, host),
});

// ---- GitHub and menus ----------------------------------------------------------------------

const { openGithub, openNumbered, openChecks, branchPage, repoInfo, pullRequests } = createGithubPages({
  githubRepo, readGithubRepo, pageUrl, checksUrl, branchPulls, hasBranchPage, openExternal: openLink,
  log: logRepos,
});

async function chooseFolder() {
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0] || null;
}

function pullsOf(tabId, sessionId) {
  const tab = tabs.get(tabId);
  return tab ? conversationPulls.view(tab, sessions.pullsOf(tabId, sessionId)) : [];
}

function openConversationPull(tabId, sessionId, url) {
  if (sessions.pullsOf(tabId, sessionId).includes(url)) openLink(url);
}

const { showAddMenu, showTabMenu, showRepoMenu, showWorktreeMenu, showCloneMenu, showUnclonedMenu, showOwnerMenu, showPullsMenu } = createMenus({
  pullsOf,
  worktrees: repo => repositories.worktrees.get(repo.toLowerCase()) || [],
  accountMenu: repo => accounts?.menu(repo) || [],
  persistent: tab => !!codeServers.forFolder(tab.folder)?.persistent,
  popup: (template) => Menu.buildFromTemplate(template).popup({ window: win }),
  tabs, order: () => lifecycle.order, remotes: () => repositories.remotes, owned: () => repositories.owned,
  chooseFolder, addRepository, openTab,
  restartServer, suspendTab, reloadTab, closeTab, closeTabsTogether, addWorktreeDialog,
  removableWorktree, confirmRemoveWorktree, isGitFolder, openInExplorer, copy: (text) => clipboard.writeText(text),
  openExternal: openLink, openGithub, branchPage,
  ownedRepo, isCloning, startClone, hideOwner, cloneByUrl: () => openUrlDialog(),
  // A distribution installed since the last read shows from the next menu: reading it first would
  // hold the menu up for wsl.exe.
  clonePlaces: () => { refreshDistros(); return clonePlaces(); },
});

// ---- Keys and notifications ----------------------------------------------------------------

function handleHostKeys(event, input, contents) {
  const tab = tabs.get(lifecycle.activeId);
  const startupVisible = !harness.isOpen() && Boolean(tab?.startup || tab?.pendingReveal);
  // A viewer frame does not bubble Escape to the header. Leave the header's own
  // key handling alone so a native picker can consume Escape first.
  const viewerFocused = input.key === 'Escape' && contents === harnessView.webContents && harness.isHome()
    && Boolean(contents.focusedFrame && contents.focusedFrame !== contents.mainFrame);
  const action = hostKeyAction(input, { dialogOpen: Boolean(dialogs.current), startupVisible, viewerFocused });
  if (!action) return;
  event.preventDefault();
  if (action === 'back') return harness.close();
  if (action === 'startup') {
    const header = harnessView.webContents;
    if (contents === header) tab.view.webContents.focus();
    else {
      header.focus();
      header.send('startup:focus');
    }
  } else cycleTab(action === 'next' ? 1 : -1);
}

// Whether the person sees the tab: GitHub, Home, Security and the report cover it.
const inView = (tab) => tabPair.inFront(tab) && !harness.isOpen();

const reviewCount = createReviewCount({
  tabs, changed: pushState,
  // Git names the files from the worktree's root, which a tab may open a folder of.
  read: (tab) => readChanges(tab.root || tab.folder, { git: (at, args) => runGit(at, args, 15000), stat: (file) => fileStat(file), limit: 500 }),
  watching: (tab) => immersiveChat.watching(tab),
});

const { openFromNotification, bringWindowToFront, onSessionState, onToolUsed, notifyBranchDeleted, notifyApproval } = createSessionNotices({
  Notification, window: () => win, tabs, sessions, activeId: () => lifecycle.activeId,
  refreshSeen: () => seenConversations.refresh(), revealSession, refreshGit, refreshApproved,
  finished: (tab, id) => void reviewCount.finished(tabPair.worksIn(tab, id)),
});

const seenConversations = new SeenConversations({
  activeTab: () => tabs.get(lifecycle.activeId),
  focused: () => Boolean(win?.isFocused()) && !dialogs.current && !harness.isOpen(),
  hasUnread: (tab) => sessions.hasUnread(tab.id),
  conversations: (tab) => sessions.conversations(tab.id),
  markSeen: (tab, id) => sessions.markSeen(tab.id, id),
  changed: () => pushState(),
  read: async (tab) => {
    if (tab.server !== 'running' || tab.view.webContents.isDestroyed()) return [];
    // A stuck renderer must not hold up future checks or a newly selected tab.
    return within(shownConversations(tab.view.webContents), 1000, []);
  },
});

function onSessionsChange(tabId) {
  const tab = tabs.get(tabId);
  if (tab) {
    tab.lastUsed = Date.now();
    tabStore.markTabPrompted(tab, sessions.tabPromptAt(tabId));
  }
  pushState();
  scheduleTabSave();
}

function chatRequest(tab, action) {
  if (!hosted.enhanced(tab)) return null;
  return codeServers.forFolder(tab.folder).hostedRequest(tab.id, { type: 'chat', action });
}

const { showAgentChat, startFirstConversation } = createChatPanel({
  chatRequest,
  tabs, runCheck: (tab) => lifecycle.runCheck(tab), tabAgent, panelWidths, callHelper,
  messageBox, copy: (text) => clipboard.writeText(text),
});
const immersiveChat = createImmersiveChat({
  chatRequest, supportsChat: (tab) => !hosted.uses(tab) || hosted.enhanced(tab),
  tabs, runCheck: (tab) => lifecycle.runCheck(tab), helpers, callHelper, tabAgent,
  seedWidths: panelWidths.seed, suggestWidths: panelWidths.suggest,
  layout: () => layout(), changed: pushState, messageBox,
  chosen: tabStore.view, switchWidth: windowLayout.switchWidth, inFront: tabPair.inFront, inView, count: reviewCount,
  pair: tabPair, showAgentChat,
  keep: (view) => {
    tabStore.chooseView(view);
    tabPair.update();
    panelWidths.apply();
    // Review can have a chat width of its own.
    layout();
  },
});

// Chat, Review or Code in the header.
function showView(view) {
  harness.showCode();
  tabPair.press();
  return immersiveChat.choose(view);
}

// Switches to the tab and brings one of its conversations to the front. The helper
// extension in the tab's VS Code does the latter once it registers.
const conversationOpening = createConversationOpening({
  tabs, helpers, sessions, activeId: () => lifecycle.activeId, runCheck: (tab) => lifecycle.runCheck(tab),
  openTab, tabAgent, callHelper, readTheme,
  activateTab: (tabId, sessionId) => {
    tabPair.expect(tabId, sessionId);
    activateTab(tabId);
  },
  startFirstConversation,
  // Beside another tab's chat, a tab starts without its own.
  showAgentChat: async (tab) => { if (tabPair.roleOf(tab) !== 'code') await showAgentChat(tab); },
  follow: immersiveChat.follow,
  reload: (tab, needed) => lifecycle.reload(tab, needed),
  log: (record) => fs.appendFile(path.join(dataDir, 'logs', 'reveal.log'), `${JSON.stringify(record)}\n`, () => {}),
  focused: () => Boolean(win?.isFocused()), messageBox, pushState, refreshSeen: () => seenConversations.refresh(),
  // What the pages of the agent's extension in view show, each waiting for the thread a while.
  read: async (tab, threadId, agent) => {
    const frames = await visibleAgentFrames(tab.view.webContents, agent);
    const script = providerOf(agent).chat.confirm.script(threadId);
    return frames.map((frame) => frame.executeJavaScript(script).catch(() => null));
  },
});

function revealSession(tabId, sessionId) {
  return conversationOpening.revealSession(tabId, sessionId);
}

// The conversation each badge at the top of the side bar went to last, by state, so the next
// click goes on to the one after it.
const lastRevealed = {};

// Brings the next conversation in `state` ('waiting', 'working') to the front.
function revealNext(state) {
  const next = nextConversation(sessions.inState(state, lifecycle.order), lastRevealed[state]);
  if (!next) return;
  lastRevealed[state] = next.id;
  revealSession(next.tabId, next.id);
}

// Hides the indicators of a finished conversation's subagents that were never heard to end
// (#457). Nothing stops, and the stop warnings still count them.
function dismissQuietChildren(tabId, sessionId) {
  if (sessions.dismissQuietChildren(tabId, sessionId)) pushState();
}

// Hides one Activity row of a Claude subagent not confirmed to end (#504). Nothing stops.
function dismissSubagent(tabId, sessionId, seq) {
  if (sessions.dismissSubagent(tabId, sessionId, seq)) pushState();
}

// Takes a conversation off the side bar's list. Its claude goes on (see ConversationStore.archive).
function archiveSession(tabId, sessionId) {
  if (sessions.archive(tabId, sessionId)) {
    syncActivity();
    saveTabs();
    pushState();
  }
}

// ---- Title bar views -----------------------------------------------------------------------

const github = createGithubView({
  create: (options) => {
    const view = new WebContentsView({ webPreferences: viewPreferences(options) });
    view.setBackgroundColor(theme.background());
    win.contentView.addChildView(view, win.contentView.children.indexOf(sidebar));
    view.webContents.on('before-input-event', (event, input) => handleHostKeys(event, input, view.webContents));
    return view;
  },
  remove: (view) => {
    if (!win.isDestroyed()) win.contentView.removeChildView(view);
  },
  send: (state) => harnessView.webContents.send('github:state', state),
  openExternal: openLink,
  messageBox,
});

// Team serves local and directly connected WSL sources. Rungraph follows the active worktree.
// The folders the Dashboard places token usage in: the listed repositories, the worktrees read
// for them, and the open tabs.
function knownFolders() {
  const known = [];
  const spelled = new Map((repositories.list || []).map((repo) => [repo.path.toLowerCase(), repo.path]));
  for (const repo of spelled.values()) known.push({ folder: repo, repo });
  for (const [key, items] of repositories.worktrees) {
    const repo = spelled.get(key);
    if (repo) for (const item of items || []) if (item?.path) known.push({ folder: item.path, repo });
  }
  for (const tab of tabs.values()) if (tab.repo) known.push({ folder: tab.folder, repo: tab.repo });
  return known;
}

// The pull requests the side bar's worktree rows read, which the Dashboard's stalled list shows.
const sidebarPulls = createPullMemo();

// The worktrees the side bar lists, for the Dashboard's stalled list.
function listedWorktrees() {
  const spelled = new Map((repositories.list || []).map((repo) => [repo.path.toLowerCase(), repo.path]));
  const list = [];
  for (const [key, items] of repositories.worktrees) {
    const repo = spelled.get(key);
    if (!repo) continue;
    for (const item of items || []) if (item?.path) list.push({ folder: item.path, repo, branch: item.branch || null, main: Boolean(item.main) });
  }
  return list;
}

const stalled = createStalledFeed({
  days: () => config.stalledDays,
  worktrees: listedWorktrees,
  conversations: (active) => sessionOverview(active, lifecycle.order.map((id) => tabs.get(id)), (id) => sessions.displayRows(id))
    .map((entry) => ({ ...entry, folder: tabs.get(entry.tabId).folder, repo: tabs.get(entry.tabId).repo || null })),
  readFacts: (folder) => readWorktreeFacts(folder, { git: (at, args) => runGit(at, args, 15000), stat: (file) => fileStat(file) }),
  // Only where reading starts nothing: here, or a WSL distribution whose agent already runs.
  canRead: (folder) => {
    const wsl = parseWslPath(folder);
    return !wsl || Boolean(wslDistro(wsl.distro).agent);
  },
  pull: sidebarPulls.pull,
  openTab: (folder) => openTab(folder),
  confirmRemoveWorktree,
  archiveSession,
  openPull: (repo, number) => openNumbered(repo, 'pull', number),
  openSettings: () => openSettingsDialog('general', 'stalledDays'),
});

const visualizer = createVisualizer({
  tabs: () => lifecycle.order.map((id) => tabs.get(id)),
  dismissSubagent,
  revealSession,
  stalled,
  usage: dashboardUsage,
  teamSources: () => teamSources(codeServers),
  prepareWeb: (tab, tool, ask) => prepareWeb(dataDir, tool === 'office' ? codeServers.local() : codeServers.forFolder(tab.folder),
    tool, ask, require('./self-update/net')),
  startWeb: (tab, options, ready, exit, report) => options.tool === 'office'
    ? startTeam(codeServers, options, ready, exit, report)
    : startWeb(codeServers.forFolder(tab.folder), tab.folder, options, ready, exit),
  send: (type, data) => {
    const page = harnessView?.webContents;
    if (page && !page.isDestroyed()) page.send('visualizer:event', type, data);
  },
});
// A repository's harness as designed (its files) over what its sessions used (harness-record.js),
// opened from Home in the title bar (src/harness-view/).
const harness = createHarnessView({
  github, remote: (repo) => repositories.remoteForTab(repo),
  layout, showTabs, pair: tabPair, callHelper, visualizer, canChat: (tab) => immersiveChat.canEnter(tab), view: tabStore.view, unreviewed: reviewCount.unreviewed,
  security: true, securityPending: () => outboundPrompts.list().length,
  // Match the sidebar's tie order for undated conversations after tabs move.
  overview: (active) => sessionOverview(active, lifecycle.order.map((id) => tabs.get(id)),
    (id) => sessions.displayRows(id, { timeline: true })),
  fallbackRepo: () => repositories.list?.[0]?.path || [...tabs.values()].find((tab) => tab.repo)?.repo || null,
  views: () => ({ win, sidebar, harnessView }), activeTab: () => tabs.get(lifecycle.activeId),
  load: async (repo, folder) => {
    const record = harnessRecord.recordOf(repo);
    const [data, recorded] = await Promise.all([
      harnessViewData({ repo, folder, record, home: os.homedir(), runGit }),
      recordedRepos(dataDir),
    ]);
    const folders = [...(repositories.list || []).map((item) => item.path), ...[...tabs.values()].map((tab) => tab.repo)];
    return { ...data, repos: harnessRepos(recorded, folders) };
  },
  theme: () => theme.current(),
  changed: () => {
    seenConversations.refresh();
    pushState();
  },
});

// The Security view's Live tab (src/harness-view/security.js): what it shows is sent only while it
// is open; it reads a snapshot each time it opens.
securityFeed = createSecurityFeed({
  activity: outboundActivity, connections: outboundConnections, history: outboundHistory,
  recording: () => ({ state: coreService.status().state }),
  prompts: outboundPrompts, newHosts: outboundHosts, status: outboundStatus,
  send: (type, data) => {
    const page = harnessView?.webContents;
    if (page && !page.isDestroyed() && harness.header().mode === 'security') page.send('security:event', type, data);
  },
});


// ---- Development control port --------------------------------------------------------------

function controlHandlers() {
  return createControlHandlers({
    tabs,
    views: () => ({ sidebar: sidebar.webContents, dialog: appDialogs.view()?.webContents, harness: harnessView.webContents }),
    focusedContents: () => webContents.getFocusedWebContents(),
    viewState, sessionsSnapshot: () => sessions.snapshot(), sessions, language,
    openTab, activateTab, closeTab,
    closeTabsTogether: (ids, repo) => closeTabsTogether(ids, groupName(repo)),
    suspendTab, stopRisks, checkForUpdates, revealSession, archiveSession,
    windowState: () => ({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }),
    setWindowBounds: (bounds) => win.setBounds(bounds),
    layout: () => ({
      window: win.getContentBounds(),
      sidebar: sidebar.getBounds(),
      empty: windowLayout.contentBounds(),
      harness: harnessView.getBounds(),
      tabs: Object.fromEntries([...tabs.values()].map((tab) => [tab.id, tab.view.getBounds()])),
      ...windowLayout.snapshot(),
    }),
    addWorktreeTab, addWorktreeDialog, checkedTask,
    uncloned: () => ({ groups: unclonedView(), places: clonePlaces(), ghqDistros: [...repositories.ghqDistros.values()] }),
    ownedRepo, openCloneDialog, openUrlDialog, startClone, startFirstConversation, firstPrompt, describeTask,
    suggestBranch: suggestProjectBranch,
    removalCheck, removeWorktreeNow, messageBox, callHelper,
    quit: () => {
      setTimeout(() => app.quit(), 100);
    },
    closeWindow: () => win.close(),
    screenshotDir: () => path.join(dataDir, 'logs'),
    writeFile: (file, data) => fs.writeFileSync(file, data),
    webviewFrame: WEBVIEW_FRAME,
    openHarness: (repo) => harness.open(repo), closeHarness: () => harness.close(),
    showView,
  });
}

// ---- App -----------------------------------------------------------------------------------

registerIpc(ipcMain, appIpcRoutes({
  hostedRequest: hosted.request,
  uiLanguage: () => ({ language: language(), messages: messages() }),
  respondToReveal: conversationOpening.respond,
  chooseFolder, newChat: conversationOpening.newChat,
  reviewMessage: (tabId, sessionId) => hooks.delivery?.review(tabId, sessionId),
  viewState, activateTab, closeTab, openTab, groupName, closeTabsTogether, revealNext, revealSession, archiveSession,
  dismissQuietChildren, showAddMenu, showTabMenu, showRepoMenu, showWorktreeMenu, showCloneMenu, showUnclonedMenu, showOwnerMenu,
  showPullsMenu, openConversationPull,
  settingsUpdates: stateView.updates,
  canCheckApp: () => selfTarget.checkable,
  openConfigFile, openSettingsDialog, openCurrentHarness: () => harness.openCurrent(),
  openHarness: (repo) => harness.open(repo), closeHarness: () => harness.close(), harnessData: () => harness.get(),
  showView,
  openHarnessFile: (sender, revision, file) => sender === harnessView?.webContents && harness.openFile(revision, file),
  canOpenToolLink: (sender) => sender === harnessView?.webContents
    ? harness.header().mode === 'viewer'
    : appDialogs.fromSettingsDialog(sender),
  graphCommand: (sender, message) => sender === harnessView?.webContents && harness.graphCommand(message),
  githubCommand: (sender, action) => sender === harnessView?.webContents && harness.githubCommand(action),
  isSecurityPage: (sender) => sender === harnessView?.webContents, openSecurity: () => harness.openSecurity(),
  securitySnapshot: () => securityFeed.snapshot(),
  securityHistory: (range) => outboundHistory.read(range),
  securityAnswer: (id, answer) => securityActions.answer(id, answer),
  securityRulePreview: (ref, choice) => securityActions.preview(ref, choice),
  securityRuleSave: (ref, choice, shown) => securityActions.save(ref, choice, shown),
  checkSecurityHosts: (choice) => outboundHosts.check(choice),
  clearSecurityHistory: async () => {
    const { response } = await messageBox({
      type: 'warning', message: t('Clear the outbound history?'),
      detail: t('This removes every recorded connection from this machine, and every destination counts as new again. The Live tab and the rules stay as they are.'),
      buttons: [t('Clear history'), t('Cancel')], defaultId: 1, cancelId: 1,
    });
    if (response !== 0) return false;
    outboundHistory.clear();
    outboundHosts.clear();
    return true;
  },
  resizeSidebar: (width) => windowLayout.resize(width),
  startSidebarResize: () => windowLayout.startResize(),
  endSidebarResize: (width) => windowLayout.endResize(width),
  resetSidebarWidth: () => windowLayout.resetWidth(),
  startSplit: windowLayout.startSplit, resizeSplit: windowLayout.resizeSplit, endSplit: windowLayout.endSplit,
  reposWithWorktrees: () => {
    // Do not block the side bar's startup on ghq or WSL. It needs this reply before it wires up
    // its refresh button; the live list arrives through repos:update when the read finishes.
    if (!repositories.list && !repositories.catalogRead) refreshRepos();
    return { ...repoMessage(), worktrees: Object.fromEntries(repositories.worktrees) };
  },
  // The card that asks about a WSL distribution found installed: only one it asks about can be
  // answered, so that a page cannot add any source.
  answerDistro: (name, scan) => {
    const distro = repositories.newDistros().find((found) => found.toLowerCase() === name.toLowerCase());
    if (!distro) return;
    try {
      saveSourceChoice({ config, saveConfig }, `wsl:${distro}`, scan);
    } catch (error) {
      logRepos(`repoSources: ${error.message}`);
      messageBox({ type: 'error', message: t('Could not save the choice for WSL {distro}.', { distro }), detail: error.message });
      return;
    }
    if (scan) refreshRepos({ again: true });
    else sendRepos();
  },
  putOffDistros: () => repositories.putOffDistros(),
  dismissFailedInstalls,
  refreshReposAgain: async () => {
    repositories.invalidateRemotes();
    // ~/.ssh/config may have changed, or gh signed in to a host.
    forgetHostLookups();
    conversationPulls.refresh('now');
    await Promise.all([refreshRepos({ again: true }), lifecycle.refreshWslRepos()]);
    return repoMessage();
  },
  worktreeCounts: (folder) => readWorktreeCounts(folder, runGit),
  listWorktrees, rememberWorktrees, gitMessage, confirmRemoveWorktree, addWorktreeDialog,
  addingTo, describeTask, planWorktree, addWorktreeTab,
  suggestBranch: suggestWorktreeBranch,
  cloneRequests,
  fromSettingsDialog: appDialogs.fromSettingsDialog,
  setMultipleAccounts,
  editAccountProfile: change => accounts?.edit(change) ?? { error: t('Project accounts are unavailable.') },
  saveSettings, extensionState, browseExtensionSource,
  sources: sourcesPane,
  addRepositoryFromSettings, setUpdateCheck, addExtension, removeExtension,
  localMcp: {
    state: () => localMcpState(),
    enable: localMcpAction((on) => localMcp.setEnabled(on)),
    agent: localMcpAction((agent, changes) => localMcp.setAgent(agent, changes)),
    port: localMcpAction((port) => localMcp.setPort(port)),
    add: localMcpAction((name, preset, read) => localMcp.addClient(name, preset, read)),
    update: localMcpAction((id, changes) => localMcp.updateClient(id, changes)),
    rotate: localMcpAction((id) => localMcp.rotate(id)),
    remove: localMcpAction((id) => localMcp.removeClient(id)),
    test: (id, token) => localMcp.test(id, token),
    openFile: async () => {
      const error = await shell.openPath(localMcp.ensureFile());
      if (error) throw new Error(error);
    },
    copy: (text) => clipboard.writeText(text),
    restart: () => { setTimeout(restartApp, 0); },
  }, queueExtensionImports, useOpenVsx, installHeldExtension, installEarly, retryExtension,
  // Settings changes one entry of minimumReleaseAge (#414). The next check and install use it;
  // offers made with the days before go.
  setReleaseAge: (key, days) => {
    saveReleaseAge(config, key, days);
    releaseAgesChanged();
    return { ok: true };
  }, repairExtension, rollbackExtension, openDesktopCode,
  openExternal: openLink, checkForUpdates,
  updateAvailable: () => updateCoordinator.state.status === 'available',
  queueUpdate: () => setTimeout(applyOfferedUpdate, 0), retryUpdate,
  repoInfo, openGithub, openNumbered, openChecks,
  pullRequests: async (folder, branches, numbers, heads) => {
    const found = await pullRequests(folder, branches, numbers, heads);
    sidebarPulls.remember(folder, branches, found);
    return found;
  },
  startUpdate: applyOfferedUpdate, cancelUpdate, dismissUpdate, selfUpdate,
  fromDialog: appDialogs.fromDialog,
  dialogReady: appDialogs.ready,
  answerDialog: (id, response, checkboxChecked) => dialogs.answer(id, response, checkboxChecked),
  copyDialog: () => {
    const text = appDialogs.currentText();
    if (text !== null) clipboard.writeText(text);
  },
}));

app.on('second-instance', () => {
  if (win) bringWindowToFront();
});

// After the window is gone, stop local editors and detach persistent SSH sessions.
let savingSession = false;
function finishQuit(event) {
  // A second quit request must not cut the final write short.
  event.preventDefault();
  if (savingSession) return;
  savingSession = true;
  claudeObserver.stop();
  harnessRecord.flush();
  activityLog.stop();
  clearInterval(tokenUsageTimer);
  dashboardUsage.setEnabled(false);
  clearTimeout(tabSaveTimer);
  const saved = tabsRestored ? saveTabs() : null;
  clearInterval(usageRefreshTimer);
  usagePolling.stop();
  lifecycle.shutdown();
  for (const manager of codeServers.all()) manager.shutdown();
  analysis.stop();
  coreService.stop();
  outboundHistory.close();
  outboundHosts.close();
  Promise.all([saved, userSettings.settled()]).catch(console.error).finally(() => {
    // Include worktree reads that finished while the session was being written.
    repositories.flush();
    app.removeListener('will-quit', finishQuit);
    try { selfUpdate.onQuit(); } finally {
      if (relaunchRequested) app.relaunch();
      app.quit();
    }
  });
}
app.on('will-quit', finishQuit);

app.whenReady().then(async () => {
  // The system's languages can be asked for only now, and every menu, dialog and page after this
  // is in the language picked here.
  setLanguage(resolveLanguage(config.locale, app.getPreferredSystemLanguages()));
  // VS Code's display language, and the extensions with the language pack it needs.
  config.resolvedLocale = displayLocale(config.locale, language());
  // Showing the first dialog already publishes a view state with extension status.
  refreshResolvedExtensions();
  // Named before any page loads (session-created already gave them the rules).
  protectSession(session.defaultSession, 'app');
  protectSession(session.fromPartition(PARTITION), 'tabs');
  protectSession(session.fromPartition('worktabs-header'), 'header');
  protectSession(session.fromPartition('persist:worktabs-github'), 'github');
  session.fromPartition(PARTITION).registerPreloadScript({ type: 'frame', id: 'worktabs-codex-frame', filePath: CODEX_FRAME_PRELOAD });
  webviewSites.attach(session.fromPartition(PARTITION), panelServer);
  if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate(macMenuTemplate()));
  // Electron starts taking clicks on notifications from Windows (as a COM server) with its first
  // notification. A click on one left from before the app started starts the app, and reaches
  // it only once it takes them (see handleActivation below).
  Notification.isSupported();
  // Restore the first-connection index before any workbench can start making requests.
  await hostsReady;
  await tabStore.readSession();
  if (savingSession) return;
  ({ win, sidebar, harnessView } = createWindow({ BaseWindow, WebContentsView, app, nativeTheme, theme, windowLayout, visualizer }));
  // Closing the window stops every code-server, so check all tabs first.
  const closeGuard = createCloseGuard({
    cancelDialogs: () => dialogs.cancelAll(), risks: () => riskLines(lifecycle.order), messageBox,
    installing: () => codeServers.all().some((manager) => manager.extensionInstalls > 0),
    // The last transcript lines for the harness record, which will-quit writes.
    beforeClose: () => Promise.all([
      claudeObserver.drain(),
      harnessRecord.settle(),
    ]),
    close: () => win.close(),
    canceled: () => {
      relaunchRequested = false;
      selfUpdate.quitCanceled();
    },
  });
  followWindow(win, windowLayout, closeGuard);
  win.on('closed', () => {
    github.close();
    visualizer.stop();
    for (const tab of tabs.values()) tab.view.webContents.close();
    sidebar.webContents.close();
    dialogs.cancelAll();
    harnessView.webContents.close();
    win = null;
    app.quit();
  });

  // Ask before loading the sidebar or restoring tabs so neither can save or
  // start a tab with the compatibility default while the user is deciding.
  if (primaryInstance && config.needsAgentChoice) {
    const permissions = await antigravityPermissions;
    if (!win) return;
    const chosen = await chooseFirstAgent(config, messageBox, saveConfig, permissions);
    if (!win) return;
    if (!chosen) return win.close();
    refreshResolvedExtensions();
  }
  loadPages({ win, sidebar, harnessView, windowLayout, visualizer, handleHostKeys, harness, viewState, tabStore });
  // A rules file changed outside Worktabs applies only once the user confirms it here.
  void outboundRules.review();
  outboundRules.watch();
  tabsRestored = true;
  if (tabStore.unreadable()) void tellTabsUnread();
  // Waits up to 90 seconds for a tab's helper extension, while the tab keeps the same server run
  // and `current` holds. Resolves the check to repeat later, or null.
  const helperReady = async (tab, current) => {
    const sameRun = lifecycle.runCheck(tab);
    const ready = () => current() && sameRun();
    for (const end = Date.now() + 90000; ready() && Date.now() < end;) {
      if (tab.server === 'running' && helpers.has(tab.id)) return ready;
      if (!['starting', 'running'].includes(tab.server)) break;
      await sleep(250);
    }
    return null;
  };
  if (primaryInstance) {
    const mcp = startLocalMcp(LOCAL_MCP_FILE, config.controlPort, tabs, sessions, {
      hooks, changed: pushState, ask: messageBox, providers: () => config.agents, tabId: tabIdFor,
      destinations: { hosts: outboundHosts, recording: () => config.outboundRecording },
      policy: async (tab, agent) => {
        // A new tab may still be applying the launch profile or starting the WSL agent
        // that locates Claude's settings in the distribution.
        if (accounts || parseWslPath(tab.folder)) {
          await lifecycle.starts.get(tab.id);
          if (tab.server !== 'running') return 'unknown';
        }
        return mcpOf(agent).delivery.policy(tab, { server: () => codeServers.forFolder(tab.folder) });
      },
      open: (folder, provider) => tabs.get(openTab(folder, { provider })),
      // A worktree an agent created, in a tab of its own so that it can start a conversation
      // there. The tab the user is in stays in front.
      add: async folder => { await tabs.get(openTab(folder, { activate: false }))?.repoLookup; },
      refresh: repo => {
        sidebar.webContents.send('worktrees:added', repo);
        refreshGit([], [repo]);
      },
      first: async (tab, prompt, provider, current) => {
        const ready = await helperReady(tab, current);
        return ready ? startFirstConversation(tab, prompt, { provider, current: ready }) : false;
      },
      // An empty conversation of an agent in the tab's side bar, whose first message the agent's
      // module sends. Null when the tab's VS Code never got ready, which a draft would wait for in
      // vain.
      fresh: async (tab, current, agent) => {
        const ready = await helperReady(tab, current);
        if (!ready) return null;
        return await callHelper(tab.id, '/new-conversation', { agent, fresh: true }) && ready();
      },
      // An agent's chat in the tab, shown so that its process starts and connects to Worktabs.
      // Null when the tab's VS Code never got ready.
      show: async (tab, current, agent) => {
        const ready = await helperReady(tab, current);
        if (!ready) return null;
        return await callHelper(tab.id, '/show-chat', { agent }) && ready();
      },
      reveal: (tab, threadId, agent) => callHelper(tab.id, '/reveal', { agent, sessionId: threadId }),
    }, agentTokens);
    localMcpServer = mcp;
    if (mcp) app.once('will-quit', () => { mcp.close(); mcp.closeAllConnections(); });
  }
  // Behind the last run's list, which the side bar shows meanwhile (see repos:get).
  shellEnvReady.then(() => refreshRepos());
  // The WSL distributions to offer as places to clone (none outside Windows).
  refreshDistros();
  win.on('focus', () => {
    win.flashFrame(false);
    hooks.assignments?.replies.schedule();
    seenConversations.refresh();
    refreshGit();
    if (Date.now() - repositories.approvedAt >= APPROVED_AGAIN) refreshApproved();
  });
  win.on('blur', () => seenConversations.refresh());

  await shellEnvReady;
  await hooks.listen();
  const hookSettings = path.join(dataDir, 'hook-settings.json');
  let wrapperError = null;
  if (config.agents.includes('claude') && process.platform !== 'win32') {
    try {
      installWrapper({ dir: path.dirname(WRAP_EXE), exe: process.execPath });
    } catch (error) {
      wrapperError = error;
    }
  }
  hooks.writeSettings(hookSettings, WRAP_EXE);
  wireHooks({
    hooks, tabs, sessions, accountUsage, usagePolling, pushState, onToolUsed,
    conversationStarted: (tab) => seenConversations.soon(tab), helperRegistered: conversationOpening.helperRegistered, readTheme,
    reveal: (target) => openInExplorer(target, { select: true }), exists: fs.existsSync, harness: harnessRecord,
    // The side bar reads the worktrees again, as the agent may have just made the one it works in.
    workPlaces: createWorkPlaces({ repoRoot, store: sessions, added: (tab) => { if (tab.repo) refreshGit([], [tab.repo]); } }),
  });
  // Chat in the header waits for the helper extension.
  hooks.on('helper', () => harness.sync());
  // Time labels, reset expiry and stale Codex snapshots must update even without a response.
  setInterval(() => {
    const expired = Object.values(usageLimits).map((tracker) => tracker.expire?.()).some(Boolean);
    if (expired || config.agents.length) pushState();
  }, 60 * 1000);
  sessions.on('state', onSessionState);
  sessions.on('change', onSessionsChange);
  sessions.on('state', syncActivity);
  sessions.on('change', syncActivity);
  sessions.on('restore-failed', conversationOpening.restoreFailed);

  const servers = await prepareCodeServer({
    config, show: harness.showEmpty, startup,
    ensureCodeServer: (options) => ensureCodeServer({ dataDir, lookupSha256: lookupCodeServerSha256, ...options }),
    createServers: (codeServerDir) => {
      const manager = new CodeServerManager({
        codeServerDir,
        extensionsDir: config.resolvedExtensionsDir,
        dataDir,
        deliveryKey: id => tabs.has(id) ? hooks.delivery?.prepare(tabs.get(id)) : undefined,
        codexLauncher: path.join(NATIVE_DIR, 'codex-wrap.exe'),
        // Each agent's wrapper proves which agent asks for a local MCP token with its key, and
        // removes both from its agent's environment (agent-tokens.js).
        env: { WORKTABS_HOOK_URL: hooks.url, WORKTABS_HOOK_TOKEN: hooks.token, WORKTABS_CLAUDE_SETTINGS: hookSettings, EXTENSIONS_GALLERY: undefined,
          ...agentTokens.env() },
        locale: config.resolvedLocale,
        managedSettings: managedSettings(),
        gallerySpecs: () => extensionSpecs(localTarget()),
        galleryInstallSpec: (id) => galleryInstallSpec(id),
        galleryInstalled: (id) => galleryInstalled(id, localTarget()),
        galleryFailed: (id, version, error) => galleryFailed(id, localTarget(), version, error),
        // Recording, when the user turned it on: each launch gets a scope of the core.
        outbound: (tabId, base) => coreService.open({ id: tabId, source: tabs.has(tabId) ? tabSource(tabs.get(tabId)) : { kind: 'unknown' } },
          base, { nodeEnvProxy: supportsEnvProxy(codeServerDir) }),
      });
      manager.on('exit', onServerExit);
      codeServers.setLocal(manager);
      return manager;
    },
    made: () => {
      if (!config.controlPort) return;
      const token = controlToken();
      writeControlToken(dataDir, token);
      startControlServer(config.controlPort, controlHandlers(), token);
    },
    wrapper: () => wrapperProblem({
      agents: config.agents, platform: process.platform, wrapExe: WRAP_EXE, exists: fs.existsSync(WRAP_EXE), error: wrapperError,
    }),
    specs: () => extensionSpecs(), changed: pushState,
  });
  // Even when code-server could not start: a new version may be what fixes that.
  startSelfUpdates();
  if (servers) startBackgroundServices();
});

function startBackgroundServices() {
  usagePolling.refreshAll();
  usageRefreshTimer = setInterval(() => usagePolling.refreshAll(), REFRESH_EVERY);
  // Read the agents' logs now and then while the Dashboard is closed too: Claude Code deletes
  // transcripts after 30 days by default. The first read waits until the tabs have started.
  tokenUsageTimer = setTimeout(() => {
    void dashboardUsage.scan();
    tokenUsageTimer = setInterval(() => void dashboardUsage.scan(), 30 * 60 * 1000);
  }, 60 * 1000);
  // Clicks on notifications from before the app (re)started, once their tabs are back; one that
  // started the app comes now. A toast without a tab is one from an older version. Windows
  // alone keeps them: elsewhere a click reaches the app that showed it, or nobody.
  if (process.platform === 'win32') {
    Notification.handleActivation(({ arguments: args }) => {
      const target = parseLaunchArgs(args);
      if (target && 'view' in target) {
        if (!win) return;
        bringWindowToFront();
        harness.openSecurity();
      } else if (target) openFromNotification(target.tabId, target.sessionId);
      else if (win) bringWindowToFront();
    });
  }
  prepareWsl();
  pushState();
  // Every minute even while idleSuspendMinutes is 0, which suspends nothing, so that a change in
  // Settings applies without a restart.
  setInterval(suspendIdleTabs, 60 * 1000);
  // While the window stays in front, as it does all day for work in its tabs (see readApproved).
  setInterval(() => refreshApproved(), APPROVED_EVERY);
  // An install owns the update card. Check for other updates after it releases the card.
  setupAgents(config).then(() => {
    if (config.updateCheck) return checkForUpdates();
  }).catch((error) => logUpdate(`check failed: ${error.message}`));
  // As for the app's own checks, the switch is read each time (Settings can change it).
  setInterval(() => {
    if (config.updateCheck) checkLocalExtensionUpdates();
  }, 60000);
}
