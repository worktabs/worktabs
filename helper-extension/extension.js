// Commands that desktop VS Code has and VS Code Web lacks, and the app's way into this VS Code.
// code-server runs on this machine (on Windows, or in WSL for a folder there), so its extension
// host can start Windows programs for the person at the screen.
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const vscode = require('vscode');
const { installSshTerminals } = require('./ssh-terminals');
const { setChatLayout } = require('./chat-layout');
const { setSideChat } = require('./side-chat');
const { createLinkedFile } = require('./linked-file');
const { allDiffsInView, setReviewLayout } = require('./review-layout');
const { applySettings } = require('./settings');
const { themeSettings } = require('./theme-settings');
const { openHarnessFile } = require('./harness-file');
const { defaultAppHost, openWithDefaultApp } = require('./default-app');
const { openClaudeConversation, newClaudeConversation, showClaudeChat } = require('./claude');
const { showAntigravityChat, startAntigravityChat, revealAntigravityChat } = require('./antigravity');
const { codexActive, codexInstalled, revealCodexThread, newCodexConversation, showCodexChat } = require('./codex');

const selectTheme = themeSettings({
  // Workspace and folder settings belong to the project, never to the
  // user's saved choice. Read a fresh configuration after every write.
  read: key => vscode.workspace.getConfiguration().inspect(key)?.globalValue,
  update: (key, value) => vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global),
});

function activate(context) {
  selectTheme().catch(error => console.warn('Worktabs theme update failed', error.message));
  // Theme files work in Restricted Mode. Do not expose commands or
  // start the local server until VS Code grants workspace trust.
  context.subscriptions.push(vscode.window.onDidChangeActiveColorTheme(() => postToApp('/theme', {})));
  if (vscode.workspace.isTrusted) return activateTrusted(context);
  // An update waits for a tab where Codex may be working unseen. VS Code leaves an extension that
  // Restricted Mode turns off out of this list, so the app need not wait for this tab.
  if (!codexInstalled(vscode)) postToApp('/helper', { codexOff: true });
  const listener = vscode.workspace.onDidGrantWorkspaceTrust(() => {
    listener.dispose();
    activateTrusted(context);
  });
  context.subscriptions.push(listener);
}

function activateTrusted(context) {
  const host = defaultAppHost(process.platform, process.env);
  const openDefault = uri => openWithDefaultApp(vscode, uri, host);
  vscode.commands.executeCommand('setContext', 'worktabs.canOpenWithDefaultApp', !!host);
  context.subscriptions.push(
    // One command under a name for each OS, as desktop VS Code names it: the menu shows the one for the
    // OS of the window (isMac), which is where the file manager opens.
    vscode.commands.registerCommand('worktabs.revealInExplorer', revealInFileManager),
    vscode.commands.registerCommand('worktabs.revealInFinder', revealInFileManager),
    vscode.commands.registerCommand('worktabs.revealInFileManager', revealInFileManager),
    vscode.commands.registerCommand('worktabs.openWithDefaultApp', openDefault),
    vscode.commands.registerCommand('worktabs.openWithMacDefaultApp', openDefault),
    vscode.commands.registerCommand('worktabs.openWithLinuxDefaultApp', openDefault),
  );
  startBridge(context);
  // Desktop VS Code's own command, which VS Code Web lacks: Codex's "Open in File Explorer" runs it
  // and shows no error without it. Last, as registering throws if another extension has added it.
  context.subscriptions.push(vscode.commands.registerCommand('revealFileInOS', revealInFileManager));
}

async function revealInFileManager(uri) {
  if (!uri || uri.scheme !== 'file') return;
  // The app opens it as a tab of an open Explorer window and can bring that window to the
  // front. Without the app, it opens in a new window.
  if (await postToApp('/explore', { path: uri.fsPath })) return;
  revealWithExplorer(uri.fsPath);
}

