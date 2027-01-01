// What the tabs' agents and helper extensions tell the app through the hook server (hooks.js),
// handed to the conversation store, the usage trackers, and the app. Paths from a tab in WSL are
// Linux paths: the app names them by their \\wsl.localhost paths, and reads them through the
// distribution's agent while it runs (wsl-files.js).
const path = require('path');
const { parseLinuxPath, windowsPath } = require('../wsl/wsl');
const { providerOf } = require('../agents/providers');
const { RECORD_ONLY_EVENTS } = require('./hooks');
const { AccountUsage } = require('../agents/usage-accounts');

// A Linux path from a tab in WSL as the app reads it; any other path as it is.
function localPath(folder, target) {
  const wsl = parseLinuxPath(folder);
  if (wsl?.distro.startsWith('ssh:') && (typeof target !== 'string' || !target.startsWith('/') || /[\\\x00-\x1f]/.test(target))) return '';
  return wsl && typeof target === 'string' && target.startsWith('/') ? windowsPath(wsl.distro, target) : target;
}

// Whether looking a file up connects to no host but the tab's own: on Windows it is on a drive, or
// on the share the tab's folder is on (a WSL tab's distribution is one). Any other \\host path a
// chat names makes Windows connect to that host, and may send it the user's sign-in.
function withoutNewHost(file, tabFolder) {
  if (process.platform !== 'win32') return true;
  const rootOf = (/** @type {string} */ target) => path.parse(path.normalize(target)).root.toLowerCase();
  const root = rootOf(file);
  return /^[a-z]:\\$/.test(root) || root === rootOf(tabFolder);
}

// The app reads the transcript, and compares the working folder with the tabs' folders, by their
// \\wsl.localhost paths.
function localHookInput(folder, input) {
  if (!parseLinuxPath(folder)) return input;
  const local = { ...input };
  for (const key of ['transcript_path', 'cwd', 'agent_transcript_path']) if (key in local) local[key] = localPath(folder, local[key]);
  return local;
}

const live = (tab) => Boolean(tab) && ['starting', 'running'].includes(tab.server);

// Claude's hooks that come as its chat shows a new, resumed, or sent-to conversation.
const STARTING_HOOKS = new Set(['SessionStart', 'UserPromptSubmit']);
// The running tool calls remembered.
const CALLS_KEPT = 500;

