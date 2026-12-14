// Selection, staging, and update ownership are independent of native dialogs and Electron.
const crypto = require('crypto');
const semver = require('semver');
const { t } = require('../i18n');
const { AGENTS, agentFor, isAgentExtension, leftOutExtensions } = require('../agents/agents');
const imports = require('./extension-imports');
const obsolete = require('./obsolete');
const { mapLimit, progressReporter } = require('../util');

const PROTECTED_IDS = ['worktabs.worktabs-helper'];
const EXTENSION_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;
const CODEX = AGENTS.codex.extension.toLowerCase();
// How long installing an agent waits for another update to end (one that waits for busy tabs can take long).
const IDLE_WAIT = 30 * 60 * 1000;

/**
 * @param {{ openVsx?: ReturnType<typeof import('./open-vsx').createOpenVsx> | null, now?: () => number,
 *   sleep?: (ms: number) => Promise<any>, [key: string]: any }} options
 */
function createExtensionManagement({ config, extensionImports, updateCoordinator, getServers,
  helperExtensions, vscodeVersion, probeInstance, afterRepair = async () => {}, refreshResolvedExtensions, setUpdate, startUpdate,
  checkError = () => '', log = (_line) => {}, openVsx = null, platform = process.platform, newKey = crypto.randomUUID,
  schedule = (fn) => setTimeout(fn, 0), now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), localTarget = imports.localTarget,
  discoverDesktop = imports.discoverDesktop, localExtensions = imports.workingExtensions,
  validateBatch = imports.validateBatch, readVsix = imports.readVsix, applyImportBatch = imports.applyImportBatch }) {
  const extensionCandidates = new Map();
  // A missing entry means not checked, null means no compatible release.
  const releasesByTarget = new Map();
  // Staging runs before the update transaction, so its errors reach the dialog, and packing a
  // large folder takes a while. Nothing else may start an import in that gap.
  let staging = false;

  // Snapshots that no record keeps: those replaced twice, and those of a batch that failed. Only
  // while no batch stages or applies, as a staged snapshot has no record yet.
  function pruneSnapshots() {
    if (staging || updateCoordinator.busy) return;
    const removed = extensionImports.prune();
    if (removed.length) log(`removed ${removed.length} unused snapshot(s)`);
  }

  function assertIdle() {
    if (!getServers() || staging || updateCoordinator.busy || ['preparing', 'waiting', 'applying'].includes(updateCoordinator.state.status)) throw new Error(t('Another update is in progress.'));
  }

  // What a batch for `target` replaces: on this computer, the active extensions; for a Linux
  // target, the prepared snapshots.
  function installedFor(target) {
    return target === localTarget() ? localExtensions(config.resolvedExtensionsDir) : extensionImports.records(target).map((record) => ({ id: record.id, version: record.version }));
  }

  // Gallery installs predate snapshots. Older Claude installs can lack source metadata.
  // Codex was never installed from the gallery by default.
  function galleryAgent(item) {
    return isAgentExtension(item.id) && (item.installSource === 'gallery' ||
      (!item.installSource && item.id === AGENTS.claude.extension.toLowerCase()));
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

  // The IDs of the records that the tabs of `target` leave out: those of an agent that `agents`
  // leaves out, with the rest of its extension pack (Codex Audio comes with Codex, from VS Code
  // as a record of its own).
  function leftOutIds(target, records = extensionImports.records(target)) {
    const left = new Set(leftOutExtensions(config.agents));
    for (const record of records) {
      if (left.has(record.id)) for (const member of record.bundled || []) left.add(member);
    }
    return left;
  }

  function extensionSpecs(target = localTarget()) {
    const records = extensionImports.records(target);
    const locked = new Set(records.map((record) => record.id));
    const left = leftOutIds(target, records);
    // Agent extensions and their pack members are installed only as target-specific snapshots.
    const configured = config.resolvedExtensions.filter((id) => !locked.has(id.toLowerCase()) && !agentFor([id]));
    // An installed extension needs only its identity. Verify the archive just before use.
    const snapshots = records.filter((record) => !left.has(record.id)).map((record) => ({
      id: record.id, version: record.version, resolve: () => extensionImports.package(record),
    }));
    return [...configured, ...snapshots, ...helperExtensions()];
  }

  // Whether an update item is for something the tabs run. One the tabs leave out is not offered:
  // applying it would still stop every tab, for a version no tab starts (#61). An item offered
  // before `agents` changed goes at the next check.
  function offered(item) {
    const id = String(item.id || '').toLowerCase();
    if (item.kind === 'import' || item.kind === 'openvsx') return !leftOutIds(item.target || localTarget()).has(id);
    if (item.kind === 'extension') return !leftOutExtensions(config.agents).includes(id);
    return true;
  }

  function rememberCandidate(item) {
    const key = newKey();
    extensionCandidates.set(key, item);
    return { key, id: item.id, name: item.name, version: item.version, targetPlatform: item.targetPlatform, source: item.kind === 'vsix' ? t('VSIX file') : t('VS Code'), location: item.location };
  }

  function configuredIds(records) {
    return new Set([...config.resolvedExtensions.filter((id) => !id.endsWith('.vsix')).map((id) => id.toLowerCase()),
      ...records.map((record) => record.id)]);
  }

  // Match the candidate key as well as the version. Different folders can have the
  // same version for different platforms.
  function desktopOffers(sources, target, vscode) {
    const best = new Map();
    for (const item of sources) {
      if (item.kind !== 'vscode' || item.manifest?.contributes?.localizations?.length ||
          !item.engine || !semver.satisfies(vscode, item.engine, { includePrerelease: true }) ||
          !imports.supportsTarget(item.targetPlatform, target)) continue;
      const before = best.get(item.id);
      if (!before || semver.gt(item.version, before.version) ||
          (item.version === before.version && item.targetPlatform === target)) best.set(item.id, item);
    }
    return best;
  }

  // Desktop imports do not record the members of the Codex pack.
  function bundledIds(record) {
    return record.bundled || (record.id === CODEX ? AGENTS.codex.pack : []);
  }

  function packMembers(records) {
    const members = new Map();
    for (const record of records) {
      for (const id of bundledIds(record)) members.set(id, record);
    }
    return members;
  }

  // A snapshot of an existing installation was packed from a folder too.
  // Only desktop imports have a VS Code extensions root.
  function snapshotSource(snapshot) {
    const source = snapshot?.source;
    return source?.kind === 'vscode' && source.root === null ? 'existing' : source?.kind;
  }

  function extensionState(target = localTarget()) {
    if (extensionCandidates.size > 2000) extensionCandidates.clear();
    const records = extensionImports.records(target);
    const broken = new Map();
    const local = target === localTarget();
    const installed = local ? localExtensions(config.resolvedExtensionsDir, (item) => broken.set(item.id, item)) : [];
    const interrupted = local ? getServers()?.interruptedFolders || [] : [];
    const desktop = discoverDesktop();
    const newerImports = extensionImports.localUpdates(target);
    const sources = [...desktop.filter((item) => !item.error), ...newerImports.map((item) => item.candidate)];
    const unique = [...new Map(sources.map((item) => [item.location, item])).values()];
    // The pane can open before code-server has finished installing.
    let vscode = '';
    let versionError = '';
    try {
      if (getServers() && (unique.length || config.codeServerDir)) vscode = vscodeVersion();
    } catch (error) {
      versionError = error.message;
    }
    const desktopById = vscode ? desktopOffers(unique, target, vscode) : new Map();
    const candidates = unique.map(rememberCandidate);
    const byLocation = new Map(candidates.map((item) => [item.location, item]));
    const allIds = configuredIds(records);
    const packs = packMembers([...installed, ...records]);
    for (const item of installed) if (packs.has(item.id)) allIds.add(item.id);
    for (const id of broken.keys()) allIds.add(id);
    const left = leftOutIds(target);
    const versions = releasesByTarget.get(target);
    const rows = [...allIds].map((id) => {
      const record = records.find((item) => item.id === id);
      const current = installed.find((item) => item.id === id);
      const damaged = !current && broken.has(id);
      const repairable = damaged && canRepair(broken.get(id), record);
      const version = record?.version || current?.version || broken.get(id)?.version || '';
      const pack = packs.get(id);
      const legacyGallery = current ? galleryAgent(current) : broken.get(id)?.source === 'gallery';
      const existing = isAgentExtension(id) && !legacyGallery;
      const active = snapshotSource(record) || (!version ? '' : existing ? 'existing' : 'openvsx');
      const managed = left.has(id) || PROTECTED_IDS.includes(id) || id.startsWith('ms-ceintl.vscode-language-pack-') ||
        current?.manifest?.contributes?.localizations?.length;
      const candidate = desktopById.get(id);
      const desktop = !pack && !managed && candidate ? byLocation.get(candidate.location) : null;
      const gallery = local && !record && !damaged && active === 'openvsx' && !isAgentExtension(id);
      const update = gallery && updateCoordinator.state.status === 'available'
        ? updateCoordinator.state.items.find((item) => item.kind === 'extension' && item.id.toLowerCase() === id) : null;
      const release = left.has(id) ? undefined : gallery ? update?.to || version : versions?.get(id);
      const newer = (offered) => Boolean(semver.valid(offered) && semver.valid(version) && semver.gt(offered, version));
      return {
        id, name: record?.name || current?.name || desktop?.name || id, version, active, prepared: !local,
        location: record?.source.location || '', broken: damaged, repairable,
        pack: pack ? { id: pack.id, name: pack.id === CODEX ? 'Codex' : pack.name || pack.id, version: pack.version } : null,
        previous: pack || left.has(id) ? '' : record?.previous?.version || '',
        previousSource: pack ? '' : snapshotSource(record?.previous) || '',
        desktop, desktopNewer: active === 'vscode' && newer(desktop?.version),
        release, releaseNewer: active === 'openvsx' && newer(release),
        canTake: Boolean(!pack && !managed && !gallery && release && (active !== 'openvsx' || newer(release) || damaged)),
      };
    });
    const codeServerVersion = config.codeServerDir ? t('Custom (VS Code {version})', { version: vscode || '?' }) : config.codeServerVersion;
    const errors = [
      ...(versionError ? [versionError] : []),
      ...interrupted.map((folder) => t('An interrupted install may have left {folder} in the extensions folder.', { folder })),
      ...desktop.filter((item) => item.error).map((item) => item.error),
      ...(checkError() ? [checkError()] : []),
    ];
    return { target, targets: [localTarget(), ...(platform === 'win32' ? ['linux-x64', 'linux-arm64'] : [])], rows, candidates, errors, update: updateCoordinator.state, codeServerVersion };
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
    staging = true;
    try {
      for (const item of candidates) records.push(await extensionImports.stage(item, target));
      previous = await stagePrevious(candidates.map((item) => item.id), installed, target);
    } catch (error) {
      // What was staged before the failure will never have a record.
      staging = false;
      pruneSnapshots();
      throw error;
    } finally {
      staging = false;
    }
    const items = records.map((record) => ({ kind: 'import', id: record.id, name: record.name, from: installed.find((item) => item.id === record.id)?.version || '', to: record.version, target }));
    const run = updateCoordinator.begin(items, t('Preparing extension imports'));
    schedule(() => applyExtensionImports(run, async () => ({ records, previous }), target, followUp));
    return { queued: true };
  }

  // The newest Open VSX releases of `ids` for `target`, each after the members of its extension
  // pack. A member comes at the pack's version when Open VSX has that release (Codex and Codex
  // Audio share their versions), else at its newest release, so that installing the pack does
  // not fetch a member of another version from the gallery.
  async function resolveReleases(ids, target, vscode) {
    const releases = [];
    const add = (item) => { if (!releases.some((entry) => entry.id === item.id)) releases.push(item); };
    for (const id of ids) {
      const main = await openVsx.latestRelease(id, target, vscode);
      if (!main) throw new Error(t('Open VSX has no release of {id} for {target} that runs on VS Code {version}.', { id, target, version: vscode }));
      for (const member of main.bundled) {
        if (releases.some((entry) => entry.id === member)) continue;
        const match = await openVsx.releaseOf(member, main.version, target) || await openVsx.latestRelease(member, target, vscode);
        if (!match) throw new Error(t('Open VSX has no release of {id}, which {name} includes.', { id: member, name: main.name }));
        add(match);
      }
      add(main);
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
  async function takeFromOpenVsx(ids, target, followUp = [], offers = []) {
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
    let releases;
    staging = true;
    try {
      releases = await resolveReleases(list.map((id) => id.toLowerCase()), target, vscode);
      // A newer release can appear between the check and the click.
      if (offers.some(({ id, to }) => releases.find((item) => item.id === id)?.version !== to)) {
        throw new Error(t('The Open VSX release changed. Check for updates again.'));
      }
    } finally {
      staging = false;
    }
    const installed = installedFor(target);
    // A stale update card must not take ownership of an intervening desktop or VSIX import.
    for (const { id, from } of offers) {
      if (!from) continue;
      const record = records.find((item) => item.id === id);
      const current = installed.find((item) => item.id === id);
      const tracked = record ? record.source.kind === 'openvsx' : current && galleryAgent(current);
      if (!tracked || (record || current).version !== from) {
        throw new Error(t('The extension changed. Refresh the list and try again.'));
      }
    }
    const items = releases.map((item) => ({ kind: 'import', id: item.id, name: item.name, from: installed.find((entry) => entry.id === item.id)?.version || '', to: item.version, target }));
    const run = updateCoordinator.begin(items, t('Preparing the download from Open VSX'));
    const done = new Promise((resolve, reject) => schedule(() => applyExtensionImports(run, (report) => stageReleases(releases, installed, target, vscode, report), target, followUp).then(resolve, reject)));
    return { done };
  }

  function hasAgent(agent, target = localTarget()) {
    const id = AGENTS[agent].extension.toLowerCase();
    return extensionImports.records(target).some((record) => record.id === id) ||
      (target === localTarget() && localExtensions(config.resolvedExtensionsDir).some((item) => item.id === id));
  }

  const installs = new Map();
  const otherUpdate = () => staging || updateCoordinator.busy || ['preparing', 'waiting', 'applying'].includes(updateCoordinator.state.status);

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
        while (otherUpdate()) {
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
      // Linux snapshots install when a WSL tab next starts; the running tabs do not use them.
      shared: local,
      // A batch of one agent's extensions (Codex, with Codex Audio) does not wait for the tabs
      // where that agent has no turn in progress (#62). Only when it updates them: the version
      // those tabs keep running stays listed beside the new one, and code-server runs the newest.
      agent: local && run.items.every(upgrade) ? agentFor(run.items.map((item) => item.id)) : null,
      applying: t('Installing the imported extensions'),
      // applyImportBatch has put the previous versions back, unless that failed too (the cause).
      failure: (error) => error.cause ? error.message : t('{error}. The previous versions stay.', { error: error.message }),
      apply: async ({ records, previous }, _report, { deferred = [], settle = async () => {} } = {}) => {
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
          // Linux snapshots are applied before the distribution opens its first tab.
          extensionImports.commit(target, records, previous);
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
      setUpdate({ status: 'available', items: followUp });
      await startUpdate();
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
    await mapLimit([...ids], 4, async (id) => {
      if (!EXTENSION_ID.test(id) || PROTECTED_IDS.includes(id)) return;
      try {
        const latest = await openVsx.latestRelease(id, target, vscode);
        versions.set(id, latest?.version || null);
        const record = tracked.get(id);
        if (record && latest && semver.valid(record.version) && semver.gt(latest.version, record.version)) {
          updates.push({ kind: 'openvsx', id, name: record.name, from: record.version, to: latest.version, target });
        }
      } catch (error) {
        versions.delete(id);
        errors.push(error.message);
      }
    });
    return { updates, errors };
  }

  // A gallery install can be repeated only if Worktabs knows the source and exact version.
  // A snapshot always takes precedence, including when its file has gone missing.
  function canRepair(entry, record) {
    if (!entry?.validLocation || !EXTENSION_ID.test(entry.id) || PROTECTED_IDS.includes(entry.id) || leftOutIds(localTarget()).has(entry.id) ||
        typeof entry.version !== 'string' || !semver.valid(entry.version)) return false;
    if (record) return record.version === entry.version;
    return entry.source === 'gallery' &&
      config.resolvedExtensions.some((id) => id.toLowerCase() === entry.id);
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
    const members = bundledIds(record).filter((member) => records.find((entry) => entry.id === member)?.previous);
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

  return { extensionSpecs, offered, rememberCandidate, extensionState, queueExtensionImports, useOpenVsx, openVsxUpdates, repairExtension, rollbackExtension, pruneSnapshots, ensureAgent, hasAgent };
}

module.exports = { createExtensionManagement };
