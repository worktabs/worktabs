const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const AdmZip = require('adm-zip');
const { tempDir } = require('./support');
const { check, executable } = require('../scripts/visualizer-updates');
const pins = require('../src/harness/visualizers.json');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = data => Buffer.from(JSON.stringify(data));
const sha = 'b'.repeat(40);
const version = '10.2.0';

test('stable releases refresh every archive, executable and comparison link', async t => {
  const root = tempDir(t);
  const archives = new Map();
  for (const [platform, { target }] of Object.entries(pins.zoetrope.platforms)) {
    const name = 'zoetrope-' + version + '-' + target;
    if (platform === 'win32-x64') {
      const zip = new AdmZip();
      zip.addFile(name + '/zoe.exe', Buffer.from(target));
      archives.set(name + '.zip', zip.toBuffer());
    } else {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, 'zoe'), target);
      archives.set(name + '.tar.gz', execFileSync('tar', ['-czf', '-', name + '/zoe'], { cwd: root, windowsHide: true }));
    }
  }
  const fixture = async url => {
    if (url === 'https://registry.npmjs.org/rungraph/latest') return json({ version, gitHead: sha });
    if (url.endsWith('/releases/latest')) return json({ tag_name: 'v' + version });
    if (url.includes('/commits/')) return json({ sha });
    if (url === 'https://registry.npmjs.org/rungraph/-/rungraph-' + version + '.tgz') return Buffer.from('npm');
    if (url === 'https://codeload.github.com/Charonyuu/whatsmyagentdoing/tar.gz/' + sha) return Buffer.from('office');
    assert.ok(url.startsWith('https://github.com/furkankly/zoetrope/releases/download/v' + version + '/'));
    return archives.get(path.basename(url));
  };
  const { next, changes } = await check(pins, fixture);
  assert.equal(changes.length, 3);
  for (const [id, pin] of Object.entries(pins)) {
    assert.ok(changes.some(line => line.includes('/compare/' + pin.commit + '...' + sha)));
    assert.equal(next[id].version, version);
    assert.equal(next[id].commit, sha);
  }
  assert.equal(next.rungraph.archive, hash('npm'));
  assert.equal(next.office.archive, hash('office'));
  for (const [platform, entry] of Object.entries(next.zoetrope.platforms)) {
    const suffix = platform === 'win32-x64' ? '.zip' : '.tar.gz';
    assert.equal(entry.archive, hash(archives.get('zoetrope-' + version + '-' + entry.target + suffix)));
    assert.equal(entry.executable, hash(entry.target));
  }
  assert.deepEqual(await check(next, fixture, true), { next, changes: [] });
});

test('ignore older versions, reject moved tags, invalid releases and broken downloads', async () => {
  const current = { office: pins.office };
  const get = tag => async url => {
    if (url.endsWith('/releases/latest')) return json({ tag_name: tag });
    if (url.includes('/commits/')) return json({ sha });
    throw new Error('failed download');
  };
  assert.deepEqual((await check(current, get('v0.0.0'))).changes, []);
  await assert.rejects(check(current, get('v' + pins.office.version)), /Source changed/);
  await assert.rejects(check(current, get('v1.0.0-rc.1')), /Invalid release/);
  await assert.rejects(check(current, get('v' + version)), /failed download/);
  await assert.rejects(check({ rungraph: pins.rungraph }, async () => json({ version })), /gitHead/);
  const zip = new AdmZip();
  zip.addFile('other/zoe.exe', Buffer.from('other'));
  assert.throws(() => executable(zip.toBuffer(), 'expected', true), /Invalid Zoetrope/);
});
