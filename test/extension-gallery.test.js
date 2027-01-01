const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { gallerySettings } = require('../src/code-server/code-server-launch');

test('the gallery allows unrelated extensions and pins only managed installed versions', async () => {
  const entries = ['anthropic.claude-code', 'worktabs.worktabs-helper', 'custom.import', 'configured.tool', 'unrelated.tool']
    .map((id) => ({ identifier: { id }, version: '1.2.3' }));
  const files = { join: path.join, read: async () => JSON.stringify(entries) };
  const allowed = await gallerySettings(files, '/extensions', [
    { id: 'custom.import', version: '1.2.3' }, 'Configured.Tool', 'worktabs.worktabs-helper-1.2.3.vsix',
  ]);
  assert.equal(allowed['*'], true);
  assert.deepEqual(allowed['anthropic.claude-code'], ['1.2.3']);
  assert.deepEqual(allowed['custom.import'], ['1.2.3']);
  assert.deepEqual(allowed['configured.tool'], ['1.2.3']);
  assert.deepEqual(allowed['worktabs.worktabs-helper'], ['1.2.3']);
  assert.equal(allowed['openai.chatgpt'], false);
  assert.equal(allowed['google.google-antigravity'], false);
  assert.equal(allowed['openai.codex-audio'], false);
  assert.equal(Object.hasOwn(allowed, 'unrelated.tool'), false);
});


test('each launch refreshes managed versions and opting out clears the previous limit', async (t) => {
  const { tempDir } = require('./support');
  const { localFiles, prepareLaunch } = require('../src/code-server/code-server-launch');
  const root = tempDir(t);
  const extensionsDir = path.join(root, 'extensions');
  const userDataDir = path.join(root, 'instance');
  const index = path.join(extensionsDir, 'extensions.json');
  const launch = (gallerySpecs) => prepareLaunch({ files: localFiles, extensionsDir, userDataDir,
    gallerySpecs, prepare: async () => null,
    shareSettings: async ({ managed }) => managed['extensions.allowed'] });
  await localFiles.write(index, JSON.stringify([{ identifier: { id: 'custom.tool' }, version: '1.0.0' }]));
  assert.deepEqual((await launch(() => ['custom.tool']))['custom.tool'], ['1.0.0']);
  await localFiles.write(index, JSON.stringify([{ identifier: { id: 'custom.tool' }, version: '2.0.0' }]));
  assert.deepEqual((await launch(() => ['custom.tool']))['custom.tool'], ['2.0.0']);
  assert.equal(await launch(undefined), undefined);
});


test('held old versions cannot replace the active gallery allowance during an update probe', async (t) => {
  const fs = require('fs');
  const { tempDir } = require('./support');
  const { holdVersions } = require('../src/code-server/obsolete');
  const { localFiles } = require('../src/code-server/code-server-launch');
  const root = tempDir(t);
  const id = 'anthropic.claude-code';
  const old = { identifier: { id }, version: '1.9.0', relativeLocation: `${id}-1.9.0` };
  const current = { identifier: { id }, version: '1.10.0', relativeLocation: `${id}-1.10.0` };
  fs.mkdirSync(path.join(root, old.relativeLocation));
  const index = path.join(root, 'extensions.json');
  await localFiles.write(index, JSON.stringify([current]));
  assert.equal(holdVersions(root, [old]).length, 1);
  assert.deepEqual(JSON.parse(await localFiles.read(index)).map((entry) => entry.version), ['1.10.0', '1.9.0']);
  assert.deepEqual((await gallerySettings(localFiles, root, []))[id], ['1.10.0']);
  await localFiles.write(index, JSON.stringify([old, current]));
  assert.deepEqual((await gallerySettings(localFiles, root, []))[id], ['1.10.0']);
  // A rollback with only the restored version listed must allow that version again.
  await localFiles.write(index, JSON.stringify([old]));
  assert.deepEqual((await gallerySettings(localFiles, root, []))[id], ['1.9.0']);
});
