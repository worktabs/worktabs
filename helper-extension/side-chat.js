// This tab shows its code beside the chat of another tab, so it hides its own. The workspace state
// keeps that it was open, so that it comes back afterwards, also after VS Code has restarted.
const HIDDEN = 'worktabs.hiddenChat';
// VS Code saves its layout every 5 seconds. Stopped sooner after the chat came back, it returns
// without it, so what was kept is dropped only once the layout is saved.
const LAYOUT_SAVED_MS = 10000;
let dropping = null;

function dropKept(state, wait) {
  clearTimeout(dropping);
  dropping = setTimeout(() => {
    dropping = null;
    state.update(HIDDEN, undefined);
  }, wait);
}

// `open`: whether the secondary side bar shows now, which an extension cannot see.
async function setSideChat(vscode, state, { hidden, open = false }) {
  const run = (command) => vscode.commands.executeCommand(`workbench.action.${command}`);
  if (hidden) {
    if (open) {
      clearTimeout(dropping);
      dropping = null;
      await state.update(HIDDEN, true);
      await run('closeAuxiliaryBar');
    } else if (dropping) {
      // It came back, and the person closed it.
      dropKept(state, 0);
    }
    return;
  }
  if (!state.get(HIDDEN)) return;
  if (!open) {
    await run('focusAuxiliaryBar');
    await run('focusActiveEditorGroup');
  }
  dropKept(state, LAYOUT_SAVED_MS);
}

module.exports = { setSideChat };
