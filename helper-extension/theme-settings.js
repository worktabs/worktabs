// Use the same User file as the selectors. The backup survives a new
// browser origin, a restart or a failed update. A null means the tab
// inherited that setting and must inherit it again on restoration.
const FAMILY = 'worktabs.colorTheme';
const SCHEME = 'worktabs.colorScheme';
const BACKUP = 'worktabs.themeBackup';
const DARK = 'worktabs.darkTheme';
const LIGHT = 'worktabs.lightTheme';
const AUTO = 'window.autoDetectColorScheme';
const KEYS = ['colorTheme', 'preferredDarkColorTheme', 'preferredLightColorTheme'];

function themeSettings({ read, update }) {
  let queue = Promise.resolve();

  async function write(key, value) {
    if (read(key) !== value) await update(key, value);
  }

  async function select(changes) {
    const family = changes[FAMILY] ?? read(FAMILY) ?? 'vscode';
    const scheme = changes[SCHEME] ?? read(SCHEME) ?? 'system';
    // Any other value, including a family from before v0.26, selects the
    // Worktabs themes. A missing choice takes the first theme of its kind.
    const active = family !== 'vscode';
    const dark = 'Worktabs ' + (changes[DARK] ?? read(DARK) ?? 'Jade');
    const light = 'Worktabs ' + (changes[LIGHT] ?? read(LIGHT) ?? 'Linen');
    const backup = read(BACKUP);
    if (backup !== undefined && !KEYS.every(key => backup?.[key] === null || typeof backup?.[key] === 'string')) {
      throw new Error('Invalid saved color theme settings');
    }
    if (active && !backup) {
      const original = Object.fromEntries(KEYS.map(key => [key, read('workbench.' + key) ?? null]));
      await update(BACKUP, original);
    }

    // The workbench can react to auto detection immediately. Save the
    // previous values before changing it, even on a live family switch.
    for (const key of [FAMILY, SCHEME, DARK, LIGHT, AUTO]) {
      if (Object.hasOwn(changes, key)) await write(key, changes[key]);
    }
    if (active) {
      await write('workbench.preferredDarkColorTheme', dark);
      await write('workbench.preferredLightColorTheme', light);
      if (scheme === 'dark' || scheme === 'light') {
        await write('workbench.colorTheme', scheme === 'dark' ? dark : light);
      }
    } else if (backup) {
      // Restore the active choice last. Keep the backup on any failure.
      for (const key of [...KEYS].reverse()) await write('workbench.' + key, backup[key] ?? undefined);
      await update(BACKUP, undefined);
    }
  }

  // Startup and overlapping Save requests must observe the previous
  // operation's final state, including after a partial failure.
  return (changes = {}) => {
    const task = queue.then(() => select(changes));
    queue = task.catch(() => {});
    return task;
  };
}

module.exports = { themeSettings };
