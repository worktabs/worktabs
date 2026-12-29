// Shared by the desktop downloader, the SSH supervisor and the installer
// invoked with code-server's Node. Only the installer extracts the ZIP.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');

const VERSION = '159.0.8154.112';
const BUILDS = {
  amd64: { platform: 'linux64', size: 131970436, sha256: '698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802' },
  arm64: { platform: 'linux-arm64', size: 130065932, sha256: 'c9133d3f2ab193c266b6b5611e65d30813c8168896e15d00440df4030757bd00' },
};
const ROOT = path.resolve(__dirname, '..', 'browsers');
const BINARY = 'chrome-headless-shell';

function browserRelease(arch) {
  if (!Object.hasOwn(BUILDS, arch)) throw new Error('No headless browser for this SSH architecture');
  return { version: VERSION, ...BUILDS[arch] };
}

function localRelease() {
  return browserRelease(process.arch === 'x64' ? 'amd64' : process.arch);
}

function directory(root, pin) {
  return path.join(root, BINARY + '-' + pin.version + '-' + pin.platform);
}

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

function managedBrowser(root, pin) {
  const dir = directory(root, pin);
  const file = path.join(dir, BINARY);
  if (!executable(file)) return null;
  try {
    return fs.readFileSync(path.join(dir, '.sha256'), 'utf8') === pin.sha256 ? file : null;
  } catch { return null; }
}

function browserPath(search, root = ROOT, pin = localRelease()) {
  for (const dir of search.split(path.delimiter).filter(path.isAbsolute)) {
    for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
      const file = path.join(dir, name);
      if (executable(file)) return file;
    }
  }
  return managedBrowser(root, pin);
}

function browserStatus(search, root = ROOT, pin = localRelease()) {
  return { installed: !!browserPath(search, root, pin), sha256: pin.sha256 };
}

function extract(yauzl, archive, into, prefix) {
  return new Promise((resolve, reject) => {
    yauzl.open(archive, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) return reject(error);
      const fail = err => { zip.close(); reject(err); };
      zip.on('error', fail);
      zip.once('end', () => resolve(undefined));
      zip.on('entry', entry => {
        // yauzl rejects absolute paths and parent components. Only write
        // regular files from this build's top-level directory.
        if (!entry.fileName.startsWith(prefix)) return fail(new Error('Unexpected Chromium archive layout'));
        if (entry.fileName.endsWith('/')) return zip.readEntry();
        const relative = entry.fileName.slice(prefix.length);
        const file = path.join(into, relative);
        zip.openReadStream(entry, (err, stream) => {
          if (err) return fail(err);
          fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).then(() =>
            pipeline(stream, fs.createWriteStream(file, { flags: 'wx', mode: relative === BINARY ? 0o700 : 0o600 })))
            .then(() => zip.readEntry(), fail);
        });
      });
      zip.readEntry();
    });
  });
}

// The caller holds the alias's install lock. Nothing in the staging
// directory is visible to a launcher until the rename.
async function installBrowser(root, pin, input, yauzl) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(root, '.install-'));
  try {
    const archive = path.join(temp, 'browser.zip');
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(input, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > pin.size) throw new Error('Unexpected browser download size');
        hash.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(archive, { mode: 0o600 }));
    if (size !== pin.size || hash.digest('hex') !== pin.sha256) throw new Error('Browser download failed SHA-256 verification');
    if (managedBrowser(root, pin)) return;
    const staged = path.join(temp, 'build');
    await extract(yauzl, archive, staged, BINARY + '-' + pin.platform + '/');
    if (!executable(path.join(staged, BINARY))) throw new Error('Missing Chromium executable in download');
    fs.writeFileSync(path.join(staged, '.sha256'), pin.sha256, { mode: 0o600 });
    const target = directory(root, pin);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) fs.renameSync(target, path.join(temp, 'incomplete'));
    fs.renameSync(staged, target);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const yauzl = require(path.join(path.dirname(process.execPath), 'vscode', 'node_modules', 'yauzl'));
  installBrowser(ROOT, localRelease(), process.stdin, yauzl).catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}

module.exports = { browserRelease, browserStatus, browserPath, installBrowser };
