// The app's immersive chat: VS Code's own maximize of the secondary side bar, which hides the
// rest of the workbench and puts every size back on restore.
// VS Code saves the maximized layout when it stops, and then restores the primary side bar at its
// narrowest. So the workspace state, which lives as long as that layout, keeps that the app
// maximized and the width the side bar had.
const MAXIMIZED = 'worktabs.immersiveChat';

// { maximized: true, sidebar }: the side bar's width, null while it is closed. With `leftover`,
// restores only what an earlier run of VS Code left maximized. Resolves the width kept.
async function setChatLayout(vscode, state, { maximized, sidebar = null, leftover = false } = {}) {
  if (maximized) {
    await state.update(MAXIMIZED, { sidebar });
    await vscode.commands.executeCommand('workbench.action.maximizeAuxiliaryBar');
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
    return { sidebar };
  }
  const kept = state.get(MAXIMIZED);
  if (leftover && !kept) return { sidebar: null };
  await vscode.commands.executeCommand('workbench.action.restoreAuxiliaryBar');
  await state.update(MAXIMIZED, undefined);
  return { sidebar: kept?.sidebar ?? null };
}

module.exports = { setChatLayout };
