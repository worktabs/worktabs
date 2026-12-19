const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('gallery checks skip locked imports while continuing to offer Claude updates', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-updates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lib', 'vscode'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'vscode', 'package.json'), JSON.stringify({ version: '1.141.0' }));
  fs.writeFileSync(path.join(root, 'extensions.json'), JSON.stringify(['openai.chatgpt', 'acme.imported', 'anthropic.claude-code'].map((id) => ({ identifier: { id }, version: '1.0.0', metadata: { targetPlatform: 'win32-x64' } }))));
  const requests = [];
  const context = vm.createContext({ module: { exports: {} }, AbortSignal, require: (id) => {
    if (id === 'electron') return { net: { fetch: async (url) => {
      requests.push(url);
      return { ok: true, json: async () => ({ extensions: [{ version: '2.0.0', engines: { vscode: '^1.90.0' } }] }) };
    } } };
    if (id.startsWith('.')) return require(path.join(__dirname, '..', 'src', 'code-server', id));
    return require(id);
  } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'code-server', 'updates.js'), 'utf8'), context);
  const { updates, errors } = await context.module.exports.findUpdates({ codeServerVersion: null, codeServerDir: root, extensionsDir: root,
    extensions: ['openai.chatgpt', 'acme.imported', 'anthropic.claude-code'], lockedExtensions: ['openai.chatgpt', 'acme.imported'],
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0], /extensionId=anthropic.claude-code/);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'anthropic.claude-code');
  assert.equal(updates[0].to, '2.0.0');
  assert.deepEqual([...errors], []);
});

test('code-server releases come through gh, and a GitHub limit does not hide extension updates', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-updates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lib', 'vscode'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'vscode', 'package.json'), JSON.stringify({ version: '1.141.0' }));
  fs.writeFileSync(path.join(root, 'extensions.json'), JSON.stringify([{ identifier: { id: 'anthropic.claude-code' }, version: '1.0.0', metadata: { targetPlatform: 'win32-x64' } }]));
  const releases = [{ tag_name: 'v4.142.0', draft: false, prerelease: false, assets: [{ name: 'code-server-4.142.0-windows-amd64.tar.gz' }] }];
  const requests = [];
  const limited = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) };
  const context = vm.createContext({ module: { exports: {} }, AbortSignal, require: (id) => {
    if (id === 'electron') return { net: { fetch: async (url) => {
      requests.push(url);
      if (url.startsWith('https://api.github.com/')) return { ok: false, status: 403, headers: { get: (name) => limited[name] ?? null } };
      return { ok: true, json: async () => ({ extensions: [{ version: '2.0.0', engines: { vscode: '^1.90.0' } }] }) };
    } } };
    // The app has release builds for Windows and macOS only; check as on Windows wherever this runs.
    if (id === './install') return { releaseName: (version) => `code-server-${version}-windows-amd64` };
    if (id.startsWith('.')) return require(path.join(__dirname, '..', 'src', 'code-server', id));
    return require(id);
  } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'code-server', 'updates.js'), 'utf8'), context);
  const check =(runGh) => context.module.exports.findUpdates({ codeServerVersion: '4.141.0', codeServerDir: root, extensionsDir: root,
    extensions: ['anthropic.claude-code'], runGh });

  const signedIn = await check(async (args) => {
    assert.deepEqual([...args], ['api', 'repos/coder/code-server/releases?per_page=20']);
    return JSON.stringify(releases);
  });
  assert.deepEqual([...signedIn.updates].map((item) => `${item.id} ${item.from} -> ${item.to}`), ['code-server 4.141.0 -> 4.142.0', 'anthropic.claude-code 1.0.0 -> 2.0.0']);
  assert.deepEqual([...signedIn.errors], []);
  assert.equal(requests.some((url) => url.startsWith('https://api.github.com/')), false);

  const signedOut = await check(async () => { throw new Error('gh: To get started with GitHub CLI, please run: gh auth login'); });
  assert.deepEqual([...signedOut.updates].map((item) => item.id), ['anthropic.claude-code']);
  assert.equal(signedOut.errors.length, 1);
  assert.match(signedOut.errors[0], /GitHub limits requests from this network until .+\. To check sooner, run gh auth login/);
});

