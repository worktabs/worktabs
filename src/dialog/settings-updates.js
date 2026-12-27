// The updater owns each operation. Opening Settings reads its current state
// once and follows changes without triggering another check or installation.
const settingsCheckEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-check'));
const settingsPreviewsEl = /** @type {HTMLInputElement} */ (document.getElementById('settings-previews'));
const settingsStableEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-stable'));
const settingsStatusEl = document.getElementById('settings-update-status');
const settingsUpdateHost = window.host.settings;
const settingsCardOptions = {
  settings: true, t, listText,
  dom: { el: (tag, className, text) => extensionNode(tag, text, className) },
};
function showAppResult(message, error = false) {
  settingsStatusEl.classList.toggle('error', error);
  settingsStatusEl.textContent = message;
  settingsStatusEl.hidden = !message;
}

// Staging errors appear on the card. Failures before a state change (for
// example, saving a skipped version) still need a visible response.
function appAction(action) {
  return async (...args) => {
    const dialog = settingsDialog;
    const result = await action(...args).catch((error) => ({ error: error.message }));
    if (settingsDialog === dialog && result?.error) showAppResult(result.error, true);
  };
}

const settingsAppCard = createAppUpdateCard({
  ...settingsCardOptions, element: document.getElementById('settings-app-update'), host: {
    startAppUpdate: appAction(settingsUpdateHost.startAppUpdate),
    restartAppUpdate: appAction(settingsUpdateHost.restartAppUpdate),
    installOnQuit: appAction(settingsUpdateHost.installOnQuit),
    cancelAppUpdate: appAction(settingsUpdateHost.cancelAppUpdate),
    skipAppUpdate: appAction(settingsUpdateHost.skipAppUpdate),
    dismissAppUpdate: appAction(settingsUpdateHost.dismissAppUpdate),
    openAppReleaseNotes: appAction(settingsUpdateHost.openAppReleaseNotes),
  },
});
const settingsExtensionCard = createUpdateCard({
  ...settingsCardOptions, element: document.getElementById('settings-extension-update'),
  host: {
    platform: window.host.platform,
    startUpdate: () => extensionAction(() => window.host.extensions.update()),
    retryUpdate: () => extensionAction(() => window.host.extensions.retryUpdate()),
    cancelUpdate: settingsUpdateHost.cancelUpdate,
    dismissUpdate: settingsUpdateHost.dismissUpdate,
  },
});

extensionBusyListeners.push(settingsExtensionCard.block);

let settingsSnapshot = null;
let checkingApp = false;
let savingChannel = false;

function updateChannelControls() {
  const busy = checkingApp || savingChannel;
  settingsPreviewsEl.disabled = busy || settingsSnapshot?.appUpdate.status === 'downloading';
  settingsCheckEl.disabled = busy || appUpdateBusy();
  settingsStableEl.disabled = settingsCheckEl.disabled || Boolean(settingsSnapshot?.appUpdate.returnToStable);
  const preview = settingsDialog?.appVersion?.includes('-preview.');
  settingsStableEl.hidden = !preview || settingsPreviewsEl.checked;
  document.getElementById('settings-channel-hint').textContent = preview && settingsPreviewsEl.checked
    ? t('Saved immediately. Turn off to return to stable.') : t('Saved immediately');
}

function appUpdateBusy() {
  return ['downloading', 'ready', 'waiting'].includes(settingsSnapshot?.appUpdate.status);
}

function renderSettingsUpdates(state) {
  const previous = settingsSnapshot;
  settingsSnapshot = state;
  const { appUpdate, update } = state;
  // Keep the other card's focus intact while progress changes.
  if (JSON.stringify(previous?.appUpdate) !== JSON.stringify(appUpdate)) {
    settingsAppCard.render(appUpdate);
    updateChannelControls();
    if (appUpdate.status !== 'none') settingsStatusEl.hidden = true;
  }
  if (JSON.stringify(previous?.update) !== JSON.stringify(update)) {
    settingsExtensionCard.render(update);
    document.getElementById('settings-extensions-tab').classList.toggle('has-update', update.status !== 'none');
    extensionUpdateChanged(update.status, previous?.update.status);
  }
}

function followSettingsUpdates(dialog) {
  settingsCheckEl.hidden = !dialog.canCheckApp;
  const version = dialog.appVersion;
  document.getElementById('settings-version').textContent = !version ? '' : version.includes('-preview.')
    ? t('Preview v{version}', { version }) : t('Stable v{version}', { version });
  document.getElementById('settings-channel').hidden = !dialog.canCheckApp;
  settingsPreviewsEl.checked = dialog.previewReleases === true;
  savingChannel = false;
  settingsStatusEl.hidden = true;
  checkingApp = false;
  settingsSnapshot = null;
  updateChannelControls();
  settingsAppCard.render(null);
  settingsExtensionCard.render(null);
  settingsUpdateHost.updates().catch((error) => ({ error: error.message })).then((state) => {
    // A progress event can overtake the initial reply.
    if (settingsDialog !== dialog || settingsSnapshot) return;
    if (state.error) showAppResult(state.error, true);
    else renderSettingsUpdates(state);
  });
}

settingsPreviewsEl.addEventListener('change', async () => {
  const dialog = settingsDialog;
  if (!dialog?.canCheckApp || settingsPreviewsEl.disabled) return;
  savingChannel = true;
  updateChannelControls();
  showAppResult('');
  const enabled = settingsPreviewsEl.checked;
  const result = await settingsUpdateHost.setPreviewReleases(enabled).catch((error) => ({ ok: false, error: error.message }));
  if (settingsDialog !== dialog) return;
  savingChannel = false;
  if (!result?.ok) {
    settingsPreviewsEl.checked = !enabled;
    showAppResult(result?.error || t('Could not save the release channel.'), true);
  }
  updateChannelControls();
});

async function checkWorktabs(action) {
  const dialog = settingsDialog;
  if (!dialog?.canCheckApp || settingsCheckEl.disabled) return;
  checkingApp = true;
  updateChannelControls();
  showAppResult(t('Checking…'));
  const result = await action().catch((error) => ({ error: error.message, message: '', offered: false }));
  if (settingsDialog !== dialog) return;
  checkingApp = false;
  updateChannelControls();
  showAppResult(result?.error || (result?.offered ? '' : result?.message) || '', Boolean(result?.error));
}
settingsCheckEl.addEventListener('click', () => checkWorktabs(settingsUpdateHost.checkApp));
settingsStableEl.addEventListener('click', () => checkWorktabs(settingsUpdateHost.returnToStable));

settingsUpdateHost.onUpdates((state) => {
  if (settingsDialog) renderSettingsUpdates(state);
});
