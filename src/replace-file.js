// Replace a complete text file in its own directory. The caller owns formatting,
// ordering, directory creation and saving again after a failure. Only the exclusive open
// gives us a temporary file to clean up, even when rename itself reports EEXIST.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// Windows refuses the rename while another program holds either file (#769). The waits are short
// because replaceFileSync blocks the app, and Windows rounds each up to whole 15.6 ms timer ticks.
const RENAME_WAITS = process.platform === 'win32' ? [1, 2, 4, 8, 16, 32] : [];
const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);

function temporaryFile(file) {
  return path.join(path.dirname(file), `.worktabs-${crypto.randomUUID()}.tmp`);
}

// Directory write access alone would let rename overwrite a read-only file.
// Leave links and special files alone. Settings resolve their own link first.
function validateTarget(file, stat) {
  if (!stat.isFile() || !(stat.mode & 0o222)) throw new Error(`Cannot replace ${file}`);
}

// What the program holding the file wrote meanwhile must not be lost to ours, so the save then
// fails with the refusal. It also does when the file cannot be checked. `before`: the file as it
// was at the start.
function changed(before, now) {
  return now.mtimeMs !== before?.mtimeMs || now.size !== before.size;
}

function changedSinceSync(before, file) {
  try { return changed(before, fs.lstatSync(file)); } catch (error) { return error.code !== 'ENOENT'; }
}

async function changedSince(before, file) {
  try { return changed(before, await fs.promises.lstat(file)); } catch (error) { return error.code !== 'ENOENT'; }
}

function renameSync(from, to, before) {
  for (const ms of RENAME_WAITS) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      if (!HELD.has(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      if (changedSinceSync(before, to)) throw error;
    }
  }
  fs.renameSync(from, to);
}

async function rename(from, to, before) {
  for (const ms of RENAME_WAITS) {
    try {
      return await fs.promises.rename(from, to);
    } catch (error) {
      if (!HELD.has(error.code)) throw error;
      await delay(ms);
      if (await changedSince(before, to)) throw error;
    }
  }
  await fs.promises.rename(from, to);
}

// Open privately, then restore existing POSIX permissions after the complete
// write. The process umask could otherwise silently narrow the original mode.
function replaceFileSync(file, text) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    validateTarget(file, stat);
    fs.accessSync(file, fs.constants.W_OK);
  }
  const temp = temporaryFile(file);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      if (stat && process.platform !== 'win32') {
        const created = fs.fstatSync(fd);
        if (stat.uid !== created.uid || stat.gid !== created.gid) fs.fchownSync(fd, stat.uid, stat.gid);
        fs.fchmodSync(fd, stat.mode & 0o777);
      }
    } finally {
      fs.closeSync(fd);
    }
    renameSync(temp, file, stat);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

async function replaceFile(file, text) {
  const stat = await fs.promises.lstat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (stat) {
    validateTarget(file, stat);
    await fs.promises.access(file, fs.constants.W_OK);
  }
  const temp = temporaryFile(file);
  const handle = await fs.promises.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text);
      if (stat && process.platform !== 'win32') {
        const created = await handle.stat();
        if (stat.uid !== created.uid || stat.gid !== created.gid) await handle.chown(stat.uid, stat.gid);
        await handle.chmod(stat.mode & 0o777);
      }
    } finally {
      await handle.close();
    }
    await rename(temp, file, stat);
  } catch (error) {
    await fs.promises.unlink(temp).catch(() => {});
    throw error;
  }
}

module.exports = { HELD, replaceFile, replaceFileSync };
