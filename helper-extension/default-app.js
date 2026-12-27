const { execFile } = require('child_process');
const fs = require('fs/promises');
const path = require('path');
const { promisify } = require('util');

const run = promisify(execFile);

// The window OS alone cannot distinguish a local workspace from a remote SSH host.
function defaultAppHost(platform, env) {
  if (env.SSH_CONNECTION) return;
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'mac';
  if (platform === 'linux') return env.WSL_DISTRO_NAME ? 'wsl' : 'linux';
}

async function openWithDefaultApp(vscode, uri, host, execute = run) {
  if (!host || uri?.scheme !== 'file' || typeof uri.fsPath !== 'string' || !path.isAbsolute(uri.fsPath)) return;
  try {
    if (!(await fs.stat(uri.fsPath)).isFile()) return;
    if (host === 'mac') {
      await execute('/usr/bin/open', [uri.fsPath]);
      return;
    }
    if (host === 'linux') {
      await execute('xdg-open', [uri.fsPath]);
      return;
    }
    let target = uri.fsPath;
    if (host === 'wsl') {
      const { stdout } = await execute('wslpath', ['-w', target]);
      target = stdout.replace(/\r?\n$/, '');
    }
    // Keep filenames out of PowerShell syntax and preserve Unicode across WSL interop.
    const encoded = Buffer.from(target, 'utf8').toString('base64');
    const literal = `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`;
    await execute('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', `Invoke-Item -LiteralPath (${literal}) -ErrorAction Stop`,
    ], { windowsHide: true });
  } catch {
    vscode.window.showErrorMessage(vscode.l10n.t('Could not open the file with the default app.'));
  }
}

module.exports = { defaultAppHost, openWithDefaultApp };
