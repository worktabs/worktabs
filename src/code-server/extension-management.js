// Selection, staging, and update ownership are independent of native dialogs and Electron.
const crypto = require('crypto');
const semver = require('semver');
const { t } = require('../i18n');
const { AGENTS, agentFor, isAgentExtension, UNSUPPORTED_EXTENSIONS } = require('../agents/agents');
const imports = require('./extension-imports');
const obsolete = require('./obsolete');
const { mapLimit, progressReporter } = require('../util');
const { oldEnough, releaseAgeDays } = require('./release-age');
const { sanitizedError } = require('./code-server-launch');

const { createExtensionInventory, PROTECTED_IDS, EXTENSION_ID } = require('./extension-inventory');
// How long installing an agent waits for another update to end (one that waits for busy tabs can take long).
const IDLE_WAIT = 30 * 60 * 1000;

/**
 * @param {{ openVsx?: ReturnType<typeof import('./open-vsx').createOpenVsx> | null, now?: () => number,
 *   sleep?: (ms: number) => Promise<any>, [key: string]: any }} options
 */
function createExtensionManagement({ config, extensionImports, updateCoordinator, getServers,
  wslServers = new Map(), helperExtensions, vscodeVersion, probeInstance, afterRepair = async () => {}, refreshResolvedExtensions, setUpdate, startUpdate,
  checkError = () => '', log = (_line) => {}, changed = () => {}, openVsx = null, platform = process.platform, newKey = crypto.randomUUID,
  schedule = (fn) => setTimeout(fn, 0), now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), localTarget = imports.localTarget,
  discoverDesktop = imports.discoverDesktop, localExtensions = imports.workingExtensions,
  validateBatch = imports.validateBatch, readVsix = imports.readVsix, applyImportBatch = imports.applyImportBatch }) {
  const extensionCandidates = new Map();
  // A missing entry means not checked, null means no compatible release.
  const releasesByTarget = new Map();
  // Why a configured gallery extension is not installed, by target and ID, for Settings: left out
  // by galleryInstallSpec, or its lookup or install failed (#400). Kept in memory only.
  // A failure in WSL also names the distributions it failed in: the others of the same target may
  // have it.
  /** @type {Map<string, Map<string, { reason: 'held', days: number, version: string, published: string, eligibleAt: number | null } | { reason: 'unavailable', vscode: string } | { reason: 'failed', version: string | null, error: string, distros?: string[] }>>} */
  const missingByTarget = new Map();
  // The newest compatible release of an extension taken from Open VSX that the last check found
  // still waiting for its minimum age, by target and ID, for Settings to offer this once (#414).
  /** @type {Map<string, Map<string, import('./open-vsx').Waiting>>} */
  const waitingByTarget = new Map();
  // Failures recorded, and how many of them the side bar's card was closed after.
  let failures = 0;
  let dismissedFailures = 0;
  const { extensionState, extensionSpecs, offered, leftOutIds, configuredIds, packMembers, bundledIds, galleryAgent, canRepair } =
    createExtensionInventory({ config, extensionImports, updateCoordinator, getServers, wslServers, helperExtensions, vscodeVersion,
      checkError, platform, localTarget, discoverDesktop, localExtensions, rememberCandidate, extensionCandidates, releasesByTarget, missingByTarget, waitingByTarget });
  // Snapshots that no record keeps: those replaced twice, and those of a batch that failed. Only
  // while no batch stages or applies, as a staged snapshot has no record yet.
  function pruneSnapshots() {
    if (updateCoordinator.busy) return;
    const removed = extensionImports.prune();
    if (removed.length) log(`removed ${removed.length} unused snapshot(s)`);
  }

  function assertIdle() {
    if (!getServers() || updateCoordinator.busy) throw new Error(t('Another update is in progress.'));
  }

  // What a batch for `target` replaces: on this computer, the active extensions; for a Linux
  // target, the prepared snapshots.
  function installedFor(target) {
    return target === localTarget() ? localExtensions(config.resolvedExtensionsDir) : extensionImports.records(target).map((record) => ({ id: record.id, version: record.version }));
  }

  // The snapshots that `ids` replace: their records, or on this computer the installed versions
  // that no record keeps, staged now. A first install has none.
  async function stagePrevious(ids, installed, target) {
    const previous = [];
    for (const id of ids) {
      const recorded = extensionImports.records(target).find((entry) => entry.id === id);
      if (recorded) { await extensionImports.package(recorded); previous.push(recorded); continue; }
      const old = installed.find((entry) => entry.id === id);
      if (target === localTarget() && old) {
        // Pack the working files before installation, even for the first gallery upgrade.
        const source = galleryAgent(old) ? { kind: 'openvsx', location: '', root: null } : undefined;
        previous.push(await extensionImports.stage(source ? { ...old, snapshotSource: source } : old, target));
      }
    }
    return previous;
  }

  function rememberCandidate(item) {
    const key = newKey();
    extensionCandidates.set(key, item);
    return { key, id: item.id, name: item.name, version: item.version, targetPlatform: item.targetPlatform, source: item.kind === 'vsix' ? t('VSIX file') : t('VS Code'), location: item.location };
  }

  function importItems(records, installed, target) {
    return records.map((record) => ({ kind: 'import', id: record.id, name: record.name,
      from: installed.find((item) => item.id === record.id)?.version || '', to: record.version, target }));
  }

  async function queueExtensionImports(keys, target = localTarget(), followUp = []) {
    assertIdle();
    if (!Array.isArray(keys) || keys.length > 100) throw new Error(t('Invalid extension selection.'));
    const candidates = keys.map((key) => {
      const item = extensionCandidates.get(key);
      if (!item) throw new Error(t('Refresh the extension list before importing.'));
      return item;
    });
    const installed = installedFor(target);
    const vscode = vscodeVersion();
    validateBatch(candidates, { target, vscode, installed, protectedIds: PROTECTED_IDS });
    const records = [];
    let previous;
    const run = await updateCoordinator.stage(async () => {
      for (const item of candidates) records.push(await extensionImports.stage(item, target));
      previous = await stagePrevious(candidates.map((item) => item.id), installed, target);
      return importItems(records, installed, target);
    }, t('Preparing extension imports')).catch((error) => {
      pruneSnapshots();
      throw error;
    });
    schedule(() => applyExtensionImports(run, async () => ({ records, previous }), target, followUp));
    return { queued: true };
  }

  // The newest Open VSX releases of `ids` for `target`, each after the members of its extension
  // pack. A member comes at the pack's version when Open VSX has that release (Codex and Codex
  // Audio share their versions), else at its newest release, so that installing the pack does
  // not fetch a member of another version from the gallery. Each release is the newest one past
  // the minimum release age of the extension (release-age.js), or for a member, of its pack.
  // `early` is the one extension Settings installs without waiting (installEarly): it and its
  // members skip the age, this call only.
  async function resolveReleases(ids, target, vscode, early = '') {
    const releases = [];
    const add = (item) => { if (!releases.some((entry) => entry.id === item.id)) releases.push(item); };
    for (const id of ids) {
      const days = id === early ? 0 : releaseAgeDays(config, id);
      const main = await openVsx.latestRelease(id, target, vscode, days);
      if (!main) {
        throw new Error(days > 0
          ? t('Open VSX has no release of {id} for {target} that runs on VS Code {version} and is at least {days} days old (minimumReleaseAge).', { id, target, version: vscode, days })
          : t('Open VSX has no release of {id} for {target} that runs on VS Code {version}.', { id, target, version: vscode }));
      }
      for (const member of main.bundled) {
        if (UNSUPPORTED_EXTENSIONS.includes(member.toLowerCase())) continue;
        if (releases.some((entry) => entry.id === member)) continue;
        // Members wait as long as their pack. One can be published at the pack's version later
        // than the pack, so its own time must pass too, else an older member is taken.
        const same = await openVsx.releaseOf(member, main.version, target);
        const match = (same && oldEnough(same.published, days, now()) ? same : null) || await openVsx.latestRelease(member, target, vscode, days);
        if (!match) throw new Error(t('Open VSX has no release of {id}, which {name} includes.', { id: member, name: main.name }));
        add(match);
      }
      add({ ...main, bundled: main.bundled.filter((member) => !UNSUPPORTED_EXTENSIONS.includes(member.toLowerCase())) });
    }
    return releases;
  }

  // Takes the newest releases of `ids` from Open VSX as snapshots, with the members of their
  // extension packs. A record they replace (an import) becomes the previous version. The releases
  // are looked up before the update begins, so that a missing one is told to the dialog; the
  // downloads run in the update's preparation, where the side bar shows them and tabs keep running.
  // Settings passes one displayed version. The update card pins the entire batch.
  /** @param {string | { id: string, from: string, to: string }[]} [expected] */
  async function useOpenVsx(ids, target = localTarget(), followUp = [], expected = '') {
    const first = typeof ids === 'string' ? ids : ids?.[0];
    const offers = typeof expected === 'string' ? (expected ? [{ id: String(first).toLowerCase(), to: expected }] : []) : expected;
    await takeFromOpenVsx(ids, target, followUp, offers);
    return { queued: true };
  }

  // useOpenVsx, resolving { done }: a promise of whether the batch succeeded.
  /** @param {{ id: string, from?: string, to: string }[]} [offers] */
  async function takeFromOpenVsx(ids, target, followUp = [], offers = [], early = '') {
    if (!openVsx) throw new Error(t('Downloading from Open VSX is not available.'));
    const list = typeof ids === 'string' ? [ids] : ids;
    if (!Array.isArray(list) || !list.length || list.length > 20 || list.some((id) => typeof id !== 'string' || !EXTENSION_ID.test(id))) throw new Error(t('Invalid extension selection.'));
    if (!imports.TARGETS.includes(target)) throw new Error(t('Unsupported extension target.'));
    // A pack member comes and goes with its pack (see rollbackExtension).
    const records = extensionImports.records(target);
    const left = leftOutIds(target);
    for (const id of list) {
      if (left.has(id.toLowerCase())) throw new Error(t('The extension changed. Refresh the list and try again.'));
      const pack = packMembers(records).get(id.toLowerCase());
      if (pack) throw new Error(t('{name} comes with {pack}. Take {pack} from Open VSX instead.', { name: id, pack: pack.name }));
    }
    assertIdle();
    const vscode = vscodeVersion();
    let releases, installed;
    // Manual selections and one-time age overrides cannot be replayed as updates.
    const retryableBatch = !early && offers.length && offers.every((item) => item.from)
      ? { items: offers, retryTarget: target, completed: updateCoordinator.state.completed } : null;
    function stale(message) {
      if (retryableBatch) delete retryableBatch.retryTarget;
      return new Error(message);
    }
    const run = await updateCoordinator.stage(async () => {
      releases = await resolveReleases(list.map((id) => id.toLowerCase()), target, vscode, early);
      // A newer release can appear between the check and the click.
      if (offers.some(({ id, to }) => releases.find((item) => item.id === id)?.version !== to)) {
        throw stale(t('The Open VSX release changed. Check for updates again.'));
      }
      installed = installedFor(target);
      // A stale update card must not take ownership of an intervening desktop or VSIX import.
      for (const { id, from } of offers) {
        if (!from) continue;
        const record = records.find((item) => item.id === id);
        const current = installed.find((item) => item.id === id);
        const tracked = record ? record.source.kind === 'openvsx' : current && galleryAgent(current);
        if (!tracked || (record || current).version !== from) {
          throw stale(t('The extension changed. Refresh the list and try again.'));
        }
      }
      return importItems(releases, installed, target);
    }, t('Preparing the download from Open VSX'), retryableBatch);
    const done = new Promise((resolve, reject) => schedule(() => applyExtensionImports(run, (report) => stageReleases(releases, installed, target, vscode, report), target, followUp).then(resolve, reject)));
    return { done };
  }

  function hasAgent(agent, target = localTarget()) {
    const id = AGENTS[agent].extension.toLowerCase();
    return extensionImports.records(target).some((record) => record.id === id) ||
      (target === localTarget() && localExtensions(config.resolvedExtensionsDir).some((item) => item.id === id));
  }

  const installs = new Map();
  // Tab starts and background setup share the same install. Serialize different agents
  // and targets with the other updates, and recheck the settings after waiting.
  async function ensureAgent(agent, target = localTarget(), { whenIdle = false } = {}) {
    const { extension, label } = AGENTS[agent];
    const key = `${target}/${agent}`;
    if (!config.agents.includes(agent)) return;
    if (!installs.has(key)) {
      if (hasAgent(agent, target)) return;
      const entry = { running: false, promise: null };
      entry.promise = (async () => {
        const deadline = now() + IDLE_WAIT;
        while (updateCoordinator.busy) {
          if (now() > deadline) throw new Error(t('Another update is in progress.'));
          await sleep(2000);
        }
        if (!config.agents.includes(agent) || hasAgent(agent, target)) return;
        entry.running = true;
        log(`taking ${label} from Open VSX for ${target}`);
        const pending = updateCoordinator.state.status === 'available' ? updateCoordinator.state.items : [];
        const { done } = await takeFromOpenVsx([extension.toLowerCase()], target);
        if (!(await done) || !hasAgent(agent, target)) {
          const state = updateCoordinator.state;
          throw new Error(state.status === 'failed' && state.detail ? state.detail : t('{name} could not be installed from Open VSX.', { name: label }));
        }
        if (pending.length && !updateCoordinator.busy) setUpdate({ status: 'available', items: pending });
      })().finally(() => installs.delete(key));
      installs.set(key, entry);
    }
    const entry = installs.get(key);
    // A WSL start can join its Linux preparation, but cannot wait behind another
    // transaction that may itself be waiting for this tab to start.
    if (whenIdle && !entry.running) {
      entry.promise.catch((error) => log(`${label} for ${target} not taken: ${error.message}`));
      return;
    }
    return entry.promise;
  }

  // Downloads and stages `releases`, then checks them as an import batch is checked.
  async function stageReleases(releases, installed, target, vscode, report) {
    const records = [];
    const checked = [];
    for (const item of releases) {
      const onProgress = progressReporter((size, progress) => report({
        status: 'preparing', progress,
        detail: t('Downloading {name} {version} from Open VSX… {progress}', { name: item.name, version: item.version, progress: size }),
      }), { now });
      report({ status: 'preparing', detail: t('Downloading {name} {version} from Open VSX…', { name: item.name, version: item.version }) });
      const staged = await extensionImports.stageChecked(item, target, {
        download: (release, file) => openVsx.download(release, file, { onProgress }),
      });
      records.push(staged.record);
      checked.push(staged.checked);
    }
    validateBatch(checked, { target, vscode, installed, protectedIds: PROTECTED_IDS });
    report({ status: 'preparing', detail: t('Keeping the current versions…') });
    const previous = await stagePrevious(records.map((record) => record.id), installed, target);
    return { records, previous };
  }

  // Whether an update item replaces a version with a newer one, or installs a first one.
  const upgrade = (item) => !item.from || (semver.valid(item.from) && semver.valid(item.to) && semver.gt(item.to, item.from));

  // `prepare(report)` resolves the staged { records, previous }.
  async function applyExtensionImports(run, prepare, target, followUp) {
    const servers = getServers();
    const local = target === localTarget();
    const dir = config.resolvedExtensionsDir;
    // The versions kept on disk for the tabs left running on them (obsolete.js).
    let held = [];
    const succeeded = await updateCoordinator.execute(run, {
      prepare,
      // Only idle distributions can install Linux snapshots during an update.
      shared: local,
      // A batch of one agent's extensions (Codex, with Codex Audio) does not wait for the tabs
      // where that agent has no turn in progress (#62). Only when it updates them: the version
      // those tabs keep running stays listed beside the new one, and code-server runs the newest.
      agent: local && run.items.every(upgrade) ? agentFor(run.items.map((item) => item.id)) : null,
      applying: t('Installing the imported extensions'),
      // applyImportBatch has put the previous versions back, unless that failed too (the cause).
      failure: (error) => error.cause ? error.message : t('{error}. The previous versions stay.', { error: error.message }),
      apply: async ({ records, previous }, report, { deferred = [], settle = async () => {} } = {}) => {
        const left = leftOutIds(target);
        if (records.some((record) => left.has(record.id))) throw new Error(t('The extension changed. Refresh the list and try again.'));
        if (local) {
          const ids = records.map((record) => record.id);
          const before = deferred.length ? obsolete.readEntries(dir).filter((entry) => ids.includes(String(entry?.identifier?.id).toLowerCase())) : [];
          // --force removes an installed version before extracting its replacement. Recheck
          // the active manifests after waiting for tabs. Keep unchanged folders out of both
          // install and failure recovery, but probe and commit the whole source selection.
          const active = localExtensions(dir);
          const changed = [];
          for (const record of records) {
            const current = active.find((item) => item.id === record.id);
            if (current?.version === record.version && current.targetPlatform === record.targetPlatform &&
                await extensionImports.matchesInstalled(current, record)) continue;
            changed.push(record);
          }
          await applyImportBatch({ records: changed, previous,
            install: async (record) => {
              await servers.installExtension(await extensionImports.package(record));
              // Restoring a gallery install from a file makes it look like a VSIX to VS Code.
              // Keep its Open VSX source and verified package for the next check and repair.
              if (previous.includes(record) && record.source.kind === 'openvsx' &&
                  !extensionImports.records(target).some((entry) => entry.id === record.id)) {
                extensionImports.commit(target, [record], []);
              }
            },
            uninstall: (id) => servers.uninstallExtension(id),
            // The probe and the restarted tabs start code-servers, which delete the versions that
            // no extensions.json lists: those the deferred tabs still run.
            installed: async () => { if (before.length) held = obsolete.holdVersions(dir, before); },
            // Going back reinstalls the version held, once the tabs that run it have stopped.
            restoring: async () => {
              await settle();
              if (held.length) obsolete.releaseVersions(dir, held);
              held = [];
            },
            probe: () => probeInstance(ids),
            commit: () => extensionImports.commit(target, records, previous),
          });
        } else {
          extensionImports.commit(target, records, previous);
          // Keep the update open until the installer finishes so pruning and
          // another import cannot replace a package while it is copied.
          for (const manager of wslServers.values()) {
            try {
              await manager.stageSnapshots(target, ({ phase, index, queue }) => {
                if (phase !== 'install' && phase !== 'transfer') return;
                const args = { name: queue[index], distro: manager.distro };
                const detail = phase === 'install' ? t('Installing {name} in {distro}…', args)
                  : t('Copying {name} to {distro}…', args);
                report({ status: 'applying', detail });
              });
            } catch (error) {
              // The snapshot was committed. Normal startup will retry it.
              log(`WSL extension preparation failed: ${error.message}`);
            }
          }
        }
        refreshResolvedExtensions();
        return { status: 'done', detail: target === localTarget() ? '' : t('Linux imports apply when the matching WSL tabs next start.') };
      },
      // Once the deferred tabs have restarted, or the batch went back to the versions they run.
      release: () => { if (held.length) obsolete.releaseVersions(dir, held); },
    });
    // Done, failed, or cancelled: the snapshots replaced twice, or never committed, are not needed.
    pruneSnapshots();
    if (succeeded && followUp.length) {
      // The run's items are display rows (including pack members), never import candidates.
      const completed = [...(run.batch?.completed || []), ...run.items];
      setUpdate({ status: 'available', items: followUp, completed });
      await updateCoordinator.applyOffer(startUpdate);
    }
    return succeeded;
  }

  // Only an explicit comparison in Settings looks up imports from other sources.
  // They never become automatic updates from Open VSX.
  async function openVsxUpdates(target = localTarget(), compare = false) {
    const records = extensionImports.records(target);
    const left = leftOutIds(target);
    const tracked = new Map(records.filter((record) => record.source?.kind === 'openvsx' && !left.has(record.id))
      .map((record) => [record.id, record]));
    const installed = target === localTarget() ? localExtensions(config.resolvedExtensionsDir) : [];
    const locked = new Set(records.map((record) => record.id));
    for (const item of installed) {
      if (!locked.has(item.id) && !left.has(item.id) && galleryAgent(item)) tracked.set(item.id, item);
    }
    const ids = compare ? configuredIds(records) : new Set(tracked.keys());
    for (const member of packMembers([...installed, ...records]).keys()) ids.delete(member);
    for (const id of left) ids.delete(id);
    // The gallery still owns unrelated extensions without snapshots.
    if (compare) {
      for (const { id } of installed) if (!isAgentExtension(id) && !locked.has(id)) ids.delete(id);
    }
    const updates = [];
    const errors = [];
    if (!openVsx || !ids.size) return { updates, errors };
    const vscode = vscodeVersion();
    const versions = releasesByTarget.get(target) || new Map();
    releasesByTarget.set(target, versions);
    const waitingNow = waitingByTarget.get(target) || new Map();
    waitingByTarget.set(target, waitingNow);
    await mapLimit([...ids], 4, async (id) => {
      if (!EXTENSION_ID.test(id) || PROTECTED_IDS.includes(id)) return;
      try {
        let waiting = null;
        const latest = await openVsx.latestRelease(id, target, vscode, releaseAgeDays(config, id), (each) => { waiting = each; });
        versions.set(id, latest?.version || null);
        if (waiting) waitingNow.set(id, waiting);
        else waitingNow.delete(id);
        if (latest?.heldBack) log(`${id} ${latest.heldBack} for ${target} is not ${releaseAgeDays(config, id)} days old yet; ${latest.version} is the newest that is`);
        const record = tracked.get(id);
        if (record && latest && semver.valid(record.version) && semver.gt(latest.version, record.version)) {
          updates.push({ kind: 'openvsx', id, name: record.name, from: record.version, to: latest.version, target });
        }
      } catch (error) {
        versions.delete(id);
        waitingNow.delete(id);
        errors.push(error.message);
      }
    });
    return { updates, errors };
  }

  // What installs a configured gallery extension that is missing (an ID code-server would take
  // at its latest release): `<id>@<version>` at the newest release past its minimum age, so that
  // a first install waits as an update does. Only the extension itself is pinned: code-server
  // installs what it needs and its pack members at their latest releases, as without a minimum
  // age, and skips the ones Open VSX does not have. Null when Open VSX has no compatible release
  // old enough yet, or none at all (logged and kept for Settings; the next start or sync tries
  // again). A failed lookup throws, as code-server's own install from the same gallery would.
  // Anything else, or no minimum, is installed as it is.
  /** @param {string} spec @returns {Promise<string | null>} */
  async function galleryInstallSpec(spec, target = localTarget()) {
    if (typeof spec !== 'string' || !EXTENSION_ID.test(spec)) return spec;
    const id = spec.toLowerCase();
    const days = releaseAgeDays(config, spec);
    if (!openVsx || !(days > 0)) return spec;
    const vscode = vscodeVersion();
    let waiting = null;
    const found = await openVsx.latestRelease(id, target, vscode, days, (each) => { waiting = each; });
    // A release found is not installed yet: a failure stays until the install goes through.
    if (!found) rememberMissing(id, target, waiting ? { reason: 'held', days, ...waiting } : { reason: 'unavailable', vscode });
    else if (missingByTarget.get(target)?.get(id)?.reason !== 'failed') rememberMissing(id, target, null);
    if (found) return `${spec}@${found.version}`;
    if (waiting) log(`${spec} for ${target} not installed: Open VSX has no compatible release ${days} days old yet (minimumReleaseAge)`);
    else log(`${spec} for ${target} not installed: Open VSX has no compatible release of it at any age`);
    return null;
  }

  function rememberMissing(id, target, reason) {
    if (!missingByTarget.has(target)) missingByTarget.set(target, new Map());
    // The side bar lists failures: it is told when one comes or goes.
    const failed = reason?.reason === 'failed' || missingByTarget.get(target).get(id)?.reason === 'failed';
    if (reason) missingByTarget.get(target).set(id, reason);
    else missingByTarget.get(target).delete(id);
    if (failed) changed();
  }

  // An install of `id` for `target` went through (in WSL, in `distro`): Settings no longer says
  // why it is missing, unless it failed in another distribution of the target.
  function galleryInstalled(id, target, distro = null) {
    id = String(id).toLowerCase();
    const missing = missingByTarget.get(target)?.get(id);
    const left = distro && missing?.reason === 'failed' ? (missing.distros || []).filter((each) => each !== distro) : [];
    rememberMissing(id, target, left.length ? { ...missing, distros: left } : null);
  }

  // The lookup or the install of a configured gallery extension failed for `target` (in WSL, in
  // `distro`) (#400). The start goes on without it; Settings and the side bar show the error until
  // it installs. Resolves the error as recorded and logged: without paths or secrets.
  function galleryFailed(id, target, version, error, distro = null) {
    id = String(id).toLowerCase();
    const message = sanitizedError(error?.message ?? error);
    log(`${id} for ${distro ? `${target} (${distro})` : target} not installed: ${message}`);
    failures++;
    const previous = missingByTarget.get(target)?.get(id);
    const distros = [...new Set([...(previous?.reason === 'failed' && previous.distros || []), ...(distro ? [distro] : [])])];
    rememberMissing(id, target, { reason: 'failed', version: version || null, error: message, ...(distros.length ? { distros } : {}) });
    return message;
  }

  // The failures the side bar's card lists, unless it was closed since the last one. An ID no
  // longer in `extensions`, or one a snapshot now installs (an import), is forgotten.
  function failedInstalls() {
    const configured = new Set(config.resolvedExtensions.map((each) => each.toLowerCase()));
    const items = [];
    for (const [target, byId] of missingByTarget) {
      let imported = null;
      for (const [id, missing] of byId) {
        if (missing.reason !== 'failed') continue;
        if (!imported) {
          try { imported = new Set(extensionImports.records(target).map((record) => record.id)); }
          catch { imported = new Set(); }
        }
        if (!configured.has(id) || imported.has(id)) byId.delete(id);
        else items.push({ id, target, local: target === localTarget(), ...(missing.distros ? { distros: missing.distros } : {}) });
      }
    }
    return failures === dismissedFailures ? [] : items;
  }

  function dismissFailedInstalls() {
    dismissedFailures = failures;
    changed();
  }

  // Checks a Settings action on a configured gallery extension that is missing for `reason`, and
  // resolves its lowercase ID and the managers to install it with: this computer's, or the ready
  // WSL distributions of `target`.
  function missingTarget(id, target, reason) {
    if (typeof id !== 'string' || !EXTENSION_ID.test(id)) throw new Error(t('Invalid extension selection.'));
    const local = target === localTarget();
    if (!local && !(platform === 'win32' && ['linux-x64', 'linux-arm64'].includes(target))) throw new Error(t('Unsupported extension target.'));
    id = id.toLowerCase();
    // Only a gallery ID from `extensions` that no snapshot or agent owns, and that is still missing.
    const configured = config.resolvedExtensions.some((each) => each.toLowerCase() === id);
    if (!configured || agentFor([id]) || PROTECTED_IDS.includes(id) || extensionImports.records(target).some((record) => record.id === id) ||
        missingByTarget.get(target)?.get(id)?.reason !== reason || (local && localExtensions(config.resolvedExtensionsDir).some((item) => item.id === id))) {
      throw new Error(t('The extension changed. Refresh the list and try again.'));
    }
    assertIdle();
    // SSH hosts share the map but are not WSL distributions: they take nothing from here.
    const managers = local ? [getServers()] : [...wslServers.values()].filter((manager) => !manager.host && !manager.shuttingDown && manager.ready() && manager.target === target);
    if (!managers.length) throw new Error(t('Open a WSL tab for {target} first, then try again.', { target }));
    return { id, managers };
  }

  function assertNoInstalls(managers) {
    assertIdle();
    if (managers.some((manager) => manager.extensionInstalls)) throw new Error(t('Another update is in progress.'));
  }

  // Settings' "Retry" on an extension whose install failed (#400): installs it again the way a
  // start does, on this computer or in the ready WSL distributions of `target`: in WSL at the
  // version this computer has, else past the minimum release age, so it may turn out held back
  // instead. A new failure is recorded and resolves { error }.
  async function retryExtension(id, target) {
    const checked = missingTarget(id, target, 'failed');
    // In WSL, only the distributions it failed in.
    const recorded = missingByTarget.get(target).get(checked.id);
    const failing = recorded.reason === 'failed' ? recorded.distros : undefined;
    const managers = failing ? checked.managers.filter((manager) => failing.includes(manager.distro)) : checked.managers;
    if (!managers.length) throw new Error(t('Open a WSL tab for {target} first, then try again.', { target: failing.join(', ') }));
    const windows = target === localTarget() ? null : localExtensions(config.resolvedExtensionsDir).find((item) => item.id === checked.id)?.version;
    let spec;
    try {
      spec = windows ? `${checked.id}@${windows}` : await galleryInstallSpec(checked.id, target);
    } catch (error) {
      return { error: galleryFailed(checked.id, target, null, error) };
    }
    if (!spec) return { installed: false };
    assertNoInstalls(managers);
    let failed = null;
    for (const manager of managers) {
      try {
        await manager.installExtension(spec);
        galleryInstalled(checked.id, target, manager.distro);
      } catch (error) {
        failed = galleryFailed(checked.id, target, spec.split('@')[1], error, manager.distro);
      }
    }
    return failed ? { error: failed } : { installed: true };
  }

  // Installs a configured gallery extension that the minimum release age holds back, at the
  // version Settings showed, this once (#396). It goes the way a start installs it once old
  // enough: `<id>@<version>` through the gallery, with what it needs, on this computer or in the
  // ready WSL distributions of `target`. The age is skipped for this call only, and nothing is
  // saved: updates of it then wait as usual. The version must still be the newest compatible one.
  async function installHeldExtension(id, target, version) {
    if (typeof version !== 'string' || !semver.valid(version)) throw new Error(t('Invalid extension selection.'));
    if (!openVsx) throw new Error(t('Downloading from Open VSX is not available.'));
    const checked = missingTarget(id, target, 'held');
    id = checked.id;
    const managers = checked.managers;
    // A newer release, or one old enough by now, makes the shown version stale. The row then
    // shows what this lookup found, so the next try offers the current release.
    let waiting = null;
    const days = releaseAgeDays(config, id);
    const found = await openVsx.latestRelease(id, target, vscodeVersion(), days, (each) => { waiting = each; });
    if ((found ? found.heldBack || found.version : waiting?.version) !== version) {
      rememberMissing(id, target, !found && waiting ? { reason: 'held', days, ...waiting } : null);
      throw new Error(t('The extension changed. Refresh the list and try again.'));
    }
    assertNoInstalls(managers);
    for (const manager of managers) await manager.installExtension(`${id}@${version}`);
    galleryInstalled(id, target);
    return { installed: true };
  }

  // Settings' "Install {version} without waiting" on an extension already taken from Open VSX
  // (#414): the release the last check found waiting, for `target`, this once. It goes the way an
  // update from Open VSX does, with the same compatibility and checksum checks, and its pack
  // members at its version; only the age is skipped, for this extension and this call. Nothing is
  // saved, so the next release waits again. A release newer than the one shown, or a source that
  // is no longer Open VSX (an import from VS Code or a VSIX), makes the selection stale.
  async function installEarly(id, target, version) {
    if (typeof id !== 'string' || !EXTENSION_ID.test(id) || typeof version !== 'string' || !semver.valid(version)) {
      throw new Error(t('Invalid extension selection.'));
    }
    id = id.toLowerCase();
    const record = extensionImports.records(target).find((item) => item.id === id);
    const current = record || (target === localTarget() ? localExtensions(config.resolvedExtensionsDir).find((item) => item.id === id) : null);
    if (waitingByTarget.get(target)?.get(id)?.version !== version || !current || !semver.valid(current.version) || !semver.gt(version, current.version)) {
      throw new Error(t('The extension changed. Refresh the list and try again.'));
    }
    await takeFromOpenVsx([id], target, [], [{ id, from: current.version, to: version }], id);
    return { queued: true };
  }

  // Read the inventory again after waiting for tabs. A stale click must never replace a
  // working extension or switch to a different package.
  function repairSource(id, target, version) {
    if (typeof id !== 'string' || !EXTENSION_ID.test(id) || target !== localTarget()) {
      throw new Error(t('Invalid extension selection.'));
    }
    if (!getServers() || getServers().extensionInstalls) throw new Error(t('Another update is in progress.'));
    let broken;
    const installed = localExtensions(config.resolvedExtensionsDir, (entry) => {
      if (entry.id === id) broken = entry;
    });
    const record = extensionImports.records(target).find((item) => item.id === id);
    if (installed.some((item) => item.id === id) || !canRepair(broken, record) || broken.version !== version) {
      throw new Error(t('The extension changed. Refresh the list and try again.'));
    }
    return record;
  }

  async function repairExtension(id, target, version) {
    assertIdle();
    const record = repairSource(id, target, version);
    const name = record?.name || id;
    const detail = t('Repairing {name} {version}…', { name, version });
    const run = updateCoordinator.begin([{ kind: 'repair', id, name, from: t('Broken'), to: version }], detail);
    schedule(() => updateCoordinator.execute(run, {
      applying: detail,
      failure: (error) => error.message,
      apply: async () => {
        const current = repairSource(id, target, version);
        if (current?.file !== record?.file || current?.sha256 !== record?.sha256) {
          throw new Error(t('The extension changed. Refresh the list and try again.'));
        }
        // Reuse the verified package directly. Staging another import would rotate the
        // previous version and could change the source of a bundled extension.
        const spec = current ? await extensionImports.package(current) : `${id}@${version}`;
        await getServers().installExtension(spec);
        if (!installedFor(target).some((item) => item.id === id && item.version === version)) {
          throw new Error(t('Could not verify {name} {version} after repair.', { name, version }));
        }
        await probeInstance([id]);
        await afterRepair();
        return { status: 'done', detail: t('Repaired {name} {version}.', { name, version }) };
      },
    }));
    return { queued: true };
  }

  // Puts back the previous snapshot of `id`, and of the members of its extension pack that have
  // one, keeping their recorded sources.
  async function rollbackExtension(id, target, expectedVersion = '') {
    const records = extensionImports.records(target);
    const pack = packMembers(records).get(id);
    if (pack) throw new Error(t('{name} comes with {pack}. Restore {pack} instead.', { name: records.find((entry) => entry.id === id)?.name || id, pack: pack.name }));
    const record = records.find((entry) => entry.id === id);
    if (!record?.previous) throw new Error(t('No previous version is available.'));
    if (expectedVersion && record.previous.version !== expectedVersion) throw new Error(t('The extension changed. Refresh the list and try again.'));
    const members = bundledIds(record).filter((member) => !leftOutIds(target).has(member) && records.find((entry) => entry.id === member)?.previous);
    const candidates = [];
    const restoring = [...members, id].map((each) => records.find((entry) => entry.id === each).previous);
    for (const previous of restoring) {
      /** @type {Awaited<ReturnType<typeof readVsix>> & { snapshotSource?: object, bundled?: string[] }} */
      const candidate = await readVsix(await extensionImports.package(previous));
      candidate.snapshotSource = previous.source;
      candidate.bundled = previous.bundled;
      candidates.push(candidate);
    }
    // A different update can finish while these archives are being read.
    const current = extensionImports.records(target);
    for (const previous of restoring) {
      const latest = current.find((entry) => entry.id === previous.id)?.previous;
      if (latest?.file !== previous.file || latest?.sha256 !== previous.sha256) {
        throw new Error(t('The extension changed. Refresh the list and try again.'));
      }
    }
    return queueExtensionImports(candidates.map((candidate) => rememberCandidate(candidate).key), target);
  }

  return { extensionSpecs, galleryInstallSpec, galleryInstalled, galleryFailed, failedInstalls, dismissFailedInstalls, retryExtension, installHeldExtension, installEarly, offered, rememberCandidate, extensionState, queueExtensionImports, useOpenVsx, openVsxUpdates, repairExtension, rollbackExtension, pruneSnapshots, ensureAgent, hasAgent };
}

module.exports = { createExtensionManagement };
