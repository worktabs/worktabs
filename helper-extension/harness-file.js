const fs = require('fs/promises');
const path = require('path');

// Resolve in the extension host so a WSL workspace uses Linux paths. A symlink in a checkout
// must not turn a request to inspect its settings into a request to open an unrelated file.
async function openHarnessFile(vscode, { root, file }) {
  const folders = vscode.workspace.workspaceFolders;
  const uri = folders?.length === 1 && folders[0].uri;
  if (uri?.scheme !== 'file' || typeof file !== 'string' || /[:\\]/.test(file)
    || file.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('Invalid harness file');
  const base = await fs.realpath(uri.fsPath);
  if (base !== await fs.realpath(root)) throw new Error('Workspace changed');
  const target = await fs.realpath(path.join(base, file));
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)
    || !(await fs.stat(target)).isFile()) throw new Error('Outside workspace');
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
  await vscode.window.showTextDocument(document, { preview: false });
}

module.exports = { openHarnessFile };
