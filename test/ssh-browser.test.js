const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const AdmZip = require('adm-zip');
const { tempDir } = require('./support');
const { browserRelease, browserStatus, installBrowser } = require('../src/wsl/ssh-browser');

function fixture() {
  const zip = new AdmZip();
  zip.addFile('chrome-headless-shell-linux64/chrome-headless-shell', Buffer.from('browser'));
  zip.addFile('chrome-headless-shell-linux64/locales/ja.pak', Buffer.from('strings'));
  const bytes = zip.toBuffer();
  const pin = { ...browserRelease('amd64'), size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  return { bytes, pin };
}

test('pinned browser is verified, published whole and reused until the pin changes', async t => {
  const root = tempDir(t);
  const { bytes, pin } = fixture();
  assert.equal(browserStatus('', root, pin).installed, false);
  await installBrowser(root, pin, Readable.from([bytes]), require('yauzl'));
  assert.equal(browserStatus('', root, pin).installed, true);
  const dir = path.join(root, 'chrome-headless-shell-' + pin.version + '-linux64');
  assert.equal(fs.readFileSync(path.join(dir, 'locales', 'ja.pak'), 'utf8'), 'strings');
  assert.equal(browserStatus('', root, { ...pin, version: '123.0.4.5' }).installed, false);
  const bin = path.join(dir, 'chrome-headless-shell');
  fs.unlinkSync(bin);
  assert.equal(browserStatus('', root, pin).installed, false);
  await installBrowser(root, pin, Readable.from([bytes]), require('yauzl'));
  assert.equal(fs.readFileSync(bin, 'utf8'), 'browser');
});

test('interrupted and wrong downloads never publish a browser or leave a partial archive', async t => {
  const root = tempDir(t);
  const { bytes, pin } = fixture();
  for (const bad of [bytes.subarray(1), Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1)]) {
    await assert.rejects(installBrowser(root, pin, Readable.from([bad]), require('yauzl')), /size|SHA-256/);
    assert.deepEqual(fs.readdirSync(root), []);
  }
});

test('system browsers take priority and a different archive layout is never published', async t => {
  const root = tempDir(t);
  const { bytes, pin } = fixture();
  await installBrowser(root, pin, Readable.from([bytes]), require('yauzl'));
  const file = path.join(root, 'chromium');
  fs.writeFileSync(file, 'system', { mode: 0o700 });
  assert.equal(require('../src/wsl/ssh-browser').browserPath(root, root, pin), file);
  const other = { ...pin, platform: 'linux-arm64', version: '1.0.0.0' };
  await assert.rejects(installBrowser(root, other, Readable.from([bytes]), require('yauzl')), /layout/);
  assert.equal(browserStatus('', root, other).installed, false);
  assert.equal(browserStatus('', root, pin).installed, true);
});

test('a failed first launch can retry and concurrent SSH tabs share one browser transfer', async t => {
  const { WslCodeServerManager } = require('../src/code-server/code-server-wsl');
  const { EventEmitter } = require('node:events');
  const wsl = new EventEmitter();
  const pin = browserRelease('arm64');
  const calls = [];
  const urls = [];
  const progress = [];
  let ready = false;
  let mismatch = true;
  let transfers = 0;
  wsl.request = async ({ op }) => {
    calls.push(op);
    if (op === 'findEditor') return { hostedSupported: true, browserInstaller: true };
    if (op === 'hostedBrowser') return { installed: ready, sha256: mismatch ? 'old' : pin.sha256 };
    return { socket: '/tmp/worktabs-Abc123/0123456789abcdef0123456789abcdef.sock' };
  };
  wsl.execDirect = async (program, args, { input }) => {
    transfers++;
    assert.equal(program, 'flock');
    assert.deepEqual(args, ['-x', '/home/me/.worktabs/ssh/dev/browser-install.lock',
      '/opt/code-server/lib/node', '/home/me/.worktabs/ssh/dev/bin/ssh-browser.js']);
    const chunks = [];
    for await (const chunk of input) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), 'remote archive');
    ready = true;
  };
  const manager = new WslCodeServerManager({
    distro: 'ssh:dev', wsl, hooks: { token: 'test' }, dataDir: tempDir(t), hosted: true, persistent: true,
    browserFetch: async (url) => {
      urls.push(url);
      if (urls.length === 1) return new Response(null, { status: 503 });
      return new Response('remote archive');
    },
    runtime: { pickPort: () => 5123, prepare: () => null, health: () => 200,
      forward: () => ({ started: Promise.resolve(), stop() {} }) },
  });
  manager.home = '/home/me';
  manager.codeServerDir = '/opt/code-server';
  manager.arch = 'arm64';
  const launch = id => manager.launch(id, '/home/me/project', 0, null, new Set(), 'owner', {}, text => progress.push(text));
  await assert.rejects(launch('a'), /update the SSH service/);
  assert.equal(urls.length, 0);
  mismatch = false;
  await assert.rejects(launch('a'), /HTTP 503/);
  assert.equal(calls.includes('start'), false);
  assert.equal(calls.filter(op => op === 'releaseEditor').length, 2);
  await Promise.all([launch('a'), launch('b')]);
  await launch('c');
  assert.equal(calls.filter(op => op === 'start').length, 3);
  assert.equal(transfers, 1);
  const url = `https://storage.googleapis.com/chrome-for-testing-public/${pin.version}/linux-arm64/chrome-headless-shell-linux-arm64.zip`;
  assert.deepEqual(urls, [url, url]);
  assert.ok(progress.some(text => text.includes('Transferring Chromium')));
});
