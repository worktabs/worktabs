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

  const refusing = (t, code, times = Infinity) => {
    const target = sync ? fs : fs.promises;
    const name = sync ? 'renameSync' : 'rename';
    const real = target[name];
    let left = times;
    return t.mock.method(target, name, (...args) => {
      if (left-- <= 0) return real(...args);
      const error = Object.assign(new Error('refused'), { code });
      if (!sync) return Promise.reject(error);
      throw error;
    });
  };

  test(`${kind} replacement gets past a file another program holds for a moment`, { skip: process.platform !== 'win32' }, async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'state.json');
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      fs.writeFileSync(file, 'previous');
      const rename = refusing(t, code, 3);
      await write(file, code);
      rename.mock.restore();
      assert.equal(fs.readFileSync(file, 'utf8'), code);
      assert.deepEqual(fs.readdirSync(dir), ['state.json']);
    }
  });

  test(`${kind} replacement keeps what the program holding the file wrote`, { skip: process.platform !== 'win32' }, async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'state.json');
    const refusedOnce = async (meanwhile, expected) => {
      const target = sync ? fs : fs.promises;
      const name = sync ? 'renameSync' : 'rename';
      const real = target[name];
      let refused = false;
      t.mock.method(target, name, (...args) => {
        if (refused) return real(...args);
        refused = true;
        meanwhile();
        const error = Object.assign(new Error('refused'), { code: 'EPERM' });
        if (!sync) return Promise.reject(error);
        throw error;
      });
      if (expected === 'ours') await write(file, 'ours');
      else await assert.rejects(write(file, 'ours'), { message: 'refused' });
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(file, 'utf8'), expected);
      assert.deepEqual(fs.readdirSync(dir), ['state.json']);
    };
    await refusedOnce(() => fs.writeFileSync(file, 'created'), 'created');
    // Each write is told by its size or its time alone: two writes can fall in one step of the clock.
    fs.utimesSync(file, 1, 1);
    await refusedOnce(() => { fs.writeFileSync(file, 'other size'); fs.utimesSync(file, 1, 1); }, 'other size');
    fs.writeFileSync(file, 'same');
    await refusedOnce(() => { fs.writeFileSync(file, 'time'); fs.utimesSync(file, 1, 1); }, 'time');
    const unchecked = () => {
      const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
      if (sync) t.mock.method(fs, 'lstatSync', denied);
      else t.mock.method(fs.promises, 'lstat', async () => denied());
    };
    await refusedOnce(unchecked, 'time');
    await refusedOnce(() => fs.rmSync(file), 'ours');
    fs.rmSync(file);
    await refusedOnce(() => { fs.writeFileSync(file, 'new and unchecked'); unchecked(); }, 'new and unchecked');
  });

  test(`${kind} replacement gives up soon when the file stays held`, async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, 'previous');
    refusing(t, 'EPERM');
    const start = performance.now();
    await assert.rejects(write(file, 'next'), { message: 'refused', code: 'EPERM' });
    assert.ok(performance.now() - start < 5000);
    assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  });

  test(`${kind} replacement does not try again after an error that stays`, async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'state.json');
    // Only Windows refuses a rename because another program holds the file.
    for (const code of ['ENOSPC', 'ENOENT', 'EXDEV', ...(process.platform === 'win32' ? [] : ['EPERM', 'EACCES', 'EBUSY'])]) {
      const rename = refusing(t, code);
      await assert.rejects(write(file, 'next'), { code });
      assert.equal(rename.mock.callCount(), 1);
      rename.mock.restore();
      assert.deepEqual(fs.readdirSync(dir), []);
    }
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
