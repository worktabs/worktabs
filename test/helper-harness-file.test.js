const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { openHarnessFile } = require('../helper-extension/harness-file');
const { tempDir } = require('./support');

test('the helper opens a text document only in the requested workspace', async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'test');
  fs.writeFileSync(path.join(dir, 'private.md'), 'other');
  const opened = [];
  const vscode = {
    workspace: { workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }], openTextDocument: (uri) => uri },
    Uri: { file: (name) => name }, window: { showTextDocument: (...args) => opened.push(args) },
  };
  await openHarnessFile(vscode, { root, file: 'CLAUDE.md' });
  assert.deepEqual(opened, [[fs.realpathSync(path.join(root, 'CLAUDE.md')), { preview: false }]]);
  await assert.rejects(openHarnessFile(vscode, { root: dir, file: 'CLAUDE.md' }), /Workspace changed/);
  for (const file of ['../private.md', 'a\\b', 'C:/a', '/a', null, 'missing.md']) {
    await assert.rejects(openHarnessFile(vscode, { root, file }));
  }
  fs.symlinkSync(dir, path.join(root, 'outside'), 'junction');
  await assert.rejects(openHarnessFile(vscode, { root, file: 'outside/private.md' }), /Outside workspace/);
  assert.equal(opened.length, 1);
});
