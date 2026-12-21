const assert = require('node:assert/strict');
const test = require('node:test');
const { advancedShown, checkedAdvancedSettings } = require('../src/window/advanced-settings');

// Folders as a fake disk has them: `folders` exist, `files` are in them.
function disk(folders, files = []) {
  return { folder: (file) => folders.includes(file), exists: (file) => files.includes(file) };
}

test('the Advanced page shows the switches as the app reads them and the folders as written', () => {
  assert.deepEqual(advancedShown({ harnessRecord: true, visualizer: true, pasteFallback: false, restrictExtensionGallery: true, codeServerDir: '', wslCodeServerDir: '', extensionsDir: '' }),
    { harnessRecord: true, visualizer: true, pasteFallback: false, restrictExtensionGallery: true, codeServerDir: '', wslCodeServerDir: '', extensionsDir: '' });
  // main.js starts the viewer only for true; the others count as on when truthy.
  assert.deepEqual(advancedShown({ harnessRecord: 1, visualizer: 'yes', pasteFallback: 'on', restrictExtensionGallery: 0, codeServerDir: 5 }),
    { harnessRecord: true, visualizer: false, pasteFallback: true, restrictExtensionGallery: false, codeServerDir: '', wslCodeServerDir: '', extensionsDir: '' });
});

test('switches are taken only as true or false, and nothing sent changes nothing', () => {
  assert.deepEqual(checkedAdvancedSettings({ harnessRecord: false, visualizer: 'no', pasteFallback: true, restrictExtensionGallery: null, other: true }), { harnessRecord: false, pasteFallback: true });
  for (const input of [undefined, null, 'x', {}]) assert.deepEqual(checkedAdvancedSettings(input), {});
});

test('folders are trimmed, and empty takes the default without a check', () => {
  const none = disk([]);
  assert.deepEqual(checkedAdvancedSettings({ codeServerDir: '  ', wslCodeServerDir: '', extensionsDir: '\t' }, { platform: 'win32', ...none }),
    { codeServerDir: '', wslCodeServerDir: '', extensionsDir: '' });
  assert.deepEqual(checkedAdvancedSettings({ codeServerDir: 7, extensionsDir: ['C:\\x'] }, { platform: 'win32', ...none }), {});
});

test('a code-server folder must exist and hold the node of a release for the platform', () => {
  const win = { platform: 'win32', ...disk(['C:\\cs', 'C:\\empty'], ['C:\\cs\\lib\\node.exe']) };
  assert.deepEqual(checkedAdvancedSettings({ codeServerDir: ' C:\\cs ' }, win), { codeServerDir: 'C:\\cs' });
  assert.throws(() => checkedAdvancedSettings({ codeServerDir: 'C:\\empty' }, win), /has no lib\/node\.exe/);
  assert.throws(() => checkedAdvancedSettings({ codeServerDir: 'C:\\missing' }, win), /full path of a folder that exists/);
  const mac = { platform: 'darwin', ...disk(['/opt/cs'], ['/opt/cs/lib/node']) };
  assert.deepEqual(checkedAdvancedSettings({ codeServerDir: '/opt/cs' }, mac), { codeServerDir: '/opt/cs' });
  assert.throws(() => checkedAdvancedSettings({ codeServerDir: '/opt/other' }, { ...mac, folder: () => true }), /has no lib\/node\./);
});

test('a local folder must be a full path: a drive or a share on Windows, from the root elsewhere', () => {
  const anyFolder = { folder: () => true, exists: () => true };
  for (const value of ['C:\\ext', 'd:/ext', '\\\\server\\share\\ext']) {
    assert.deepEqual(checkedAdvancedSettings({ extensionsDir: value }, { platform: 'win32', ...anyFolder }), { extensionsDir: value }, value);
  }
  for (const value of ['ext', '\\ext', 'C:ext', '.\\ext', 'C:\\ext\nx']) {
    assert.throws(() => checkedAdvancedSettings({ extensionsDir: value }, { platform: 'win32', ...anyFolder }), /extensions folder must be the full path/, value);
  }
  assert.deepEqual(checkedAdvancedSettings({ extensionsDir: '/srv/ext' }, { platform: 'linux', ...anyFolder }), { extensionsDir: '/srv/ext' });
  assert.throws(() => checkedAdvancedSettings({ extensionsDir: 'srv/ext' }, { platform: 'linux', ...anyFolder }), /full path/);
  assert.throws(() => checkedAdvancedSettings({ extensionsDir: '/srv/ext' }, { platform: 'linux', folder: () => false, exists: () => false }), /full path/);
});

test('the WSL code-server folder must be a Linux path, which is not looked for here', () => {
  const none = { platform: 'win32', ...disk([]) };
  assert.deepEqual(checkedAdvancedSettings({ wslCodeServerDir: ' /home/me/cs ' }, none), { wslCodeServerDir: '/home/me/cs' });
  for (const value of ['~/cs', 'C:\\cs', 'home/me', '/home/me\0']) {
    assert.throws(() => checkedAdvancedSettings({ wslCodeServerDir: value }, none), /Linux path that starts with \//, value);
  }
});
