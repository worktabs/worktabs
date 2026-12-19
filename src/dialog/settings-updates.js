// The updater owns each operation. Opening Settings reads its current state
// once and follows changes without triggering another check or installation.
const settingsCheckEl = /** @type {HTMLButtonElement} */ (document.getElementById('settings-check'));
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
  return async () => {
    const dialog = settingsDialog;
    const result = await action().catch((error) => ({ error: error.message }));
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
    startUpdate: () => extensionAction(() => window.host.extensions.update()),
    cancelUpdate: settingsUpdateHost.cancelUpdate,
    dismissUpdate: settingsUpdateHost.dismissUpdate,
  },
});

extensionBusyListeners.push(settingsExtensionCard.block);

let settingsSnapshot = null;
let checkingApp = false;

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
    settingsCheckEl.disabled = checkingApp || appUpdateBusy();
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
  settingsCheckEl.disabled = false;
  settingsStatusEl.hidden = true;
  checkingApp = false;
  settingsSnapshot = null;
  settingsAppCard.render(null);
  settingsExtensionCard.render(null);
  settingsUpdateHost.updates().catch((error) => ({ error: error.message })).then((state) => {
    // A progress event can overtake the initial reply.
    if (settingsDialog !== dialog || settingsSnapshot) return;
    if (state.error) showAppResult(state.error, true);
    else renderSettingsUpdates(state);
  });
}

settingsCheckEl.addEventListener('click', async () => {
  const dialog = settingsDialog;
  if (!dialog?.canCheckApp || settingsCheckEl.disabled) return;
  checkingApp = true;
  settingsCheckEl.disabled = true;
  showAppResult(t('Checking…'));
  const result = await window.host.settings.checkApp().catch((error) => ({ error: error.message, message: '', offered: false }));
  if (settingsDialog !== dialog) return;
  checkingApp = false;
  settingsCheckEl.disabled = appUpdateBusy();
  showAppResult(result?.error || (result?.offered ? '' : result?.message) || '', Boolean(result?.error));
});

settingsUpdateHost.onUpdates((state) => {
  if (settingsDialog) renderSettingsUpdates(state);
});
