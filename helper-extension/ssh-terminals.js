// Only trusted workspaces of an opted-in SSH editor receive this endpoint.
// Keep one stream per extension host and never queue input across a reconnect.
const crypto = require('node:crypto');
const net = require('node:net');
const readline = require('node:readline');

// As jsonLine in the app's src/util.js: readline would end a line at a raw U+2028 or U+2029.
function jsonLine(message) {
  return `${JSON.stringify(message).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'))}\n`;
}

function installSshTerminals(vscode, context, announce, env = process.env) {
  const { WORKTABS_TERMINAL_SOCKET: file, WORKTABS_TERMINAL_TOKEN: token } = env;
  if (!file || !token || !vscode.workspace.isTrusted) return;
  const lease = crypto.randomUUID();
  let socket;
  let retry;
  let attempts = 0;
  let disposed = false;
  let ready = false;
  const views = new Map();
  // An explicit close belongs to this lease, even if its acknowledgement
  // was lost. Never keep keystrokes or replay them into a recovered shell.
  const closing = new Set();
  const send = message => {
    if (ready && !socket.destroyed) socket.write(jsonLine(message));
  };
  function attach(id, view) {
    if (!ready || !view.opened) return;
    send({ op: view.create ? 'create' : 'attach', id, ...view.size, offset: view.offset });
    view.create = false;
  }

  function options(id, restore) {
    const output = new vscode.EventEmitter();
    const exit = new vscode.EventEmitter();
    const view = { create: !restore, output, exit };
    const pty = {
      onDidWrite: output.event,
      onDidClose: exit.event,
      open(size) {
        view.opened = true;
        view.size = size;
        attach(id, view);
      },
      handleInput: data => send({ op: 'input', id, data }),
      setDimensions(size) {
        view.size = size;
        if (view.opened) send({ op: 'resize', id, ...size });
      },
      // VS Code can close the display when unloading an extension host.
      // Only the user's explicit Kill Terminal action ends the remote job.
      close() {},
    };
    view.pty = pty;
    views.set(id, view);
    return { name: 'SSH ' + id.slice(0, 6), pty, isTransient: true };
  }

  context.subscriptions.push(
    vscode.window.registerTerminalProfileProvider('worktabs.ssh', {
      provideTerminalProfile() {
        if (disposed) throw new Error(vscode.l10n.t('Reconnect the SSH tab before opening a terminal.'));
        return new vscode.TerminalProfile(options(crypto.randomUUID(), false));
      },
    }),
    vscode.window.onDidCloseTerminal(terminal => {
      for (const [id, view] of views) {
        if (terminal.creationOptions.pty !== view.pty) continue;
        if (!disposed && terminal.exitStatus?.reason === vscode.TerminalExitReason.User) {
          closing.add(id);
          send({ op: 'kill', id });
        }
        views.delete(id);
        view.exit.dispose();
        view.output.dispose();
        break;
      }
    }),
    { dispose() {
      disposed = true;
      clearTimeout(retry);
      closing.clear();
      socket.destroy();
    } },
  );
  function connect() {
    socket = net.connect(file);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      ready = false;
      if (!disposed && attempts < 5) {
        retry = setTimeout(connect, 200 * 2 ** attempts++);
        return;
      }
      disposed = true;
      closing.clear();
      for (const view of views.values()) view.exit.fire(1);
      views.clear();
    });
    const lines = readline.createInterface({ input: socket });
    lines.on('error', () => socket.destroy());
    lines.on('line', receive);
    socket.write(JSON.stringify(attempts ? { token, resume: lease } : { token, lease }) + '\n');
  }

  function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { socket.destroy(); return; }
    if (message.replaced) {
      disposed = true;
      socket.destroy();
      return;
    }
    if (message.announce) return announce();
    if (message.restore) {
      ready = true;
      attempts = 0;
      for (const id of closing) {
        if (message.restore.includes(id)) send({ op: 'kill', id });
        else closing.delete(id);
      }
      for (const [id, view] of views) {
        if (!view.create && !message.restore.includes(id)) view.exit.fire(0);
        else attach(id, view);
      }
      for (const id of message.restore) {
        if (!closing.has(id) && !views.has(id)) vscode.window.createTerminal(options(id, true)).show(true);
      }
      return;
    }
    if (message.closed) closing.delete(message.id);
    const view = views.get(message.id);
    if (!view) return;
    if (message.failed) vscode.window.showErrorMessage(vscode.l10n.t('Could not start the SSH terminal.'));
    if (message.closed) view.exit.fire(message.failed ? 1 : 0);
    else {
      view.offset = message.offset;
      view.output.fire(message.data);
    }
  }

  connect();
}

module.exports = { installSshTerminals };
