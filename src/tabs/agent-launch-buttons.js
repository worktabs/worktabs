// VS Code web keeps individual menu choices in the tab origin's profile
// database. Only reverse entries added by Worktabs. A button already hidden
// by the user stays hidden after Show, just like any other custom action.
function editLaunchButtons(raw, marker, show) {
  const commands = ['claude-vscode.editor.openLast', 'chatgpt.openSidebar'];
  try {
    const menus = raw === undefined ? {} : JSON.parse(raw);
    const owned = marker === undefined ? [] : JSON.parse(marker);
    if (!menus || typeof menus !== 'object' || Array.isArray(menus) ||
        !Array.isArray(owned) || !owned.every((id) => commands.includes(id))) return null;
    const current = menus.EditorTitle === undefined ? [] : menus.EditorTitle;
    if (!Array.isArray(current) || !current.every((id) => typeof id === 'string')) return null;
    const added = commands.filter((id) => !current.includes(id));
    const next = show ? current.filter((id) => !owned.includes(id)) : [...current, ...added];
    if (next.length === current.length && (!show || !owned.length)) return null;
    if (next.length) menus.EditorTitle = next;
    else delete menus.EditorTitle;
    return {
      value: JSON.stringify(menus),
      marker: show ? null : JSON.stringify([...new Set([...owned, ...added])]),
    };
  } catch {
    // Leave customizations untouched if the storage format changes.
    return null;
  }
}

// Independent profiles have a separate UI store unless they inherit UI state.
// Match the folder URI that code-server associates with this workbench.
function menuDatabase(href, storage) {
  const base = 'vscode-web-state-db-global';
  const url = new URL(href);
  const folder = url.searchParams.get('folder');
  const workspaces = JSON.parse(storage.getItem('profileAssociations') || '{}').workspaces || {};
  const prefix = `vscode-remote://${url.host}`;
  const workspace = Object.keys(workspaces).find((uri) =>
    uri.startsWith(prefix + '/') && decodeURIComponent(uri.slice(prefix.length)) === folder);
  const id = workspace && workspaces[workspace];
  if (!id || id === '__default__profile__') return base;
  const profiles = JSON.parse(storage.getItem('userDataProfiles') || '[]');
  const profile = profiles.find((item) => item.location?.path?.endsWith('/' + id));
  if (!profile || !/^[\w-]+$/.test(id) || id === 'shared') return null;
  return profile.useDefaultFlags?.globalState ? base : `${base}-${id}`;
}

// Serialized into the workbench only. Wait for the editor to initialize its
// own store and notification channel, including on the very first visit.
async function updateEditorMenu(page, edit, database, show) {
  const { document, location, indexedDB, BroadcastChannel } = page;
  if (location.hostname !== '127.0.0.1' || !document.getElementById('vscode-workbench-web-configuration')) return;
  page.worktabsShowLaunchButtons = show;
  const key = 'menu.hiddenCommands';
  const marker = 'worktabs.hiddenEditorActions';
  for (let i = 0; !document.querySelector('.monaco-workbench'); i++) {
    if (i >= 300) return;
    await new Promise((resolve) => page.setTimeout(resolve, 100));
  }
  // A newer Save may have overtaken a pending startup.
  if (page.worktabsShowLaunchButtons !== show) return;
  const name = database(location.href, page.localStorage);
  if (!name) return;
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    if (page.worktabsShowLaunchButtons !== show || !db.objectStoreNames.contains('ItemTable')) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('ItemTable', 'readwrite');
      const table = tx.objectStore('ItemTable');
      const previous = table.get(key);
      const owned = table.get(marker);
      let change;
      owned.onsuccess = () => {
        change = edit(previous.result, owned.result, show);
        if (!change) return;
        table.put(change.value, key);
        if (change.marker) table.put(change.marker, marker);
        else table.delete(marker);
      };
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve(change);
    }).then((change) => {
      if (!change) return;
      // Match the external-change signal used by other VS Code windows.
      const channel = new BroadcastChannel(name);
      channel.postMessage({ changed: new Map([[key, change.value]]) });
      channel.close();
    });
  } finally {
    db.close();
  }
}

function launchButtonsScript(show) {
  return `(${updateEditorMenu})(globalThis, ${editLaunchButtons}, ${menuDatabase}, ${show === true})`;
}

function applyLaunchButtons(tab, settings) {
  const page = tab.view.webContents;
  if (page.isDestroyed() || !page.getURL().startsWith('http://127.0.0.1:')) return;
  // A reload or a closing tab can destroy the page. Each load reapplies the
  // current preference, including when a suspended workbench resumes.
  page.executeJavaScript(launchButtonsScript(settings?.agentLaunchButtons === 'show')).catch(() => {});
}

module.exports = { menuDatabase, editLaunchButtons, launchButtonsScript, applyLaunchButtons };
