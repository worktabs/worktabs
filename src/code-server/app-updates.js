// code-server and the extensions stay at the versions the app was tested with until the user
// takes an update offered in the side bar: checking for updates, applying them while no tab is
// busy, and the extensions imported by hand (extension-management.js). The running servers, the
// tabs, and the hidden instance that tries new versions out (update-probe.js) are injected.
const fs = require('fs');
const path = require('path');
const { t, listText } = require('../i18n');
const { AGENTS } = require('../agents/agents');
const { UpdateCoordinator } = require('./update-coordinator');
const { applyGalleryUpdate } = require('./update-strategies');
const { createExtensionManagement } = require('./extension-management');
const { idleWaitReason, workingExtensions, localTarget } = require('./extension-imports');
const { ensureCodeServer, removeOldCodeServers } = require('./install');
const { runAt } = require('../commands');
const { progressReporter, sleep } = require('../util');
const { releaseAgeDays } = require('./release-age');

// The onProgress and onExtract of ensureCodeServer. Each hands on report(detail, progress) at most
// once a second, `progress` being the part of the download or of the extracting done (null when
// the download's size is not known).
/** @param {string} version @param {(detail: string, progress: number | null) => void} report */
function codeServerProgress(version, report, now = Date.now) {
  return {
    onProgress: progressReporter((size, progress) => report(t('Downloading code-server {version}… {progress}', { version, progress: size }), progress), { now }),
    onExtract: progressReporter((_size, progress) => report(t('Extracting code-server {version}…', { version }), progress), { now }),
  };
}

