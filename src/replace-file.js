// Replace a complete text file in its own directory. The caller owns formatting,
// ordering, directory creation and retries. Only the exclusive open gives us a
// temporary file to clean up, even when rename itself reports EEXIST.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function temporaryFile(file) {
  return path.join(path.dirname(file), `.worktabs-${crypto.randomUUID()}.tmp`);
}

// Directory write access alone would let rename overwrite a read-only file.
// Leave links and special files alone. Settings resolve their own link first.
function validateTarget(file, stat) {
  if (!stat.isFile() || !(stat.mode & 0o222)) throw new Error(`Cannot replace ${file}`);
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
    fs.renameSync(temp, file);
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
    await fs.promises.rename(temp, file);
  } catch (error) {
    await fs.promises.unlink(temp).catch(() => {});
    throw error;
  }
}

module.exports = { replaceFile, replaceFileSync };
