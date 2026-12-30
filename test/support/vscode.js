// A VS Code as far as Review needs it: the side bar, the panel, the editor's tabs and the git
// extension's repository. Commands that would show a notification with nothing to show fail.
function fakeVsCode({ sidebar = 'workbench.view.explorer', panel = false, staged = 0, unstaged = 0, untracked = 0, opensAfter = 0 } = {}) {
  const workbench = { sidebar, panel, focus: 'editor', chat: true, maximized: false };
  const commands = [];
  const changes = { staged, unstaged, untracked };
  const group = { tabs: [], activeTab: undefined };
  const workspace = new Map();
  let asked = 0;
  const git = { open: true };
  const list = (count) => Array.from({ length: count }, () => ({}));
  const repository = {
    rootUri: 'file:///repo',
    async status() {},
    state: {
      get indexChanges() { return list(changes.staged); },
      get workingTreeChanges() { return list(changes.unstaged); },
      get untrackedChanges() { return list(changes.untracked); },
    },
  };
  const show = (label, count) => {
    if (!count) throw new Error(`notification: nothing for ${label}`);
    let tab = group.tabs.find((each) => each.label === label);
    if (!tab) {
      // A preview tab is replaced by the next one opened.
      group.tabs = group.tabs.filter((each) => !each.isPreview);
      tab = { label, isPreview: true, isDirty: false };
      group.tabs.push(tab);
    }
    group.activeTab = tab;
    workbench.focus = 'editor';
  };
  const run = {
    'workbench.view.scm': () => { workbench.sidebar = 'workbench.view.scm'; },
    'workbench.view.explorer': () => { workbench.sidebar = 'workbench.view.explorer'; },
    'workbench.action.closeSidebar': () => { workbench.sidebar = null; },
    'workbench.action.closePanel': () => { workbench.panel = false; },
    'workbench.action.focusPanel': () => { workbench.panel = true; workbench.focus = 'panel'; },
    'workbench.action.focusAuxiliaryBar': () => { workbench.chat = true; workbench.focus = 'chat'; },
    'workbench.action.closeAuxiliaryBar': () => { workbench.chat = false; },
    'workbench.action.maximizeAuxiliaryBar': () => { workbench.maximized = workbench.chat; },
    'workbench.action.restoreAuxiliaryBar': () => { workbench.maximized = false; },
    'workbench.action.focusActiveEditorGroup': () => { workbench.focus = 'editor'; },
    'workbench.action.openEditorAtIndex': (index) => { group.activeTab = group.tabs[index]; },
    'workbench.action.keepEditor': () => { group.activeTab.isPreview = false; },
    'git.viewStagedChanges': () => show('staged', changes.staged),
    'git.viewUntrackedChanges': () => show('untracked', changes.untracked),
    'git.viewChanges': () => show('changes', changes.unstaged),
  };
  const vscode = {
    workspace: { workspaceFolders: [{ uri: repository.rootUri }] },
    extensions: {
      getExtension: () => ({ activate: async () => ({ getAPI: () => ({
        get state() { return 'initialized'; },
        getRepository: () => (asked++ < opensAfter || !git.open ? null : repository),
      }) }) }),
    },
    window: { tabGroups: {
      get all() { return [group]; },
      activeTabGroup: group,
      async close(tabs) { group.tabs = group.tabs.filter((tab) => !tabs.includes(tab)); },
    } },
    commands: { async executeCommand(command, ...args) {
      commands.push(command);
      run[command](...args);
    } },
  };
  const state = { get: (key) => workspace.get(key), update: async (key, value) => { workspace.set(key, value); } };
  // Opens a file, as a click in Explorer or, with `pinned`, a double click does.
  const openFile = (label, { pinned = false } = {}) => {
    show(label, 1);
    if (pinned) group.activeTab.isPreview = false;
  };
  return { vscode, openFile, git, state, workbench, commands, changes, tabs: () => group.tabs.map((tab) => tab.label), group };
}

module.exports = { fakeVsCode };
