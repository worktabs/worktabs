const { execFile } = require('child_process');
const fs = require('fs/promises');
const { promisify } = require('util');

const run = promisify(execFile);

// The window is on Windows even when the extension runs on a remote SSH host.
function defaultAppHost(platform, env) {
  if (platform === 'win32') return 'windows';
  if (platform === 'linux' && env.WSL_DISTRO_NAME && !env.SSH_CONNECTION) return 'wsl';
}

async function openWithDefaultApp(vscode, uri, host, execute = run) {
  if (!host || uri?.scheme !== 'file') return;
  try {
    if (!(await fs.stat(uri.fsPath)).isFile()) return;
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
    vscode.window.showErrorMessage(vscode.l10n.t('Could not open the file with the Windows default app.'));
  }
}

module.exports = { defaultAppHost, openWithDefaultApp };
