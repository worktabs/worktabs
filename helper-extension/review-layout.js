// The app's Review: Source Control beside the chat, the panel closed, and the diffs of the changed
// files. The workspace state keeps what the side bar and the panel showed before, so that Code
// comes back as it was, also after VS Code has restarted.
const KEPT = 'worktabs.reviewLayout';
// VS Code saves its layout every 5 seconds. Stopped sooner after leaving, it comes back in Review,
// so what was kept is dropped only once the restored layout is saved.
const LAYOUT_SAVED_MS = 10000;
// The app waits 5 seconds for an answer: for the repository to open, then for git status.
const WAITS = { open: 2000, status: 1500, step: 100, saved: LAYOUT_SAVED_MS };
let dropping = null;
// The diff tabs Review showed in this run, by command: to close them again, and to tell which are in
// view.
const opened = new Map();

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The workspace's repository. Right after a start the git extension may not have opened it yet.
async function repositoryOf(vscode, waits) {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  const extension = vscode.extensions.getExtension('vscode.git');
  if (!root || !extension) return null;
  const api = (await extension.activate()).getAPI(1);
  for (let waited = 0; ; waited += waits.step) {
    const repository = api.state === 'initialized' ? api.getRepository(root) : null;
    if (repository || waited >= waits.open) return repository;
    await delay(waits.step);
  }
}

// The repository and the commands that show its changes, one for each group that has any.
async function readGroups(vscode, waits) {
  const repository = await repositoryOf(vscode, waits);
  if (!repository) return { commands: [] };
  // Git does not refresh in a tab that was hidden.
  await Promise.race([repository.status(), delay(waits.status)]).catch(() => {});
  const { indexChanges, workingTreeChanges, untrackedChanges = [] } = repository.state;
  // Untracked files are a group of their own only with "git.untrackedChanges": "separate".
  const groups = [['git.viewStagedChanges', indexChanges], ['git.viewUntrackedChanges', untrackedChanges], ['git.viewChanges', workingTreeChanges]];
  return { repository, commands: groups.filter(([, changes]) => changes.length).map(([command]) => command) };
}

const activeTab = (vscode) => vscode.window.tabGroups.activeTabGroup.activeTab;
const openTabs = (vscode) => new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs));

// Pins the preview tab the person opened, in front or not: the next preview, a diff, would replace it.
async function keepPreview(vscode) {
  const { tabs } = vscode.window.tabGroups.activeTabGroup;
  const preview = tabs.findIndex((tab) => tab.isPreview);
  if (preview < 0 || [...opened.values()].includes(tabs[preview])) return;
  const front = tabs.indexOf(activeTab(vscode));
  // Only the editor in front can be pinned.
  if (preview !== front) await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', preview);
  await vscode.commands.executeCommand('workbench.action.keepEditor');
  if (preview !== front) await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', front);
}

// Resolves whether there is anything to review. A git.view* command with nothing to show raises a
// notification, so each is run only with something for it.
async function openDiffs(vscode, waits) {
  const { repository, commands } = await readGroups(vscode, waits);
  if (commands.length) await keepPreview(vscode);
  for (const command of commands) {
    await vscode.commands.executeCommand(command, repository.rootUri);
    const tab = activeTab(vscode);
    if (tab) opened.set(command, tab);
    // Each opens as a preview tab, which the next one would replace.
    if (command !== commands.at(-1)) await vscode.commands.executeCommand('workbench.action.keepEditor');
  }
  return commands.length > 0;
}

// Whether the diffs in view hold every change. Each group has an editor of its own, so with changes
// in several, some are out of view.
async function allDiffsInView(vscode, waits = WAITS) {
  const { repository, commands } = await readGroups(vscode, waits);
  const tab = activeTab(vscode);
  // Source Control lists merge conflicts, but Review opens no diffs for them.
  return commands.length === 1 && !repository.state.mergeChanges?.length && Boolean(tab) && opened.get(commands[0]) === tab;
}

// { shown: true, sidebar, panel }: the view the side bar shows (null while closed) and whether the
// panel shows. { shown: false } puts them back, if anything is kept.
async function setReviewLayout(vscode, state, { shown = false, sidebar = null, panel = false } = {}, waits = WAITS) {
  const run = (command, ...args) => vscode.commands.executeCommand(command, ...args);
  if (shown) {
    // Entering again must not take Review's own layout for Code's.
    const entering = dropping || !state.get(KEPT);
    if (entering) await state.update(KEPT, { sidebar, panel });
    clearTimeout(dropping);
    dropping = null;
    await run('workbench.view.scm');
    await run('workbench.action.closePanel');
    const before = openTabs(vscode);
    const diffs = await openDiffs(vscode, waits).catch(() => false);
    // VS Code shows a diff editor that is already open instead of a second one. Those opened in Code
    // stay open there.
    const own = [...opened].filter(([, tab]) => before.has(tab)).map(([command]) => command);
    if (entering && own.length) await state.update(KEPT, { sidebar, panel, own });
    return { diffs };
  }
  const kept = state.get(KEPT);
  if (!kept) return { diffs: false };
  const step = async (action) => {
    try { await action(); } catch { /* The rest is still put back. */ }
  };
  await step(() => {
    const open = openTabs(vscode);
    const tabs = [...opened].filter(([command, tab]) => open.has(tab) && !tab.isDirty && !kept.own?.includes(command)).map(([, tab]) => tab);
    opened.clear();
    return tabs.length ? vscode.window.tabGroups.close(tabs, true) : undefined;
  });
  if (!kept.sidebar) await step(() => run('workbench.action.closeSidebar'));
  else if (/^workbench\.view\.[\w.-]+$/.test(kept.sidebar)) await step(() => run(kept.sidebar));
  await step(() => run(kept.panel ? 'workbench.action.focusPanel' : 'workbench.action.closePanel'));
  await step(() => run('workbench.action.focusActiveEditorGroup'));
  clearTimeout(dropping);
  dropping = setTimeout(() => {
    dropping = null;
    state.update(KEPT, undefined);
  }, waits.saved);
  return { diffs: false };
}

module.exports = { allDiffsInView, setReviewLayout };