// `conversationStarted(tab)`: a conversation was started, opened, or sent to in the tab, so the
// chat in view may show another one (SeenConversations reads it again). `harness`: the
// HarnessRecord that counts what the sessions use (always kept, #517).
function wireHooks({ hooks, tabs, sessions, accountUsage = new AccountUsage(), usagePolling, pushState, onToolUsed,
  conversationStarted = (_tab) => {}, helperRegistered, readTheme, reveal, exists, harness,
  workPlaces }) {
  // The cwd each running tool call of Claude's began in, by its id.
  const startedIn = new Map();
  const callStart = (input) => {
    const id = input.tool_use_id;
    if (typeof id !== 'string') return undefined;
    if (input.hook_event_name === 'PreToolUse') {
      // A denied call never ends, so the oldest give way.
      if (startedIn.size >= CALLS_KEPT) startedIn.delete(startedIn.keys().next().value);
      startedIn.set(id, input.cwd);
    }
    const start = startedIn.get(id);
    // Other hooks, such as a permission request, come while the call runs.
    if (['PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) startedIn.delete(id);
    return start;
  };
  // `input` as the agent sent it: its paths follow the agent's system, not the app's.
  const worked = (tab, agent, id, input) => {
    const win = process.platform === 'win32' && !parseLinuxPath(tab.folder);
    const folders = providerOf(agent).conversations.workFolders?.(input, { win, startedIn: callStart(input) }) || [];
    // See withoutNewHost.
    const local = folders.map((folder) => localPath(tab.folder, folder)).filter((folder) => folder && withoutNewHost(folder, tab.folder));
    if (local.length) void workPlaces.worked(tab, id, local);
  };
  // The tab of each session the record counts for, kept past the tab's closing: a closing tab
  // leaves the list before its sessions' last transcript lines are read (release-claude).
  const tabOfSession = new WeakMap();
  hooks.on('hook', (tabId, input, procId) => {
    const tab = tabs.get(tabId);
    const local = localHookInput(tab?.folder, input);
    if (RECORD_ONLY_EVENTS.has(input.hook_event_name)) {
      if (tab) harness.takeHook(tab, local);
      return;
    }
    const accepted = sessions.handle(tabId, local, procId);
    onToolUsed(tabId, input);
    if (tab) {
      // The paths the record keeps are compared with the session's own (Linux paths in WSL);
      // only the subagent transcript it reads has to be readable here.
      harness.takeHook(tab, { ...input, agent_transcript_path: local.agent_transcript_path });
      const session = sessions.sessions?.get(input.session_id);
      if (session) tabOfSession.set(session, tab);
      if (accepted) worked(tab, 'claude', input.session_id, input);
    }
    if (tab && STARTING_HOOKS.has(input.hook_event_name)) conversationStarted(tab);
  });
  hooks.on('codex-harness', (tabId, input) => {
    const tab = tabs.get(tabId);
    if (live(tab)) harness.takeCodex(tab, input);
  });
  sessions.on('transcript-attachments', (session, records) => {
    const tab = tabs.get(session.tabId) || tabOfSession.get(session);
    if (tab) harness.takeTranscript(tab, records);
  });
  hooks.on('codex', (tabId, input, procId) => {
    const tab = tabs.get(tabId);
    if (!live(tab)) return;
    const accepted = sessions.handleCodex(tabId, { ...input, cwd: localPath(tab.folder, input.cwd) }, procId);
    if (accepted) worked(tab, 'codex', providerOf('codex').conversations.rowId?.(tabId, input.threadId), input);
    if (input.loaded) conversationStarted(tab);
  });
  hooks.on('agent-start', (tabId, agent, procId) => {
    const tab = tabs.get(tabId);
    if (live(tab)) accountUsage.started(tab, agent, procId);
  });
  hooks.on('usage', (input, tabId, procId) => {
    const tab = tabs.get(tabId);
    if (tabId && !live(tab)) return;
    if (accountUsage.source(tab, 'claude', procId)?.take?.(input)) pushState();
  });
  hooks.on('codex-observer', (tabId) => {
    const tab = tabs.get(tabId);
    if (live(tab)) tab.codexObserved = true;
  });
  hooks.on('codex-usage', (tabId, input, procId) => {
    const tab = tabs.get(tabId);
    if (!live(tab)) return;
    const tracker = accountUsage.source(tab, 'codex', procId);
    if (tracker?.take?.(tabId, procId, input)) pushState();
    // The default sign-in's account changed, so its limits are read again.
    if (tracker && tracker === accountUsage.defaults.codex && input.type === 'codex-account') usagePolling.refresh('codex');
  });
  // Restricted Mode keeps Codex off, and the helper cannot be asked (extension.js). Once the
  // folder is trusted the helper registers, and is asked again.
  hooks.on('codex-off', (tabId) => {
    const tab = tabs.get(tabId);
    if (live(tab)) tab.codexOff = true;
  });
  hooks.on('helper', (tabId, endpoint) => {
    const tab = tabs.get(tabId);
    if (tab) tab.codexOff = false;
    return helperRegistered(tabId, endpoint);
  });
  hooks.on('theme', (tabId) => {
    const tab = tabs.get(tabId);
    if (tab) readTheme(tab);
  });
  // "Reveal in File Explorer" (on macOS "Reveal in Finder") from the helper extension comes
  // here, since a program the extension host starts may not bring Explorer to the front.
  hooks.on('explore', (tabId, target) => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    const local = localPath(tab.folder, target);
    if (path.isAbsolute(local) && withoutNewHost(local, tab.folder) && exists(local)) reveal(local);
  });
}

module.exports = { localHookInput, localPath, wireHooks, withoutNewHost };