test('startup activation follows the active inventory after update and restore', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-activation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [folder, activationEvents] of [['old', ['*']], ['new', ['onStartupFinished']], ['lazy', ['onCommand:test']]]) {
    fs.mkdirSync(path.join(root, folder));
    fs.writeFileSync(path.join(root, folder, 'package.json'), JSON.stringify({ activationEvents }));
  }
  const context = vm.createContext({ module: { exports: {} }, require: (id) => {
    if (id === 'electron') return { net: {} };
    return id.startsWith('.') ? require(path.join(__dirname, '..', 'src', 'code-server', id)) : require(id);
  } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'code-server', 'updates.js'), 'utf8'), context);
  for (const folder of ['old', 'new', 'lazy', 'old']) {
    fs.writeFileSync(path.join(root, 'extensions.json'), JSON.stringify([{ identifier: { id: 'Acme.Extension' }, version: '1.0.0', relativeLocation: folder }]));
    assert.deepEqual([...context.module.exports.startupExtensions(root, ['ACME.EXTENSION'])], folder === 'lazy' ? [] : ['acme.extension']);
  }
  fs.writeFileSync(path.join(root, 'extensions.json'), 'broken');
  assert.deepEqual([...context.module.exports.startupExtensions(root, ['acme.extension'])], []);
});

// updates.js with a fake Electron whose net.fetch answers `answer(url)`, and checks as on Windows.
function updatesWith(answer, requests = []) {
  const context = vm.createContext({ module: { exports: {} }, AbortSignal, require: (id) => {
    if (id === 'electron') return { net: { fetch: async (url) => { requests.push(url); return answer(url); } } };
    if (id === './install') return { releaseName: (version) => `code-server-${version}-windows-amd64` };
    if (id.startsWith('.')) return require(path.join(__dirname, '..', 'src', 'code-server', id));
    return require(id);
  } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'code-server', 'updates.js'), 'utf8'), context);
  return context.module.exports;
}

function codeServerRoot(t, extensions = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-updates-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lib', 'vscode'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'vscode', 'package.json'), JSON.stringify({ version: '1.141.0' }));
  fs.writeFileSync(path.join(root, 'extensions.json'), JSON.stringify(extensions.map((id) => ({ identifier: { id }, version: '1.0.0', metadata: { targetPlatform: 'win32-x64' } }))));
  return root;
}

const NOW = Date.parse('2026-12-19T00:00:00Z');
const daysAgo = (days) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();
const digest = (letter) => `sha256:${letter.repeat(64)}`;
const codeServerRelease = (version, days, sha = 'a') => ({ tag_name: `v${version}`, draft: false, prerelease: false, published_at: daysAgo(days),
  assets: [{ name: `code-server-${version}-linux-amd64.tar.gz`, digest: digest('f'), created_at: daysAgo(days), updated_at: daysAgo(days) },
    { name: `code-server-${version}-amd64.rpm`, digest: digest('9'), created_at: daysAgo(days) },
    { name: `code-server-${version}-windows-amd64.tar.gz`, digest: digest(sha), created_at: daysAgo(days), updated_at: daysAgo(days) }] });

