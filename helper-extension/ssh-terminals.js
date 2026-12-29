// Only trusted workspaces of an opted-in SSH editor receive this endpoint.
// Keep one stream per extension host and never queue input across a reconnect.
const crypto = require('node:crypto');
const net = require('node:net');
const readline = require('node:readline');

function installSshTerminals(vscode, context, announce, env = process.env) {
  const { WORKTABS_TERMINAL_SOCKET: file, WORKTABS_TERMINAL_TOKEN: token } = env;
  if (!file || !token || !vscode.workspace.isTrusted) return;
  const socket = net.connect(file);
  const views = new Map();
  const send = message => {
    if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n');
  };
  send({ token });
  function options(id, restore) {
    const output = new vscode.EventEmitter();
    const exit = new vscode.EventEmitter();
    const pty = {
      onDidWrite: output.event,
      onDidClose: exit.event,
      open: size => send({ op: restore ? 'attach' : 'create', id, ...size }),
      handleInput: data => send({ op: 'input', id, data }),
      setDimensions: size => send({ op: 'resize', id, ...size }),
      // VS Code can close the display when unloading an extension host.
      // Only the user's explicit Kill Terminal action ends the remote job.
      close() {},
    };
    views.set(id, { pty, output, exit });
    return { name: 'SSH ' + id.slice(0, 6), pty, isTransient: true };
  }

  context.subscriptions.push(
    vscode.window.registerTerminalProfileProvider('worktabs.ssh', {
      provideTerminalProfile() {
        if (socket.destroyed) throw new Error(vscode.l10n.t('Reconnect the SSH tab before opening a terminal.'));
        return new vscode.TerminalProfile(options(crypto.randomUUID(), false));
      },
    }),
    vscode.window.onDidCloseTerminal(terminal => {
      for (const [id, view] of views) {
        if (terminal.creationOptions.pty !== view.pty) continue;
        if (terminal.exitStatus?.reason === vscode.TerminalExitReason.User) send({ op: 'kill', id });
        views.delete(id);
        view.exit.dispose();
        view.output.dispose();
        break;
      }
    }),
    { dispose: () => socket.destroy() },
  );
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    for (const view of views.values()) view.exit.fire(1);
    views.clear();
  });
  const lines = readline.createInterface({ input: socket });
  lines.on('error', () => socket.destroy());
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { socket.destroy(); return; }
    if (message.announce) return announce();
    if (message.restore) {
      for (const id of message.restore) {
        if (!views.has(id)) vscode.window.createTerminal(options(id, true)).show(true);
      }
      return;
    }
    const view = views.get(message.id);
    if (!view) return;
    if (message.failed) vscode.window.showErrorMessage(vscode.l10n.t('Could not start the SSH terminal.'));
    if (message.closed) view.exit.fire(message.failed ? 1 : 0);
    else view.output.fire(message.data);
  });
}

module.exports = { installSshTerminals };
