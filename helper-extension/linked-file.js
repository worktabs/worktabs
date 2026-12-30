// A file that a link in the chat opened, taken to the VS Code of another tab: the chat stands
// beside that tab's code, and a click means to see the file there.

// An editor tab this new is one the click opened. Any other was open before, and stays.
const OPENED_MS = 5000;

function createLinkedFile(vscode, now = Date.now) {
  const opened = new WeakMap();
  const listener = vscode.window.tabGroups.onDidChangeTabs((event) => {
    for (const tab of event.opened) opened.set(tab, now());
  });

  // The file in front and what is selected in it, or null. Its editor tab closes.
  async function take() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    // Diffs have no single file, and webviews none.
    const uri = tab?.input?.uri?.toString();
    if (!uri) return null;
    const editor = vscode.window.activeTextEditor;
    const { start, end } = (editor?.document.uri.toString() === uri && editor.selection) || {};
    if (!tab.isDirty && now() - opened.get(tab) < OPENED_MS) await vscode.window.tabGroups.close(tab);
    return { uri, selection: start && [start.line, start.character, end.line, end.character] };
  }

  // Fails for a file that is not there: VS Code would open an editor that only says so.
  async function open({ uri, selection }) {
    const file = vscode.Uri.parse(uri, true);
    await vscode.workspace.fs.stat(file);
    await vscode.commands.executeCommand('vscode.open', file, selection && { selection: new vscode.Range(...selection) });
  }

  return { take, open, dispose: () => listener.dispose() };
}

module.exports = { createLinkedFile };