test('code-server is offered at the newest release past its minimum age, with the SHA-256 of its build', async (t) => {
  const root = codeServerRoot(t);
  const releases = [codeServerRelease('4.151.0', 2, 'c'), codeServerRelease('4.150.0', 9, 'b'), codeServerRelease('4.149.1', 10)];
  const { findUpdates } = updatesWith(() => { throw new Error('offline'); });
  const check = (releaseAge) => findUpdates({ codeServerVersion: '4.149.1', codeServerDir: root, extensionsDir: root, extensions: [],
    runGh: async () => JSON.stringify(releases), releaseAge, now: NOW });
  const aged = await check((id) => (id === 'code-server' ? 7 : 0));
  assert.deepEqual(JSON.parse(JSON.stringify(aged.updates)), [{ kind: 'code-server', id: 'code-server', name: 'code-server', from: '4.149.1', to: '4.150.0', sha256: 'b'.repeat(64) }]);
  // An age of 0 takes the latest at once, as before.
  assert.equal((await check(() => 0)).updates[0].to, '4.151.0');
  // A build uploaded again since (a replaced file) is as new as its upload: the release is passed over.
  releases[1].assets[2].updated_at = daysAgo(1);
  assert.deepEqual([...(await check((id) => (id === 'code-server' ? 7 : 0))).updates], []);
  delete releases[1].assets[2].updated_at;
  // With a minimum age, a build without a digest is not offered.
  const digest150 = releases[1].assets[2].digest;
  delete releases[1].assets[2].digest;
  assert.deepEqual([...(await check((id) => (id === 'code-server' ? 7 : 0))).updates], []);
  assert.equal((await check(() => 0)).updates[0].to, '4.151.0');
  releases[1].assets[2].digest = digest150;
  // Nothing old enough and newer than the current version: no offer, and no error.
  const none = await check(() => 30);
  assert.deepEqual([...none.updates], []);
  assert.deepEqual([...none.errors], []);
});

test('gallery extensions are offered at the newest release past their minimum age', async (t) => {
  const root = codeServerRoot(t, ['acme.tool']);
  const versions = [['1.3.0', 1], ['1.2.0', 8], ['1.1.0', 20]].map(([version, days]) => ({ version, timestamp: daysAgo(days), engines: { vscode: '^1.90.0' } }));
  const requests = [];
  const { findUpdates } = updatesWith((url) => ({ ok: true, json: async () => ({ extensions: url.includes('includeAllVersions') ? versions : versions.slice(0, 1) }) }), requests);
  const { updates, errors } = await findUpdates({ codeServerVersion: null, codeServerDir: root, extensionsDir: root, extensions: ['acme.tool'],
    releaseAge: (id) => (id.toLowerCase() === 'acme.tool' ? 7 : 0), now: NOW });
  assert.deepEqual([...updates].map((item) => `${item.id} ${item.from} -> ${item.to}`), ['acme.tool 1.0.0 -> 1.2.0']);
  assert.deepEqual([...errors], []);
  assert.equal(requests.length, 2);
});

test('after a release installed without waiting (#396), only a newer release old enough is offered, never an older one', async (t) => {
  const root = codeServerRoot(t);
  fs.writeFileSync(path.join(root, 'extensions.json'), JSON.stringify([{ identifier: { id: 'acme.tool' }, version: '1.3.0', metadata: { targetPlatform: 'win32-x64' } }]));
  let versions = [];
  const { findUpdates } = updatesWith((url) => ({ ok: true, json: async () => ({ extensions: url.includes('includeAllVersions') ? versions : versions.slice(0, 1) }) }), []);
  const check = async (list) => {
    versions = list.map(([version, days]) => ({ version, timestamp: daysAgo(days), engines: { vscode: '^1.90.0' } }));
    const { updates } = await findUpdates({ codeServerVersion: null, codeServerDir: root, extensionsDir: root, extensions: ['acme.tool'], releaseAge: () => 7, now: NOW });
    return [...updates].map((item) => `${item.from} -> ${item.to}`);
  };
  assert.deepEqual(await check([['1.3.0', 2], ['1.2.0', 8]]), []);
  assert.deepEqual(await check([['1.4.0', 1], ['1.3.0', 3], ['1.2.0', 9]]), []);
  assert.deepEqual(await check([['1.4.0', 8], ['1.3.0', 10]]), ['1.3.0 -> 1.4.0']);
});

