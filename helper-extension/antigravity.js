// Google contributes its one chat to the primary side bar. Move the view itself so that
// Chat and Review can use VS Code's secondary side bar without opening a second session.
async function showAntigravityChat(vscode, { activate = false } = {}) {
  const extension = vscode.extensions.getExtension('google.google-antigravity');
  if (!extension) throw new Error('Antigravity is unavailable');
  await vscode.commands.executeCommand('vscode.moveViews', {
    viewIds: ['antigravity.panel'], destinationId: 'workbench.view.extension.worktabs-antigravity',
  });
  await vscode.commands.executeCommand('antigravity.panel.focus', { preserveFocus: true });
  if (activate) await extension.activate();
}

async function startAntigravityChat(vscode, prompt) {
  await showAntigravityChat(vscode, { activate: true });
  // The focus command waits for the hub. Calling New Conversation before then can
  // trigger a reconnect instead of opening a new composer (Google Antigravity 1.14).
  await vscode.commands.executeCommand('antigravity.toggleChatFocus', 'focus');
  await vscode.commands.executeCommand('antigravity.startNewConversation');
  if (typeof prompt === 'string' && prompt) await vscode.commands.executeCommand('antigravity.addContext', prompt);
}

async function revealAntigravityChat(vscode, id) {
  if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id)) return { opened: false };
  await showAntigravityChat(vscode, { activate: true });
  await vscode.commands.executeCommand('antigravity.openConversation', id);
  return { opened: true };
}

module.exports = { showAntigravityChat, startAntigravityChat, revealAntigravityChat };
