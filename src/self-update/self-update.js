// Updates of Worktabs itself, offered in a card of the side bar of their own. It finds a newer
// release, downloads and extracts its zip beside the app when asked, and swaps it in once the app
// quits: at once with "Restart now" (after the working tabs finish), or whenever the app quits
// next. Everything that touches the network, the disk, or the window is injected.
const { isPreview } = require('./releases');
const { waitDetail } = require('../code-server/update-wait');
const { t } = require('../i18n');
const { progressReporter } = require('../util');

// While these last, a check does not replace what the card shows.
const BUSY = ['downloading', 'ready', 'waiting'];

/**
 * status: 'none' | 'available' (`canApply`: false when the update must be taken by hand, with
 * `detail` saying why) | 'downloading' | 'ready' (waits for the app to quit) | 'waiting' (for the
 * tabs in `busy`) | 'done' | 'failed'. Each but 'none' has { version, from, notesUrl }.
 * @param {{ currentVersion: string, appPath: string | null, reason?: string,
 *   previewReleases?: boolean, savePreviewReleases?: (enabled: boolean) => void,
 *   find: (options: { previewReleases: boolean, returnToStable: boolean }) => Promise<any>,
 *   stage: (release: any, onProgress: (mb: number, totalMb: number) => void) => Promise<{ staged: string, container: string }>,
 *   swap: (staged: { staged: string, container: string }, version: string, relaunch: boolean) => void,
 *   risks: () => Promise<{ busy: string[], unobserved: string[] }>, quit: () => void,
 *   skipped: () => string, skip: (version: string) => void, lastResult: () => ({ version: string, ok: boolean, error: string, details?: string[] } | null),
 *   changed: () => void, log: (line: string) => void,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number }} deps
 */
