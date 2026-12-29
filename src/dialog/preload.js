// Bridge between the dialog page and the main process.
const { contextBridge, ipcRenderer } = require('electron');

// The UI language and its table, there before the page's scripts run (src/i18n/page.js).
contextBridge.exposeInMainWorld('i18n', ipcRenderer.sendSync('i18n:get'));

contextBridge.exposeInMainWorld('host', {
  platform: process.platform,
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
  // The clone dialog: what its form comes to, picking the root, and starting the clone. The root
  // dialog sends the root written, the URL dialog its form ({ url, place, root }).
  clone: {
    check: (sent) => ipcRenderer.invoke('clone:check', sent),
    browse: (sent) => ipcRenderer.invoke('clone:browse', sent),
    start: (sent) => ipcRenderer.invoke('clone:start', sent),
  },
  settings: {
    updates: () => ipcRenderer.invoke('settings:updates'),
    onUpdates: (callback) => ipcRenderer.on('settings:updates', (_event, state) => callback(state)),
    startAppUpdate: (confirmedStable) => ipcRenderer.invoke('settings:app-update:start', confirmedStable),
    restartAppUpdate: () => ipcRenderer.invoke('settings:app-update:restart'),
    installOnQuit: () => ipcRenderer.invoke('settings:install-on-quit'),
    cancelAppUpdate: () => ipcRenderer.invoke('settings:app-update:cancel'),
    skipAppUpdate: () => ipcRenderer.invoke('settings:app-update:skip'),
    dismissAppUpdate: () => ipcRenderer.invoke('settings:app-update:dismiss'),
    openAppReleaseNotes: () => ipcRenderer.invoke('settings:app-update:notes'),
    cancelUpdate: () => ipcRenderer.invoke('settings:update:cancel'),
    dismissUpdate: () => ipcRenderer.invoke('settings:update:dismiss'),
    setPreviewReleases: (enabled) => ipcRenderer.invoke('settings:preview-releases', enabled),
    returnToStable: () => ipcRenderer.invoke('settings:return-to-stable'),
    checkApp: () => ipcRenderer.invoke('settings:check-app'),
    openFile: () => ipcRenderer.invoke('settings:open-file'),
    save: (settings) => ipcRenderer.invoke('settings:save', settings),
    setMultipleAccounts: (enabled) => ipcRenderer.invoke('settings:set-multiple-accounts', enabled),
    editAccountProfile: (change) => ipcRenderer.invoke('settings:edit-account', change),
    setUpdateCheck: (on) => ipcRenderer.invoke('settings:update-check', on),
  },
  // The Local MCP page. Each change resolves with the new state, and a token only from the
  // change that issued it.
  sources: {
    state: () => ipcRenderer.invoke('sources:state'),
    browseRoot: () => ipcRenderer.invoke('sources:browse-root'),
    addRoot: (root) => ipcRenderer.invoke('sources:add-root', root),
    addRepo: () => ipcRenderer.invoke('sources:add-repo'),
  },
  mcp: {
    state: () => ipcRenderer.invoke('mcp:state'),
    enable: (on) => ipcRenderer.invoke('mcp:enable', on),
    agent: (agent, changes) => ipcRenderer.invoke('mcp:agent', agent, changes),
    port: (port) => ipcRenderer.invoke('mcp:port', port),
    add: (name, preset, read) => ipcRenderer.invoke('mcp:add', name, preset, read),
    update: (id, changes) => ipcRenderer.invoke('mcp:update', id, changes),
    rotate: (id) => ipcRenderer.invoke('mcp:rotate', id),
    remove: (id) => ipcRenderer.invoke('mcp:remove', id),
    test: (id, token) => ipcRenderer.invoke('mcp:test', id, token),
    openFile: () => ipcRenderer.invoke('mcp:open-file'),
    copy: (text) => ipcRenderer.invoke('mcp:copy', text),
    restart: () => ipcRenderer.invoke('mcp:restart'),
  },
  extensions: {
    list: (target) => ipcRenderer.invoke('extensions:list', target),
    browse: (kind) => ipcRenderer.invoke('extensions:browse', kind),
    import: (keys, target) => ipcRenderer.invoke('extensions:import', keys, target),
    openVsx: (id, target, version) => ipcRenderer.invoke('extensions:open-vsx', id, target, version),
    installHeld: (id, target, version) => ipcRenderer.invoke('extensions:install-held', id, target, version),
    installEarly: (id, target, version) => ipcRenderer.invoke('extensions:install-early', id, target, version),
    releaseAge: (key, days) => ipcRenderer.invoke('extensions:release-age', key, days),
    retry: (id, target) => ipcRenderer.invoke('extensions:retry', id, target),
    repair: (id, target, version) => ipcRenderer.invoke('extensions:repair', id, target, version),
    rollback: (id, target, version) => ipcRenderer.invoke('extensions:rollback', id, target, version),
    openCode: () => ipcRenderer.invoke('extensions:open-code'),
    page: (id) => ipcRenderer.invoke('extensions:page', id),
    check: (target, otherTarget) => ipcRenderer.invoke('extensions:check', target, otherTarget),
    update: () => ipcRenderer.invoke('extensions:update'),
    retryUpdate: () => ipcRenderer.invoke('extensions:retry-update'),
    addExtra: (id) => ipcRenderer.invoke('extensions:add-extra', id),
    removeExtra: (entry) => ipcRenderer.invoke('extensions:remove-extra', entry),
  },
});
