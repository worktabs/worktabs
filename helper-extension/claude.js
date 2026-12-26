// What the app asks of the Claude Code chat (CHATS in extension.js), through the VS Code API it
// is given, so that it can be tested without VS Code.
const { sidebarLocation } = require('./location');

// Brings a conversation to the front the way the Claude Code extension's session list opens one
// (2.1.284). One on an editor tab comes forward on its tab. Any other goes to the chat in the
// side bar, which switches to it when it holds it (behind the conversation it shows), without
// starting another claude. On a new editor tab it would take a second claude. When the
// workspace's settings decide where, the side bar is only shown.
async function openClaudeConversation(vscode, sessionId) {
  const opened = await openInSidebar(vscode, sessionId);
  if (!opened) await focusSidebarChat(vscode);
  return { opened };
}

// Has the Claude Code extension open a conversation as it does itself:
// claude-vscode.editor.open with programmatic 'honor-preferred-location', which opens it where
// claudeCode.preferredLocation says (its side bar view, or a new editor tab) and leaves that
// setting as it is. The arguments are the session, the prompt its input starts with (not sent),
// the column, the group, whether in a full editor, and how it was asked.
function openWithExtension(vscode, sessionId, prompt) {
  return vscode.commands.executeCommand('claude-vscode.editor.open', sessionId, prompt, undefined, undefined, undefined, {
    programmatic: 'honor-preferred-location',
  });
}

// openWithExtension with the setting reading 'sidebar' for the call: the extension reads it
// when called, and takes 'panel' (its default, and what it writes when one opens a conversation
// on an editor tab) for a new editor tab. Resolves false, without calling it, when the
// workspace's settings decide where.
async function openInSidebar(vscode, sessionId, prompt) {
  const config = vscode.workspace.getConfiguration('claudeCode');
  const location = sidebarLocation(config.inspect('preferredLocation'));
  if (!location) return false;
  const target = vscode.ConfigurationTarget.Global;
  if (location.write) await config.update('preferredLocation', 'sidebar', target);
  try {
    await openWithExtension(vscode, sessionId, prompt);
  } finally {
    if (location.write) await config.update('preferredLocation', location.restore, target);
  }
  return true;
}

// The first conversation of a new worktree: { prompt }, the text its input starts with (not
// sent), if any. Without one, the chat in the side bar. With one, a new conversation there, as
// the extension's "New conversation tab" opens one with a prompt; the extension also shows the
// chat. The chat starts a conversation of its own when it first shows, so an empty one, with
// its claude, stays behind the prompt's; the extension has no way to stop it. When the
// workspace's settings decide where conversations open, there.
async function newClaudeConversation(vscode, body, oneAtATime) {
  const { prompt } = body;
  // { fresh: true }: an empty conversation in the side bar, in place of the one it shows, for
  // the app to give its first message through the session's inbox (local MCP assignments).
  if (body.fresh === true) {
    await oneAtATime(async () => {
      await focusSidebarChat(vscode);
      // The extension's own New Session acts on the chat that has the focus (2.1.353).
      await vscode.commands.executeCommand('claude-vscode.newConversation');
    });
    return;
  }
  if (typeof prompt !== 'string' || !prompt) {
    await focusSidebarChat(vscode);
    return;
  }
  await oneAtATime(async () => {
    if (!(await openInSidebar(vscode, undefined, prompt))) await openWithExtension(vscode, undefined, prompt);
  });
}

// Shows and focuses the Claude chat in the side bar, with the view's own focus command.
// claude-vscode.sidebar.open would also change where the extension opens new conversations
// (claudeCode.preferredLocation), and so would claude-vscode.editor.open, which opens one on an
// editor tab. The view is in the primary side bar on a VS Code without a secondary one.
async function focusSidebarChat(vscode) {
  try {
    await vscode.commands.executeCommand('claudeVSCodeSidebarSecondary.focus');
  } catch {
    await vscode.commands.executeCommand('claudeVSCodeSidebar.focus');
  }
}

// Shows the Claude chat in the side bar, in place of the view there, and leaves the focus where
// it is: the view's open command, which VS Code registers for every view, with preserveFocus.
// Having it shown has the Claude Code extension build the chat, which brings back the
// conversation it held. It opens the side bar when closed, so the app asks only when the side bar
// shows VS Code's own chat.
async function showClaudeChat(vscode) {
  try {
    await vscode.commands.executeCommand('claudeVSCodeSidebarSecondary.open', { preserveFocus: true });
  } catch {
    await vscode.commands.executeCommand('claudeVSCodeSidebar.open', { preserveFocus: true });
  }
}

module.exports = { openClaudeConversation, newClaudeConversation, showClaudeChat };
