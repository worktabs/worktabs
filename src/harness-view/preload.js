// Bridge between the Harness view's page and the main process.
const { contextBridge, ipcRenderer } = require('electron');
// Only the local title bar may drive the browser, never an embedded viewer.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('githubBrowser', {
    command: (action) => ipcRenderer.send('github:command', action),
    onState: (callback) => ipcRenderer.on('github:state', (_event, state) => callback(state)),
  });
}

// WebRTC does not use the HTTP request filter. Run before the viewer's page
// scripts, and expose the desktop bridge only to the local header. Frames and
// workers this does not reach are held by a response header (visualizer.js).
if (!process.isMainFrame) {
  try {
    contextBridge.executeInMainWorld({ func: () => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) {
        Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
      }
    } });
  } catch (error) {
    window.stop();
    throw error;
  }
} else {
  // The UI language and its table, there before the page's scripts run (src/i18n/page.js).
  contextBridge.exposeInMainWorld('i18n', ipcRenderer.sendSync('i18n:get'));

  contextBridge.exposeInMainWorld('host', {
    openTool: (id, action) => ipcRenderer.invoke('tools:open', id, action),
    // What to draw ({ repo, label, record, design, hookSince, repos, theme, now }), or null while
    // the view is closed.
    platform: process.platform,
    openSettings: () => ipcRenderer.invoke('header:settings'),
    onStartupFocus: (callback) => ipcRenderer.on('startup:focus', () => callback()),
    respondToReveal: (id, action) => ipcRenderer.invoke('sessions:respond', id, action),
    revealNext: (state) => ipcRenderer.invoke('sessions:next', state),
    onCounts: (callback) => ipcRenderer.on('header:counts', (_event, counts) => callback(counts)),
    onWidth: (callback) => ipcRenderer.on('header:width', (_event, width) => callback(width)),
    openCurrent: () => ipcRenderer.invoke('harness:current'),
    get: () => ipcRenderer.invoke('harness:get'),
    // Shows another repository's harness in the view.
    open: (repo) => ipcRenderer.invoke('harness:open', repo),
    close: () => ipcRenderer.invoke('harness:close'),
    // Chat, Review or Code in the header: closes the page open over the tab, then switches the tab.
    showView: (view) => ipcRenderer.invoke('header:view', view),
    openFile: (revision, file) => ipcRenderer.invoke('harness:file', revision, file),
    graph: (message) => ipcRenderer.send('visualizer:command', message),
    onGraph: (callback) => ipcRenderer.on('visualizer:event', (_event, type, data) => callback(type, data)),
    onHeader: (callback) => ipcRenderer.on('harness:header', (_event, header) => callback(header)),
    onShow: (callback) => ipcRenderer.on('harness:show', (_event, repo) => callback(repo)),
    onTheme: (callback) => ipcRenderer.on('harness:theme', (_event, theme) => callback(theme)),
    // The Security view (src/harness-view/security.js): a snapshot when it opens, then batches.
    securityOpen: () => ipcRenderer.invoke('security:open'),
    securityGet: () => ipcRenderer.invoke('security:get'),
    securityHistory: (range) => ipcRenderer.invoke('security:history', range),
    securityClearHistory: () => ipcRenderer.invoke('security:clear-history'),
    securityCheckHosts: (choice) => ipcRenderer.invoke('security:check-hosts', choice),
    // Approvals and rules made from a card or a row: the main process answers the core and saves.
    securityAnswer: (id, answer) => ipcRenderer.invoke('security:answer', id, answer),
    securityRulePreview: (ref, choice) => ipcRenderer.invoke('security:rule-preview', ref, choice),
    securityRuleSave: (ref, choice, shown) => ipcRenderer.invoke('security:rule-save', ref, choice, shown),
    onSecurity: (callback) => ipcRenderer.on('security:event', (_event, type, data) => callback(type, data)),
  });
}
