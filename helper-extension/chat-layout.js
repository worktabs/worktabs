const { setSideChat } = require('./side-chat');

// The app's immersive chat: VS Code's own maximize of the secondary side bar, which hides the
// rest of the workbench and puts every size back on restore.
// VS Code saves the maximized layout when it stops, and then restores the primary side bar at its
// narrowest. So the workspace state, which lives as long as that layout, keeps that the app
// maximized and the width the side bar had.
const MAXIMIZED = 'worktabs.immersiveChat';
// VS Code saves its layout every 5 seconds. Stopped sooner after a restore, it comes back
// maximized, so what was kept is dropped only once the restored layout is saved.
const LAYOUT_SAVED_MS = 10000;
let dropping;

// { maximized: true, sidebar }: the side bar's width, null while it is closed. With `leftover`,
// restores only what an earlier run of VS Code left maximized, or hidden unless the tab is still
// `beside` another one's chat. Resolves the width kept.
async function setChatLayout(vscode, state, { maximized, sidebar = null, leftover = false, beside = false } = {}) {
  if (maximized) {
    clearTimeout(dropping);
    await state.update(MAXIMIZED, { sidebar });
    await vscode.commands.executeCommand('workbench.action.maximizeAuxiliaryBar');
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
    return { sidebar };
  }
  if (leftover && !beside) await setSideChat(vscode, state, { hidden: false });
  const kept = state.get(MAXIMIZED);
  if (leftover && !kept) return { sidebar: null };
  await vscode.commands.executeCommand('workbench.action.restoreAuxiliaryBar');
  clearTimeout(dropping);
  dropping = setTimeout(() => state.update(MAXIMIZED, undefined), LAYOUT_SAVED_MS);
  return { sidebar: kept?.sidebar ?? null };
}

module.exports = { setChatLayout };
