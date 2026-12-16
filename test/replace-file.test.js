const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { replaceFile, replaceFileSync } = require('../src/replace-file');
const { tempDir } = require('./support');

for (const sync of [true, false]) {
  const kind = sync ? 'synchronous' : 'asynchronous';
  const write = async (file, data) => sync ? replaceFileSync(file, data) : replaceFile(file, data);

  test(`${kind} replacement never removes another writer's temporary file`, async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'state.json');
    const other = path.join(dir, '.worktabs-collision.tmp');
    fs.writeFileSync(file, 'previous');
    fs.writeFileSync(other, 'unrelated');
    const uuid = t.mock.method(crypto, 'randomUUID', () => 'collision');
    await assert.rejects(write(file, 'new'), { code: 'EEXIST' });
    uuid.mock.restore();
    assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
    await write(file, 'new');
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated');
  });

  test(`${kind} replacement recovers from interrupted writes and rename collisions`, async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'state.json');
    const old = '{"name":"previous"}\n';
    await write(file, old);
    const partial = (fd) => {
      fs.writeSync(fd, '{');
      throw new Error('disk full');
    };
    const open = fs.promises.open;
    const failure = sync ? t.mock.method(fs, 'writeFileSync', partial) :
      t.mock.method(fs.promises, 'open', async (...args) => {
        const handle = await open(...args);
        handle.writeFile = async () => partial(handle.fd);
        return handle;
      });
    await assert.rejects(write(file, 'next'), /disk full/);
    failure.mock.restore();
    const unchanged = () => {
      assert.deepEqual(fs.readdirSync(dir), ['state.json']);
      assert.equal(fs.readFileSync(file, 'utf8'), old);
    };
    unchanged();
    const rename = t.mock.method(sync ? fs : fs.promises, sync ? 'renameSync' : 'rename', (from, to) => {
      assert.equal(path.dirname(from), dir);
      assert.equal(to, file);
      assert.equal(fs.readFileSync(from, 'utf8'), 'next');
      throw Object.assign(new Error('busy'), { code: 'EEXIST' });
    });
    await assert.rejects(write(file, 'next'), { code: 'EEXIST' });
    rename.mock.restore();
    unchanged();
    await write(file, 'recovered');
    assert.equal(fs.readFileSync(file, 'utf8'), 'recovered');
  });

  test(`${kind} replacement respects read-only destinations`, async (t) => {
    const file = path.join(tempDir(t), 'state.json');
    fs.writeFileSync(file, 'original');
    fs.chmodSync(file, 0o444);
    try {
      await assert.rejects(write(file, 'updated'));
      assert.equal(fs.readFileSync(file, 'utf8'), 'original');
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  test(`${kind} replacement preserves existing POSIX permissions and ownership`, { skip: process.platform === 'win32' }, async (t) => {
    const file = path.join(tempDir(t), 'state.json');
    await write(file, 'new');
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    fs.chmodSync(file, 0o660);
    const before = fs.statSync(file);
    await write(file, 'changed');
    const after = fs.statSync(file);
    assert.equal(after.mode & 0o777, 0o660);
    assert.equal(after.uid, before.uid);
    assert.equal(after.gid, before.gid);
  });
}