// `servers`: the code-server manager of the tabs here (null until it is made). `pause`: stops a
// tab for the switch and shows that it is updating. `probe`: tries the new versions in a hidden
// instance (update-probe.js). `find`: findUpdates (updates.js, which takes Electron's net).
// `openVsx`: the Open VSX client that downloads releases as snapshots (open-vsx.js).
// `conversations(tabId)`: the tab's conversation rows (ConversationStore.conversations).
function createAppUpdates({ config, saveConfig, dataDir, tabs, servers, wslServers, extensionImports,
  pause, start, stopRisks, callHelper, helperExtensions, refreshResolvedExtensions, probe, afterRepair = async () => {}, messageBox,
  changed, log, find, openVsx = null, ensure = ensureCodeServer, removeOld = removeOldCodeServers,
  localExtensions = workingExtensions, target = localTarget, conversations = (_tabId) => [] }) {
  const coordinator = new UpdateCoordinator({
    tabs: () => tabs,
    changed,
    busyError: () => t('Another update is in progress.'),
    startingError: () => t('A tab started during the update check. Try applying again.'),
    waitDetail: (unobserved) => unobserved ? t('Close the tabs where Worktabs cannot see whether Codex is working.') : t('Wait for work to finish and save changes before applying updates.'),
    resumeDetail: () => t('Restarting the tabs…'),
    restartDetail: (names) => t('Updated. These tabs restart once their work finishes: {tabs}', { tabs: listText(names) }),
    settleDetail: (names) => t('Going back to the previous versions once these tabs finish: {tabs}', { tabs: listText(names) }),
    risks: updateRisks,
    pause,
    start,
    sleep,
    log,
  });
  let checkError = '';
  // Native dialogs remain in main.js; extension selection and staging belong to the service.
  const management = createExtensionManagement({
    config, extensionImports, updateCoordinator: coordinator, getServers: servers,
    helperExtensions, localExtensions, localTarget: target, wslServers,
    vscodeVersion: () => JSON.parse(fs.readFileSync(path.join(servers().codeServerDir, 'lib', 'vscode', 'package.json'), 'utf8')).version,
    probeInstance: probe, afterRepair, refreshResolvedExtensions, setUpdate, startUpdate, checkError: () => checkError, log, openVsx,
  });

  function setUpdate(next) {
    coordinator.report(next);
  }

  // This computer, and the Linux targets that have snapshots from Open VSX.
  function openVsxTargets() {
    const linux = ['linux-x64', 'linux-arm64'].filter((each) => each !== target()
      && extensionImports.records(each).some((record) => record.source?.kind === 'openvsx'));
    return [target(), ...linux];
  }

  // `manual`: asked for from the menu, which says so when there is nothing to update.
  async function checkForUpdates({ manual = false, compareTarget = '' } = {}) {
    if (coordinator.busy) return;
    const stateBefore = coordinator.state;
    let items = extensionImports.localUpdates(target());
    checkError = '';
    let errors;
    try {
      const found = await find({
        codeServerVersion: config.codeServerDir ? null : config.codeServerVersion,
        codeServerDir: servers().codeServerDir,
        extensionsDir: config.resolvedExtensionsDir,
        extensions: config.resolvedExtensions,
        lockedExtensions: [
          ...Object.values(AGENTS).flatMap((agent) => [agent.extension.toLowerCase(), ...agent.pack]),
          ...extensionImports.records(target()).map((record) => record.id),
        ],
        runGh: (args) => runAt(null, 'gh', args, 20000),
        releaseAge: (id) => releaseAgeDays(config, id),
      });
      items.push(...found.updates);
      errors = found.errors;
    } catch (error) {
      errors = [error.message];
    }
    // Check Open VSX separately so a failed gallery check cannot hide agent updates.
    const targets = new Set(openVsxTargets());
    if (compareTarget && (compareTarget === target() || ['linux-x64', 'linux-arm64'].includes(compareTarget))) targets.add(compareTarget);
    for (const each of targets) {
      try {
        const fromOpenVsx = await management.openVsxUpdates(each, each === compareTarget);
        items.push(...fromOpenVsx.updates);
        errors.push(...fromOpenVsx.errors);
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (errors.length) {
      for (const error of errors) log(`check failed: ${error}`);
      checkError = t('Could not check app-managed updates: {error}', { error: errors.join('\n') });
    }
    if (coordinator.busy || coordinator.state !== stateBefore) return;
    items = items.filter(management.offered);
    log(`check: ${items.map((i) => `${i.id} ${i.from} -> ${i.to}`).join(', ') || 'up to date'}`);
    if (items.length) setUpdate({ status: 'available', items });
    else {
      if (coordinator.state.status === 'available') setUpdate({ status: 'none' });
      if (manual) messageBox({ type: checkError ? 'error' : 'info', message: checkError || t('No updates found in the configured sources.') });
    }
  }

  // Newer versions of the extensions imported by hand, found without asking any gallery. It also
  // drops what was offered for an agent that `agents` has left out since.
  function checkLocalExtensionUpdates() {
    if (coordinator.busy) return;
    try {
      const local = extensionImports.localUpdates(target());
      const remote = coordinator.state.status === 'available' ? coordinator.state.items.filter((item) => item.kind !== 'import') : [];
      const items = [...local, ...remote].filter(management.offered);
      if (items.length) setUpdate({ status: 'available', items });
      else if (coordinator.state.status === 'available') setUpdate({ status: 'none' });
    } catch (error) { log(`local check failed: ${error.message}`); }
  }

  const applyOfferedUpdate = () => coordinator.applyOffer(startUpdate);

  // Applies the offered updates. The download comes first; the switch waits until no running tab
  // is busy, because the extensions folder is shared: installing a version marks the old one
  // obsolete, and the next code-server that serves a page deletes it, even while another tab
  // still runs it. The new versions are tried in a hidden instance before any tab restarts on
  // them, and put back if it does not come up.
  async function startUpdate() {
    const update = coordinator.state;
    if (coordinator.state.status !== 'available' || coordinator.busy) return;
    // Settings may have disabled an agent since the update was offered.
    const items = update.items.filter(management.offered);
    if (!items.length) { setUpdate({ status: 'none' }); return; }
    const imports = items.filter((item) => item.kind === 'import');
    if (imports.length) {
      const keys = imports.map((item) => management.rememberCandidate(item.candidate).key);
      return management.queueExtensionImports(keys, target(), items.filter((item) => item.kind !== 'import'));
    }
    // Releases from Open VSX go through the same snapshot batch as imports, one target at a time,
    // then the rest follows.
    const fromOpenVsx = items.filter((item) => item.kind === 'openvsx');
    if (fromOpenVsx.length) {
      const next = fromOpenVsx[0].target || target();
      const batch = fromOpenVsx.filter((item) => (item.target || target()) === next);
      return management.useOpenVsx(batch.map((item) => item.id), next, items.filter((item) => !batch.includes(item)), batch);
    }
    const codeServer = items.find((item) => item.kind === 'code-server');
    const extensions = items.filter((item) => item.kind === 'extension');
    const local = servers();
    const previous = { dir: local.codeServerDir, version: config.codeServerVersion, builds: config.codeServerSha256 || {} };
    const run = coordinator.begin(items, t('Installing the new versions…'));
    return coordinator.execute(run, {
      applying: t('Installing the new versions…'),
      failure: (error, phase) => phase === 'prepare'
        ? t('{error}. The previous versions stay.', { error: error.message }) : error.message,
      prepare: async (report) => {
        if (!codeServer) return null;
        report({ status: 'preparing', items, detail: t('Preparing code-server {version}…', { version: codeServer.to }) });
        const dir = await ensure({
          dataDir,
          version: codeServer.to,
          // From the check: the build of this release must match it.
          sha256: codeServer.sha256 || '',
          ...codeServerProgress(codeServer.to, (detail, progress) => report({ status: 'preparing', items, detail, progress })),
        });
        return { dir, version: codeServer.to, builds: codeServer.builds || {} };
      },
      apply: (next, report) => applyGalleryUpdate({
        items, extensions, next, previous, report, log,
        // Pinned with what it needs, past the minimum release age (installGallery in code-server.js).
        install: async (spec) => {
          if (!(await local.installGallery(spec))) throw new Error(t('{spec}, or an extension it needs, is not old enough yet (minimumReleaseAge).', { spec }));
        },
        use: useCodeServer,
        // A new code-server can stop the Codex chat from starting; the gallery extensions cannot.
        probe: () => probe([], { codex: Boolean(next) }),
        commit: () => {
          saveConfig(config, ['codeServerVersion', 'codeServerSha256']);
          removeOld(dataDir, [next.dir, previous.dir]);
        },
        wsl: () => wslServers.values(),
      }),
    });
  }

  // Running Codex tabs whose turns cannot be observed still block the shared extension switch.
  // `agent`: the switch changes only that agent's extensions. A running tab that is busy, but has
  // no turn of that agent in progress, does not hold it up: it is `deferrable`, and goes on with
  // the old versions until it is idle (#62). `busyTabs`: the tabs named in `busy`.
  async function updateRisks({ agent = null } = {}) {
    const busy = [];
    const busyTabs = [];
    const deferrable = [];
    let unobserved = false;
    const codexInstalled = config.agents.includes('codex') || localExtensions(config.resolvedExtensionsDir).some((item) => item.id === 'openai.chatgpt');
    for (const tab of tabs.values()) {
      const running = tab.server === 'running';
      const risks = running ? await stopRisks(tab) : [];
      const codexActive = running && codexInstalled && !tab.codexObserved
        ? ((await callHelper(tab.id, '/codex-active', {}, { result: true }))?.active ?? null)
        : false;
      const reason = idleWaitReason(tab, { risks, codexActive });
      if (!reason) continue;
      if (agent && reason === 'busy' && running && !agentTurn(tab, agent)) {
        deferrable.push(tab);
        continue;
      }
      busy.push(tab.name);
      busyTabs.push(tab);
      if (reason === 'unobserved') unobserved = true;
    }
    return { busy, busyTabs, deferrable, unobserved };
  }

  // Whether a conversation of `agent` works or waits in the tab.
  function agentTurn(tab, agent) {
    return conversations(tab.id).some((conversation) => (conversation.agent || 'claude') === agent
      && (conversation.state === 'working' || conversation.state === 'waiting'));
  }

  // Instances started from now on run this code-server ({ dir, version }).
  function useCodeServer({ dir, version, builds = {} }) {
    servers().codeServerDir = dir;
    config.codeServerVersion = version;
    // WSL downloads the Linux build of this version later, checked against these.
    config.codeServerSha256 = builds;
  }

  function cancelUpdate() {
    coordinator.cancel();
  }

  // The side bar's card goes away once the update is offered, done, or failed.
  function dismissUpdate() {
    if (['available', 'done', 'failed'].includes(coordinator.state.status)) setUpdate({ status: 'none' });
  }

  return {
    coordinator, ...management,
    setUpdate, checkForUpdates, checkLocalExtensionUpdates, applyOfferedUpdate, startUpdate, cancelUpdate, dismissUpdate, updateRisks,
  };
}

module.exports = { codeServerProgress, createAppUpdates };
