const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { defaultAppHost, openWithDefaultApp } = require('../helper-extension/default-app');
const ja = require('../helper-extension/l10n/bundle.l10n.ja.json');
const { tempDir } = require('./support');

test('local Windows, WSL, macOS and Linux workspaces support the default app', () => {
  assert.equal(defaultAppHost('win32', {}), 'windows');
  assert.equal(defaultAppHost('linux', { WSL_DISTRO_NAME: 'Ubuntu' }), 'wsl');
  assert.equal(defaultAppHost('linux', { WSL_DISTRO_NAME: 'Ubuntu', SSH_CONNECTION: 'remote' }), undefined);
  assert.equal(defaultAppHost('linux', {}), 'linux');
  assert.equal(defaultAppHost('linux', { SSH_CONNECTION: 'remote' }), undefined);
  assert.equal(defaultAppHost('darwin', {}), 'mac');
  assert.equal(defaultAppHost('darwin', { SSH_CONNECTION: 'remote' }), undefined);
});

function fixture(t) {
  const fsPath = path.join(tempDir(t), "会議 [Q1] & Sam's $plan.pptx");
  fs.writeFileSync(fsPath, '');
  const messages = [];
  const vscode = {
    window: { showErrorMessage: text => messages.push(text) },
    l10n: { t: text => ja[text] },
  };
  return { uri: { scheme: 'file', fsPath }, vscode, messages };
}

for (const host of ['windows', 'wsl']) {
  test(`the default app receives one literal presentation path from ${host}`, async t => {
    const { uri, vscode, messages } = fixture(t);
    const target = host === 'windows' ? uri.fsPath : '\\\\wsl.localhost\\Ubuntu\\home\\' + path.basename(uri.fsPath);
    const calls = [];
    await openWithDefaultApp(vscode, uri, host, async (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: target + '\n' };
    });
    assert.deepEqual(messages, []);
    if (host === 'wsl') {
      assert.deepEqual(calls.shift(), { command: 'wslpath', args: ['-w', uri.fsPath], options: undefined });
    }
    assert.equal(calls.length, 1);
    const [{ command, args, options }] = calls;
    assert.equal(command, 'powershell.exe');
    assert.equal(options.windowsHide, true);
    const script = args.at(-1);
    assert.match(script, /Invoke-Item -LiteralPath/);
    assert.ok(!script.includes(path.basename(uri.fsPath)));
    const [, encoded] = script.match(/FromBase64String\('([^']+)'\)/);
    assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), target);
  });
}

test('macOS opens the presentation path as a single argument', async t => {
  const { uri, vscode, messages } = fixture(t);
  const calls = [];
  await openWithDefaultApp(vscode, uri, 'mac', async (...args) => calls.push(args));
  assert.deepEqual(calls, [['/usr/bin/open', [uri.fsPath]]]);
  assert.deepEqual(messages, []);
});

test('Linux opens the presentation path as a single argument', async t => {
  const { uri, vscode, messages } = fixture(t);
  const calls = [];
  await openWithDefaultApp(vscode, uri, 'linux', async (...args) => calls.push(args));
  assert.deepEqual(calls, [['xdg-open', [uri.fsPath]]]);
  assert.deepEqual(messages, []);
});

test('the command ignores unsupported hosts, non-file resources and directories', async t => {
  const { uri, vscode, messages } = fixture(t);
  let launches = 0;
  const execute = () => { launches++; };
  await openWithDefaultApp(vscode, uri, undefined, execute);
  for (const item of [undefined, { scheme: 'file' }, { ...uri, fsPath: '-a' }, { ...uri, scheme: 'untitled' }, { ...uri, fsPath: path.dirname(uri.fsPath) }]) {
    await openWithDefaultApp(vscode, item, 'windows', execute);
  }
  assert.equal(launches, 0);
  assert.deepEqual(messages, []);
});

test('a failed launch or WSL conversion shows a localized error', async t => {
  const { uri, vscode, messages } = fixture(t);
  for (const host of ['windows', 'wsl', 'mac', 'linux']) {
    await openWithDefaultApp(vscode, uri, host, async () => { throw new Error('unavailable'); });
  }
  assert.deepEqual(messages, Array(4).fill('既定のアプリでファイルを開けませんでした。'));
});
