// Bridge between the dialog page and the main process.
const { contextBridge, ipcRenderer } = require('electron');

// The UI language and its table, there before the page's scripts run (src/i18n/page.js).
contextBridge.exposeInMainWorld('i18n', ipcRenderer.sendSync('i18n:get'));

contextBridge.exposeInMainWorld('host', {
  openTool: (id, action) => ipcRenderer.invoke('tools:open', id, action),
  // { dialog, theme }: the dialog in front (null when none is) and the theme to draw it in.
  ready: () => ipcRenderer.invoke('dialog:ready'),
  answer: (id, response, checkboxChecked) => ipcRenderer.invoke('dialog:answer', id, response, checkboxChecked),
  copy: () => ipcRenderer.invoke('dialog:copy'),
  onShow: (callback) => ipcRenderer.on('dialog:show', (_event, dialog, theme) => callback(dialog, theme)),
  onTheme: (callback) => ipcRenderer.on('dialog:theme', (_event, theme) => callback(theme)),
  // The dialog that adds a worktree to `repo`: what the task field names, what adding the branch
  // would do (for a pull request, checking it out), a name for it, and making it.
  worktree: {
    task: (repo, text) => ipcRenderer.invoke('worktree:task', repo, text),
    plan: (repo, name, task) => ipcRenderer.invoke('worktree:plan', repo, name, task),
    suggest: (repo, task) => ipcRenderer.invoke('worktree:suggest', repo, task),
    create: (repo, name, task) => ipcRenderer.invoke('worktree:create', repo, name, task),
  },
  // The dialog that asks for the root to clone a repository under: whether it can go under a
  // folder, picking a folder, and saving the root and starting the clone.
  clone: {
    check: (root) => ipcRenderer.invoke('clone:check', root),
    browse: (root) => ipcRenderer.invoke('clone:browse', root),
    start: (root) => ipcRenderer.invoke('clone:start', root),
  },
  settings: {
    updates: () => ipcRenderer.invoke('settings:updates'),
    onUpdates: (callback) => ipcRenderer.on('settings:updates', (_event, state) => callback(state)),
    startAppUpdate: () => ipcRenderer.invoke('settings:app-update:start'),
    restartAppUpdate: () => ipcRenderer.invoke('settings:app-update:restart'),
    installOnQuit: () => ipcRenderer.invoke('settings:install-on-quit'),
    cancelAppUpdate: () => ipcRenderer.invoke('settings:app-update:cancel'),
    skipAppUpdate: () => ipcRenderer.invoke('settings:app-update:skip'),
    dismissAppUpdate: () => ipcRenderer.invoke('settings:app-update:dismiss'),
    openAppReleaseNotes: () => ipcRenderer.invoke('settings:app-update:notes'),
    cancelUpdate: () => ipcRenderer.invoke('settings:update:cancel'),
    dismissUpdate: () => ipcRenderer.invoke('settings:update:dismiss'),
    checkApp: () => ipcRenderer.invoke('settings:check-app'),
    openFile: () => ipcRenderer.invoke('settings:open-file'),
    save: (settings) => ipcRenderer.invoke('settings:save', settings),
  },
  extensions: {
    list: (target) => ipcRenderer.invoke('extensions:list', target),
    browse: (kind) => ipcRenderer.invoke('extensions:browse', kind),
    import: (keys, target) => ipcRenderer.invoke('extensions:import', keys, target),
    openVsx: (id, target, version) => ipcRenderer.invoke('extensions:open-vsx', id, target, version),
    repair: (id, target, version) => ipcRenderer.invoke('extensions:repair', id, target, version),
    rollback: (id, target, version) => ipcRenderer.invoke('extensions:rollback', id, target, version),
    openCode: () => ipcRenderer.invoke('extensions:open-code'),
    page: (id) => ipcRenderer.invoke('extensions:page', id),
    check: (target) => ipcRenderer.invoke('extensions:check', target),
    update: () => ipcRenderer.invoke('extensions:update'),
  },
});