function createSelfUpdate({ currentVersion, appPath, reason = '', find, stage, swap, risks, quit, skipped, skip,
  lastResult, changed, log, previewReleases = false, savePreviewReleases = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now }) {
  let state = { status: 'none' };
  let release = null;
  let channelRevision = 0;
  let staged = null;
  // Set by "Restart now": the swap starts the new version. A plain quit only installs it.
  let relaunch = false;
  // Each wait for the tabs, so a canceled one stops.
  let waitRun = 0;
  /** @type {{ run: number, done: Promise<void> } | null} */
  let restarting = null;

  function report(next) {
    state = next;
    changed();
  }

  function base() {
    return { version: release.version, from: currentVersion, notesUrl: release.notesUrl };
  }

  // What the last swap wrote, shown once on the start after it.
  function showLastResult() {
    const result = lastResult();
    if (!result) return;
    log(`swap to ${result.version}: ${result.ok ? 'done' : `failed: ${result.error}`}`);
    // What the swap recorded on the way, which the card leaves out.
    for (const line of result.details || []) log(`swap to ${result.version}: ${line}`);
    const notesUrl = `https://github.com/worktabs/worktabs/releases/tag/v${result.version}`;
    if (result.ok && result.version === currentVersion) {
      report({ status: 'done', version: result.version, from: '', notesUrl });
    } else if (!result.ok) {
      report({ status: 'failed', version: result.version, from: currentVersion, notesUrl, detail: swapError(result.error) });
    }
  }

  function setPreviewReleases(enabled) {
    if (enabled === previewReleases) return;
    // Staging owns a single directory. Let it finish before another update can start.
    if (state.status === 'downloading') throw new Error(t('Another update is in progress.'));
    savePreviewReleases(enabled);
    previewReleases = enabled;
    channelRevision++;
    // Switching back also cancels an explicit return, even while a restart waits for tabs.
    if ((!enabled && isPreview(state.version)) || release?.returnToStable) {
      waitRun++;
      relaunch = false;
      staged = null;
      release = null;
      report({ status: 'none' });
    }
  }

  // Return the result to Settings. A second dialog would queue behind the open one.
  async function check({ manual = false, returnToStable = false } = {}) {
    if (returnToStable && (!manual || previewReleases || !isPreview(currentVersion))) return;
    const revision = channelRevision;
    if (BUSY.includes(state.status)) return { message: t('Another update is in progress.') };
    let found;
    try {
      found = await find({ previewReleases, returnToStable });
    } catch (error) {
      log(`check failed: ${error.message}`);
      if (manual) return { error: t('Could not check for a new version of Worktabs: {error}', { error: error.message }) };
      return;
    }
    if (BUSY.includes(state.status)) return { message: t('Another update is in progress.') };
    if (revision !== channelRevision) return;
    log(`check: ${found ? `${currentVersion} -> ${found.version}` : 'up to date'}`);
    if (!found || (!manual && found.version === skipped())) {
      // Keep a requested return visible across scheduled checks with no newer stable release.
      if (!manual && state.returnToStable) return;
      if (state.status === 'available' || state.returnToStable) report({ status: 'none' });
      if (returnToStable) return { message: t('No stable release is available for this device.') };
      if (manual) return { message: t('Worktabs {version} is the newest version.', { version: currentVersion }) };
      return;
    }
    release = returnToStable ? { ...found, returnToStable } : found;
    if (returnToStable) {
      report({ status: 'available', ...base(), returnToStable: true, canApply: Boolean(appPath), detail: reason });
    } else if (state.status === 'failed' && !state.returnToStable && state.version === found.version) {
      // The swap of this version failed at the last quit. The card keeps saying so and can retry.
      report({ ...state, canApply: Boolean(appPath) });
    } else {
      report({ status: 'available', ...base(), canApply: Boolean(appPath), detail: appPath ? '' : reason });
    }
    if (manual) return { offered: true, message: t('Worktabs {version} is available', { version: found.version }) };
  }

  async function start(confirmedStable = '') {
    // A click on an older card must never confirm a different installation.
    if (confirmedStable !== (state.returnToStable ? state.version : '')) return;
    if (!release || !appPath || !['available', 'failed'].includes(state.status)) return;
    // Checking the zip and extracting it follow the download and report nothing.
    const progress = progressReporter((size, fraction) => report({ status: 'downloading', ...base(), detail: size, progress: fraction }),
      { now, finished: () => report({ status: 'downloading', ...base(), detail: '' }) });
    report({ status: 'downloading', ...base(), detail: '' });
    try {
      staged = await stage(release, progress);
      log(`staged ${release.version} at ${staged.staged}`);
      report({ status: 'ready', ...base() });
    } catch (error) {
      log(`staging failed: ${error.message}`);
      staged = null;
      const retry = confirmedStable ? { returnToStable: true, canApply: true } : {};
      report({ status: 'failed', ...base(), ...retry, detail: error.message });
    }
  }

  // Quits once no tab would lose work, and starts the new version after the swap. "Restart now"
  // in the side bar and in Settings share one run: a second request while the tabs are checked
  // waits for that run instead of starting another.
  function restart() {
    if (restarting && restarting.run === waitRun) return restarting.done;
    if (state.status !== 'ready') return Promise.resolve();
    const run = ++waitRun;
    const done = waitForTabs(run).finally(() => {
      if (restarting?.run === run) restarting = null;
    });
    restarting = { run, done };
    return done;
  }

  async function waitForTabs(run) {
    for (;;) {
      const { busy, unobserved } = await risks();
      if (run !== waitRun) return;
      if (!busy.length) break;
      const detail = waitDetail(busy, unobserved, t('Wait for work to finish and save changes before restarting.'));
      report({ status: 'waiting', ...base(), busy, detail });
      await sleep(3000);
      if (run !== waitRun) return;
    }
    report({ status: 'ready', ...base() });
    relaunch = true;
    quit();
  }

  // The window stayed open after "Restart now" (quitting was canceled): a later quit only installs.
  function quitCanceled() {
    relaunch = false;
  }

  function cancel() {
    if (state.status !== 'waiting') return;
    waitRun++;
    report({ status: 'ready', ...base() });
  }

  // Installation on quit is already armed. Acknowledge that choice and
  // invalidate a restart that is still checking the tabs.
  function installOnQuit() {
    if (state.status !== 'ready') return;
    waitRun++;
    report({ ...state, deferred: true });
  }

  function skipVersion() {
    if (state.status !== 'available') return;
    skip(release.version);
    report({ status: 'none' });
  }

  function dismiss() {
    if (['available', 'done', 'failed'].includes(state.status)) report({ status: 'none' });
  }

  // From the app's will-quit: an update made ready is swapped in after the app exits.
  function onQuit() {
    if (!staged || !['ready', 'waiting'].includes(state.status)) return;
    log(`swapping in ${release.version}${relaunch ? ' and restarting' : ''}`);
    try { swap(staged, release.version, relaunch); }
    catch (error) { log(`swap failed to start: ${error.message}`); }
  }

  return {
    get state() { return state; },
    showLastResult, setPreviewReleases, check, start, restart, quitCanceled, cancel, installOnQuit, skipVersion, dismiss, onQuit,
  };
}

// The words for what the swap reported: the shell script on macOS reports a step.
function swapError(error) {
  if (error === 'wait') return t('Worktabs did not quit in time. The previous version stays.');
  if (error === 'move') return t('Worktabs could not be replaced. The previous version stays.');
  // The system's message ends a sentence of its own ("... is denied." or "...されました。").
  return t('{error}. The previous version stays.', { error: (error || t('Unknown error')).replace(/[.。]\s*$/, '') });
}

module.exports = { createSelfUpdate };