test('the SHA-256 of a code-server build is read from its release, through gh first', async () => {
  const release = codeServerRelease('4.139.1', 100, 'd');
  const requests = [];
  const { codeServerSha256 } = updatesWith(() => ({ ok: true, json: async () => release }), requests);
  assert.equal(await codeServerSha256('4.139.1', 'code-server-4.139.1-windows-amd64', async (args) => {
    assert.deepEqual([...args], ['api', 'repos/coder/code-server/releases/tags/v4.139.1']);
    return JSON.stringify(release);
  }), 'd'.repeat(64));
  assert.equal(requests.length, 0);
  // Without gh, GitHub is asked directly; an asset with no digest has no SHA-256.
  assert.equal(await codeServerSha256('4.139.1', 'code-server-4.139.1-linux-amd64', null), 'f'.repeat(64));
  assert.equal(await codeServerSha256('4.139.1', 'code-server-4.139.1-macos-arm64', null), '');
  assert.deepEqual(requests, ['https://api.github.com/repos/coder/code-server/releases/tags/v4.139.1', 'https://api.github.com/repos/coder/code-server/releases/tags/v4.139.1']);
});

test('a code-server build uploaded again after its release is refused until it is the minimum age old', async () => {
  // A new release is not held back: its builds are uploaded before it is published.
  const fresh = codeServerRelease('4.151.0', 1, 'c');
  const build = 'code-server-4.151.0-windows-amd64';
  const lookup = (release, minimumDays) => updatesWith(() => ({ ok: true, json: async () => release })).codeServerSha256('4.151.0', build, null, { minimumDays, now: NOW });
  assert.equal(await lookup(fresh, 7), 'c'.repeat(64));
  const replaced = codeServerRelease('4.151.0', 30, 'c');
  replaced.assets[2].updated_at = daysAgo(2);
  await assert.rejects(lookup(replaced, 7), (error) => error.code === 'BUILD_TOO_NEW' && /uploaded again after its release was published, less than 7 days ago/.test(error.message));
  // Both times count: created long after the release, then updated recently.
  replaced.assets[2].created_at = daysAgo(10);
  await assert.rejects(lookup(replaced, 7), (error) => error.code === 'BUILD_TOO_NEW');
  assert.equal(await lookup(replaced, 1), 'c'.repeat(64));
  assert.equal(await lookup(replaced, 0), 'c'.repeat(64));
});

test('a first or WSL download is checked against the app\'s own SHA-256 first, and goes ahead unchecked when GitHub cannot be asked', async () => {
  const requests = [];
  const offline = updatesWith(() => { throw new Error('getaddrinfo ENOTFOUND api.github.com'); }, requests);
  const logged = [];
  const log = (line) => logged.push(line);
  // The app's own for its tested version needs no request.
  assert.equal(await offline.codeServerBuildSha256('4.139.1', 'code-server-4.139.1-linux-arm64', { minimumDays: 7, log }), '0edb4b60d9c4744b2dd14b0911e3c2e6dd8c6f3c13bd58bda23ae744e59e7df1');
  assert.deepEqual(requests, []);
  // Otherwise GitHub is asked; failing that, the download goes ahead unchecked and the log says so.
  for (const minimumDays of [7, 0]) {
    assert.equal(await offline.codeServerBuildSha256('4.150.0', 'code-server-4.150.0-linux-arm64', { minimumDays, log }), '');
    assert.match(logged.at(-1), /could not read the SHA-256 of code-server-4\.150\.0-linux-arm64 from GitHub; downloading it unchecked: getaddrinfo ENOTFOUND/);
  }
  const online = updatesWith(() => ({ ok: true, json: async () => codeServerRelease('4.150.0', 30, 'b') }));
  assert.equal(await online.codeServerBuildSha256('4.150.0', 'code-server-4.150.0-windows-amd64', { minimumDays: 7, now: NOW }), 'b'.repeat(64));
  // A build replaced recently is still refused.
  const replaced = codeServerRelease('4.150.0', 30, 'b');
  replaced.assets[2].updated_at = daysAgo(2);
  const lookup = updatesWith(() => ({ ok: true, json: async () => replaced }));
  await assert.rejects(lookup.codeServerBuildSha256('4.150.0', 'code-server-4.150.0-windows-amd64', { minimumDays: 7, now: NOW, log }), (error) => error.code === 'BUILD_TOO_NEW');
});
