// What the Settings dialog and the side bar's "+" change: the agents and their settings,
// the repositories added by hand, the settings file, and the extensions picked from a VSIX, a
// folder, or VS Code on the desktop. The native pickers, the running servers and the tabs' pages
// are injected.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { t } = require('../i18n');
const { codexSetupWarnings, extensionListForAgents, normalizeAgent, normalizeAgents } = require('../agents/agents');
const { normalizeCodexApproval } = require('../codex/codex-approval');
const { LOCATION, effectiveEditorSettings, editorOverrides } = require('../code-server/editor-defaults');
const { changedSettings } = require('../code-server/settings-sync');
const { agentChatFrames } = require('../conversations/chat-frames');
const { saveRepository } = require('../repos/save-repository');
const { normalizeFolder } = require('../wsl/wsl');
const { checkedLocationChanges, checkedSourceChoices } = require('../repos/repo-sources');
const { stalledDays } = require('../repos/stalled');
const { addedExtension, checkedIdleMinutes, checkedLocale, checkedPermissionMode, extraExtensions } = require('./general-settings');

function createSettingsActions({ config, antigravityPermissions, saveConfig, applySettings, tabs, servers, wslServers, managedSettings,
  applyButtons = (_tab, _settings) => {}, extensionSpecs, refreshResolvedExtensions, usagePolling,
  pushState, messageBox, showOpenDialog, openPath, repositories, refreshRepos, repoRoot,
  rememberCandidate, readVsix, localExtensions, saveSources = (_choices, _lists) => {}, dashboardChanged = () => {}, usageChanged = () => {}, outboundChanged = () => {}, ensureAgent = async (_agent) => {}, log = (_message) => {}, platform = process.platform, env = process.env,
  exists = fs.existsSync, run = execFile, schedule = (fn) => setTimeout(fn, 0) }) {
  // Settings that need Codex's own setup (its CLI, signing in) warn after they are taken, and
  // after Codex has come from Open VSX (or failed to), so that a download is not told as missing.
  async function setupAgents(settings) {
    await Promise.all(settings.agents.map(async (agent) => {
      try { await ensureAgent(agent); }
      catch (error) { log(`${agent} not installed: ${error.message}`); }
    }));
    schedule(async () => {
      const warnings = await codexSetupWarnings({ ...settings, extensionsDir: config.resolvedExtensionsDir }).catch(() => []);
      if (!warnings.length) return;
      messageBox({
        type: 'warning',
        message: t('Codex setup needs attention'),
        detail: warnings.join('\n'),
      });
    });
  }

  // The choices are saved before the download. After a failed install, Save must
  // finish setup even when the user leaves every choice as it is.
  let agentSetupPending = false;

  async function saveSettings(input) {
    const agents = normalizeAgents(input?.agents);
    const firstCodex = agents.includes('codex') && !config.agents.includes('codex') && config.unsetApprovals?.includes('codexApprovalMode');
    const firstClaude = agents.includes('claude') && !config.agents.includes('claude') && config.unsetApprovals?.includes('permissionMode');
    const permissionMode = checkedPermissionMode(input?.permissionMode);
    if ((firstCodex && !['manual', 'auto-review'].includes(input?.codexApprovalMode)) || (firstClaude && !permissionMode)) {
      return { error: t('Choose how to handle approvals for each new agent.') };
    }
    const preset = input?.antigravityPermissionPreset;
    const previousPreset = input?.previousAntigravityPermissionPreset;
    const presetError = () => ({ error: t('Could not save the Antigravity permission preset. Reopen Settings and check the current preset.') });
    if (preset !== undefined && (!agents.includes('antigravity') || !antigravityPermissions.canSave(preset, previousPreset))) {
      return presetError();
    }
    // The Locations pane's rows and lists, first: a settings file that cannot be written (or a
    // host that is not a host name) stops the whole Save, and the dialog shows why.
    const sources = checkedSourceChoices(input?.sources);
    const lists = checkedLocationChanges(input?.locations);
    if (sources || lists) saveSources(sources, lists);
    const defaultAgent = normalizeAgent(input?.defaultAgent, agents);
    const codexApprovalMode = normalizeCodexApproval(input?.codexApprovalMode ?? config.codexApprovalMode);
    const agentSettings = { agents, defaultAgent };
    if (firstCodex || codexApprovalMode !== config.codexApprovalMode) agentSettings.codexApprovalMode = codexApprovalMode;
    const agentsChanged = Object.entries(agentSettings).some(([key, value]) => !isDeepStrictEqual(config[key], value));
    const changes = agentsChanged ? { ...agentSettings } : {};
    const previous = effectiveEditorSettings(config.editorSettings);
    const previousButtons = config.editorSettings?.agentLaunchButtons;
    // The Dashboard's stalled period (Agents page), a whole number of days.
    const stalled = input?.stalledDays === undefined ? config.stalledDays : stalledDays(input.stalledDays);
    if (stalled !== config.stalledDays) changes.stalledDays = stalled;
    if (typeof input?.usageFromLogs === 'boolean' && input.usageFromLogs !== config.usageFromLogs) {
      changes.usageFromLogs = input.usageFromLogs;
    }
    // Outbound recording (Network page): taken by the tabs started from now on (core-service.js).
    if (typeof input?.outboundRecording === 'boolean' && input.outboundRecording !== config.outboundRecording) {
      changes.outboundRecording = input.outboundRecording;
    }
    // Claude Code's initial permission mode and idle suspension (Agents page), and the display
    // language (Appearance page). The page sends the first and the last only when they were
    // changed, so that a value written by hand that it does not offer stays; one it does not
    // offer is not taken.
    if (permissionMode !== null && (firstClaude || permissionMode !== config.permissionMode)) changes.permissionMode = permissionMode;
    const idleMinutes = checkedIdleMinutes(input?.idleSuspendMinutes);
    if (idleMinutes !== null && idleMinutes !== config.idleSuspendMinutes) changes.idleSuspendMinutes = idleMinutes;
    const locale = checkedLocale(input?.locale);
    if (locale !== null && locale !== config.locale) changes.locale = locale;
    if (input?.editorSettings !== undefined) {
      // The narrower dialog no longer edits an existing title bar preference. Goes with LOCATION in
      // editor-defaults.js, once Title bar is decided. See #485.
      changes.editorSettings = editorOverrides({ [LOCATION]: previous[LOCATION], ...input.editorSettings });
    }
    saveConfig({ ...config, ...changes }, Object.keys(changes));
    // Never grant permissions globally if the Worktabs save failed. If Google changed its
    // file in the meantime, still apply the local changes we just saved.
    const presetSaved = preset === undefined || antigravityPermissions.save(preset, previousPreset);
    Object.assign(config, changes);
    if (config.unsetApprovals) config.unsetApprovals = config.unsetApprovals.filter(key => !Object.hasOwn(changes, key));
    if ('stalledDays' in changes) dashboardChanged();
    if ('usageFromLogs' in changes) usageChanged();
    // The Security view says whether tabs are recorded.
    if ('outboundRecording' in changes) outboundChanged();
    if (agentsChanged) agentSetupPending = true;
    const local = servers();
    if (local) local.managedSettings = managedSettings();
    for (const manager of wslServers.values()) manager.managedSettings = managedSettings();
    // The helper writes through VS Code so open tabs see the change too. Tabs
    // without a ready helper get the same values at their next start.
    const next = effectiveEditorSettings(config.editorSettings);
    const editorChanges = changedSettings(previous, next);
    // A helper can miss a previous save. Any change to the theme choice
    // sends the whole choice, so the helper can select the right theme.
    const themeKeys = ['worktabs.colorTheme', 'worktabs.colorScheme', 'worktabs.darkTheme', 'worktabs.lightTheme'];
    if (themeKeys.some(key => key in editorChanges)) {
      for (const key of ['worktabs.colorTheme', 'worktabs.colorScheme', 'worktabs.darkTheme', 'worktabs.lightTheme', 'window.autoDetectColorScheme']) {
        editorChanges[key] = next[key];
      }
    }
    // A new initial permission mode reaches the open tabs' Claude Code through their helpers, so
    // that their next new conversation starts in it; tabs without a ready helper get it from
    // managedSettings at their next start. undefined removes it, as managedAgentSettings does.
    if ('permissionMode' in changes && config.agents.includes('claude')) {
      editorChanges['claudeCode.initialPermissionMode'] = config.permissionMode || undefined;
    }
    if (Object.keys(editorChanges).length) {
      await Promise.all([...tabs.keys()].map((id) => applySettings(id, editorChanges)));
    }
    if (previousButtons !== config.editorSettings?.agentLaunchButtons) {
      for (const tab of tabs.values()) applyButtons(tab, config.editorSettings);
    }
    // Changing the editor alone should not download extensions or check agent setup.
    if (!agentSetupPending) return presetSaved ? { ok: true } : presetError();
    config.extensions = extensionListForAgents(config.agents, config.extensions);
    refreshResolvedExtensions();
    // Updating the preference affects the next empty composer, not an explicit choice in one
    // already open. New webview frames get the current value at load.
    for (const tab of tabs.values()) {
      for (const frame of agentChatFrames(tab.view.webContents, 'codex')) {
        frame.executeJavaScript(`window.worktabsCodexApproval?.setPreference(${JSON.stringify(config.codexApprovalMode)})`).catch(() => {});
      }
    }
    if (local) await local.ensureExtensions(extensionSpecs());
    for (const agent of config.agents) usagePolling.refresh(agent);
    pushState();
    setupAgents({ agents, defaultAgent });
    agentSetupPending = false;
    return presetSaved ? { ok: true } : presetError();
  }

  // Adds the git repository containing a chosen folder to config.repos, so it shows up in the
  // side bar even when ghq does not know it.
  async function addRepository() {
    const result = await showOpenDialog({ title: t('Add repository'), properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return;
    const root = await repoRoot(result.filePaths[0]);
    if (!root) {
      messageBox({ type: 'error', message: t('This is not a git repository.'), detail: result.filePaths[0] });
      return;
    }
    if (!await saveRepository(root, { config, saveConfig, messageBox })) return;
    // Shown at once; the other sources are read again behind it.
    repositories.add(root, 'config');
    refreshRepos();
  }

  // "Add…" on the Locations page in Settings: the same as "Add repository…", but the page shows
  // what went wrong (a message box would wait behind Settings). Resolves { root } (`added`: false
  // when it was in the list already), { canceled: true } or { error }; a write that fails throws.
  async function addRepositoryFromSettings() {
    const result = await showOpenDialog({ title: t('Add repository'), properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const root = await repoRoot(result.filePaths[0]);
    if (!root) return { error: t('{path} is not a git repository.', { path: result.filePaths[0] }) };
    const key = normalizeFolder(root).toLowerCase();
    const listed = config.repos.find((repo) => typeof repo === 'string' && normalizeFolder(repo).toLowerCase() === key);
    if (listed) return { root: listed, added: false };
    const repos = [...config.repos, root];
    saveConfig({ ...config, repos }, ['repos']);
    config.repos = repos;
    repositories.add(root, 'config');
    refreshRepos();
    return { root, added: true };
  }

  // "Check for updates at start" on the Extensions and updates page, saved at once. The periodic
  // checks (main.js) read config.updateCheck each time, so a change applies without a restart.
  function setUpdateCheck(on) {
    if (typeof on !== 'boolean') throw new Error(t('Invalid setting.'));
    if (on !== config.updateCheck) {
      saveConfig({ ...config, updateCheck: on }, ['updateCheck']);
      config.updateCheck = on;
    }
    return { updateCheck: config.updateCheck };
  }

  // The extra extensions on the Extensions and updates page, saved at once. The file keeps only
  // them: Worktabs adds the agents' own when it loads the settings (extensionListForAgents).
  function writeExtensions(extras) {
    saveConfig({ ...config, extensions: extras }, ['extensions']);
    config.extensions = extensionListForAgents(config.agents, extras);
    refreshResolvedExtensions();
  }

  // Adds an extension ID and installs it as a start installs a missing extension: from Open VSX,
  // past the minimum release age, into the shared extensions folder. A gallery install that fails
  // or waits is recorded for its row in the table. Resolves { extensions } (the extra ones), with
  // `error` when the install stopped on something else; a bad ID or a write that fails throws.
  async function addExtension(text) {
    const extras = addedExtension(extraExtensions(config.extensions), text, {
      invalid: () => new Error(t('Enter an extension ID such as publisher.name.')),
      duplicate: (id) => new Error(t('{id} is already in the list.', { id })),
      managed: (id) => new Error(t('{name} is managed by Worktabs.', { name: id })),
    });
    writeExtensions(extras);
    const local = servers();
    if (local) {
      try { await local.ensureExtensions(extensionSpecs()); }
      catch (error) {
        log(`extensions: ${error.message}`);
        return { extensions: extras, error: error.message };
      }
      finally { pushState(); }
    }
    return { extensions: extras };
  }

  // Takes an entry out of the list. The extension stays installed: other settings files or tabs
  // may use the shared folder, and nothing else removes extensions by hand either.
  function removeExtension(entry) {
    const extras = extraExtensions(config.extensions);
    const next = extras.filter((each) => each !== entry);
    if (next.length === extras.length) return { extensions: extras };
    writeExtensions(next);
    // The side bar's card of failed installs leaves out what is no longer configured.
    pushState();
    return { extensions: next };
  }

  async function openConfigFile() {
    if (!exists(config.file)) saveConfig(config);
    const error = await openPath(config.file);
    if (error) throw new Error(error);
  }

  // The Extensions pane's "Import": VSIX files, or a folder of installed extensions.
  async function browseExtensionSource(kind) {
    const picked = await showOpenDialog(kind === 'vsix'
      ? { title: t('Import VSIX'), properties: ['openFile', 'multiSelections'], filters: [{ name: t('VS Code extensions'), extensions: ['vsix'] }] }
      : { title: t('Select a VS Code extensions folder'), properties: ['openDirectory'] });
    if (picked.canceled) return { candidates: [] };
    const items = [];
    if (kind === 'vsix') {
      // Read large archives one at a time.
      for (const file of picked.filePaths) items.push(await readVsix(file));
    } else {
      const root = picked.filePaths[0];
      for (const item of localExtensions(root)) items.push({ ...item, root });
    }
    return { candidates: items.map(rememberCandidate) };
  }

  // Opens VS Code on the desktop, to install there what the pane cannot import yet.
  async function openDesktopCode() {
    if (platform === 'darwin') return new Promise((resolve, reject) => run('open', ['-a', 'Visual Studio Code'], (error) => error ? reject(error) : resolve({ ok: true })));
    if (platform === 'linux') return new Promise((resolve, reject) => run('code', [], (error) => {
      if (!error) resolve({ ok: true });
      else reject(error.code === 'ENOENT' ? new Error(t('The code command was not found. Open VS Code yourself.')) : error);
    }));
    const candidates = [
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      env.ProgramFiles && path.join(env.ProgramFiles, 'Microsoft VS Code', 'Code.exe'),
    ].filter(Boolean);
    let file = candidates.find((candidate) => exists(candidate));
    if (!file) {
      const picked = await showOpenDialog({ title: t('Select VS Code'), properties: ['openFile'], filters: [{ name: 'VS Code', extensions: ['exe'] }] });
      if (picked.canceled) return { canceled: true };
      file = picked.filePaths[0];
    }
    const error = await openPath(file);
    if (error) throw new Error(error);
    return { ok: true };
  }

  return { saveSettings, setupAgents, addRepository, addRepositoryFromSettings, setUpdateCheck, addExtension, removeExtension, openConfigFile, browseExtensionSource, openDesktopCode };
}

module.exports = { createSettingsActions };
