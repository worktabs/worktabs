// A file that a link in the chat opened, taken to the VS Code of another tab: the chat stands
// beside that tab's code, and a click means to see the file there.

// An editor tab this new is one the click opened. Any other was open before, and stays.
const OPENED_MS = 5000;

function createLinkedFile(vscode, now = Date.now) {
  const opened = new WeakMap();
  const listener = vscode.window.tabGroups.onDidChangeTabs((event) => {
    for (const tab of event.opened) opened.set(tab, now());
  });

  // The file in front, its path inside this folder and what is selected in it, or null. Its editor
  // tab closes.
  async function take() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    // Diffs have no single file, and webviews none.
    const file = tab?.input?.uri;
    if (!file) return null;
    const uri = file.toString();
    const inside = vscode.workspace.getWorkspaceFolder(file) ? vscode.workspace.asRelativePath(file, false) : null;
    const editor = vscode.window.activeTextEditor;
    const { start, end } = (editor?.document.uri.toString() === uri && editor.selection) || {};
    if (!tab.isDirty && now() - opened.get(tab) < OPENED_MS) await vscode.window.tabGroups.close(tab);
    return { uri, inside, selection: start && [start.line, start.character, end.line, end.character] };
  }

  // The same file of this folder for a `relative` link, if there is one: an agent that works here
  // names it as if the chat were here too.
  async function own({ inside, relative }) {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!relative || !inside || !folder) return null;
    const file = vscode.Uri.joinPath(folder, inside);
    return vscode.workspace.fs.stat(file).then(() => file, () => null);
  }

  // Fails for a file that is not there: VS Code would open an editor that only says so.
  async function open({ uri, selection, ...link }) {
    const file = await own(link) ?? vscode.Uri.parse(uri, true);
    await vscode.workspace.fs.stat(file);
    await vscode.commands.executeCommand('vscode.open', file, selection && { selection: new vscode.Range(...selection) });
  }

  return { take, open, dispose: () => listener.dispose() };
}

module.exports = { createLinkedFile };
