// The script in the Linux build that adds Worktabs to the desktop's menu.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { build, desktopName } = require('../package.json');
const { LINUX_EXE } = require('../src/self-update/target');
const { tempDir } = require('./support');

const source = path.join(__dirname, '..', 'build', 'linux', 'add-to-menu.sh');

test('the menu entry has the name the window reports, and starts the program in this folder', { skip: process.platform !== 'linux' }, (t) => {
  const dir = tempDir(t);
  const app = path.join(dir, 'my $apps 100%');
  const resources = path.join(app, 'resources');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(app, LINUX_EXE), '', { mode: 0o755 });
  fs.writeFileSync(path.join(resources, 'icon.png'), 'icon');
  fs.copyFileSync(source, path.join(resources, 'add-to-menu.sh'));
  const run = (...args) => spawnSync('/bin/sh', [path.join(resources, 'add-to-menu.sh'), ...args], { encoding: 'utf8', env: { ...process.env, XDG_DATA_HOME: path.join(dir, 'data') } });
  assert.equal(run().status, 0);
  // On Wayland the desktop matches the window to the entry by this file name.
  const entry = path.join(dir, 'data', 'applications', desktopName);
  const text = fs.readFileSync(entry, 'utf8');
  assert.ok(text.includes(`\nExec="${dir}/my \\\\$apps 100%%/worktabs"\n`), text);
  assert.ok(text.includes(`\nIcon=${desktopName.replace(/\.desktop$/, '')}\n`));
  assert.equal(run('--remove').status, 0);
  assert.equal(fs.existsSync(entry), false);
});

test('the Linux build names its program as the updater looks for it', () => {
  assert.equal(build.linux.executableName, LINUX_EXE);
});