// Opens a new window of the file manager with the item selected.
function revealWithExplorer(fsPath) {
  if (process.platform === 'win32') {
    // explorer.exe parses its own command line, so the path is quoted by hand.
    spawn('explorer.exe', [`/select,"${fsPath}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
    return;
  }
  if (process.platform === 'darwin') {
    spawn('open', ['-R', fsPath], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return;
  }
  if (!process.env.WSL_DISTRO_NAME) {
    // xdg-open cannot select an item, so it shows the folder.
    spawn('xdg-open', [path.dirname(fsPath)], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return;
  }
  // In WSL, explorer.exe runs through WSL's interop and takes the item's Windows path.
  let target;
  try {
    target = execFileSync('wslpath', ['-w', fsPath], { encoding: 'utf8' }).trim();
  } catch {
    return;
  }
  spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// Posts to the app's hook endpoint, whose URL and token come with the tab id in code-server's
// environment. Resolves false without the app (a code-server started by hand), or when the
// app does not take it.
function postToApp(route, body) {
  const { WORKTABS_HOOK_URL: hookUrl, WORKTABS_HOOK_TOKEN: hookToken, WORKTABS_TAB_ID: tabId } = process.env;
  if (!hookUrl || !hookToken || !tabId) return Promise.resolve(false);
  return new Promise((resolve) => {
    const request = http.request(
      new URL(route, hookUrl),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Wrapper-Token': hookToken, 'X-Wrapper-Tab': tabId },
        timeout: 5000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      },
    );
    request.on('error', () => resolve(false));
    request.on('timeout', () => request.destroy());
    request.end(JSON.stringify(body));
  });
}

// What the app can ask of this VS Code: bring a Claude conversation to the front, start the
// first conversation of a worktree the app has just added, show the Claude chat in the side bar
// in place of VS Code's own, and set the user settings that another tab of the repository
// changed.
const ROUTES = {
  '/reveal': revealConversation,
  '/new-conversation': newConversation,
  '/show-chat': showSidebarChat,
  '/review-in-view': () => allDiffsInView(vscode),
  '/focus-chat': () => vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar'),
  '/settings': setUserSettings,
  '/harness-file': (body) => openHarnessFile(vscode, body),
  '/codex-active': () => codexActive(vscode),
  '/active-custom-editor': () => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputCustom ? input.uri.toString() : null;
  },
};

// A loopback endpoint the app calls for ROUTES. The extension tells the app its port and a
// token of its own. What a route resolves goes back as JSON.
function startBridge(context) {
  if (!process.env.WORKTABS_HOOK_URL) return;
  const token = crypto.randomBytes(24).toString('hex');
  const linkedFile = createLinkedFile(vscode);
  context.subscriptions.push(linkedFile);
  const routes = { ...ROUTES, '/chat-layout': (body) => setChatLayout(vscode, context.workspaceState, body),
    '/side-chat': (body) => setSideChat(vscode, context.workspaceState, body),
    '/take-file': linkedFile.take, '/open-file': linkedFile.open,
    '/review-layout': (body) => setReviewLayout(vscode, context.workspaceState, body) };
  const server = http.createServer((req, res) => {
    const route = Object.hasOwn(routes, req.url) ? routes[req.url] : null;
    if (req.method !== 'POST' || !route || req.headers['x-helper-token'] !== token) {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      let answer;
      try {
        answer = await route(JSON.parse(raw || '{}'));
        res.writeHead(200, answer === undefined ? {} : { 'Content-Type': 'application/json' });
      } catch {
        res.writeHead(500);
      }
      res.end(answer === undefined ? undefined : JSON.stringify(answer));
    });
  });
  const announce = () => {
    if (server.listening) postToApp('/helper', { port: server.address().port, token });
  };
  server.listen(0, '127.0.0.1', announce);
  installSshTerminals(vscode, context, announce);
  context.subscriptions.push({ dispose: () => server.close() });
}

// The opening under way in the chat in the side bar: one at a time, or a second one would take
// the first one's 'sidebar' for the setting to put back.
let opening = Promise.resolve();

function oneAtATime(open) {
  const done = opening.then(open);
  opening = done.catch(() => {});
  return done;
}

// What a request asks of each agent's chat, from the agent's own file.
const CHATS = {
  claude: {
    reveal: (sessionId) => oneAtATime(() => openClaudeConversation(vscode, sessionId)),
    start: (body) => newClaudeConversation(vscode, body, oneAtATime),
    show: () => showClaudeChat(vscode),
  },
  codex: {
    reveal: (sessionId) => oneAtATime(() => revealCodexThread(vscode, sessionId)),
    start: () => oneAtATime(() => newCodexConversation(vscode)),
    show: () => showCodexChat(vscode),
  },
  antigravity: {
    reveal: (sessionId) => oneAtATime(() => revealAntigravityChat(vscode, sessionId)),
    start: (body) => oneAtATime(() => startAntigravityChat(vscode, body.prompt)),
    show: () => showAntigravityChat(vscode),
  },
};

// The chat of the agent that a request names. The app names one in each. Another, or none, is
// refused (the app reads a failure) rather than treated as one of these. This extension cannot
// require the app's list of agents.
function chatOf(body) {
  if (!Object.hasOwn(CHATS, body?.agent)) throw new Error(`Unknown agent: ${body?.agent}`);
  return CHATS[body.agent];
}

function revealConversation(body = {}) {
  return chatOf(body).reveal(body.sessionId);
}

// Sets user settings: { set: { key: value }, remove: [key] }. The app has them from another tab
// of the repository; it cannot write them to this one's settings.json itself while it runs,
// since code-server does not see a change there that it did not make. Resolves { failed }: the
// keys that could not be set, which the app writes to the file for the next start.
async function setUserSettings(changes) {
  const set = { ...changes.set };
  const selection = {};
  for (const key of ['worktabs.colorTheme', 'worktabs.colorScheme', 'worktabs.darkTheme', 'worktabs.lightTheme', 'window.autoDetectColorScheme']) {
    if (!Object.hasOwn(set, key)) continue;
    selection[key] = set[key];
    delete set[key];
  }
  const failed = [];
  if (Object.keys(selection).length) {
    try { await selectTheme(selection); } catch { failed.push(...Object.keys(selection)); }
  }
  const config = vscode.workspace.getConfiguration();
  failed.push(...await applySettings({ ...changes, set }, (key, value) => config.update(key, value, vscode.ConfigurationTarget.Global)));
  return { failed };
}

function newConversation(body = {}) {
  return chatOf(body).start(body);
}

function showSidebarChat(body = {}) {
  return chatOf(body).show();
}

module.exports = { activate };
