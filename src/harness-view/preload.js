// Bridge between the Harness view's page and the main process.
const { contextBridge, ipcRenderer } = require('electron');

// The UI language and its table, there before the page's scripts run (src/i18n/page.js).
contextBridge.exposeInMainWorld('i18n', ipcRenderer.sendSync('i18n:get'));

contextBridge.exposeInMainWorld('host', {
  // What to draw ({ repo, label, record, design, hookSince, repos, theme, now }), or null while
  // the view is closed.
  get: () => ipcRenderer.invoke('harness:get'),
  // Shows another repository's harness in the view.
  open: (repo) => ipcRenderer.invoke('harness:open', repo),
  close: () => ipcRenderer.invoke('harness:close'),
  onShow: (callback) => ipcRenderer.on('harness:show', (_event, repo) => callback(repo)),
  onTheme: (callback) => ipcRenderer.on('harness:theme', (_event, theme) => callback(theme)),
});
