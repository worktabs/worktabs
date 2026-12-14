// Selection, staging, and update ownership are independent of native dialogs and Electron.
const crypto = require('crypto');
const semver = require('semver');
const { t } = require('../i18n');
const { agentFor, leftOutExtensions } = require('../agents/agents');
const imports = require('./extension-imports');
const obsolete = require('./obsolete');
const { progressReporter } = require('../util');

const PROTECTED_IDS = ['worktabs.worktabs-helper'];
const EXTENSION_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;
const CODEX = 'openai.chatgpt';
// How long taking Codex waits for another update to end (one that waits for busy tabs can take long).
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

  // The snapshots that `ids` replace: their records, or on this computer the installed versions
  // that no record keeps, staged now. A first install has none.
  async function stagePrevious(ids, installed, target) {
    const previous = [];
    for (const id of ids) {
      const recorded = extensionImports.records(target).find((entry) => entry.id === id);
      if (recorded) { extensionImports.package(recorded); previous.push(recorded); continue; }
      const old = installed.find((entry) => entry.id === id);
      if (target === localTarget() && old) previous.push(await extensionImports.stage(old, target));
    }
    return previous;
  }

  // The IDs of the records that the tabs of `target` leave out: those of an agent that `agents`
  // leaves out, with the rest of its extension pack (Codex Audio comes with Codex, from VS Code
  // as a record of its own).
  function leftOutIds(target) {
    const left = new Set(leftOutExtensions(config.agents));
    for (const record of extensionImports.records(target)) {
      if (left.has(record.id)) for (const member of record.bundled || []) left.add(member);
    }
    return left;
  }

  function extensionSpecs(target = localTarget()) {
    const records = extensionImports.records(target);
    const locked = new Set(records.map((record) => record.id));
    const left = leftOutIds(target);
    // Codex never comes from the gallery: ensureCodex takes it from Open VSX as a snapshot.
    const configured = config.resolvedExtensions.filter((id) => !locked.has(id.toLowerCase()) && id.toLowerCase() !== CODEX);
    return [...configured, ...records.filter((record) => !left.has(record.id)).map((record) => extensionImports.package(record)), ...helperExtensions()];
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

  function sourceLabel(id, record, current) {
    if (record?.source.kind === 'openvsx') return t('Open VSX');
    if (record?.source.kind === 'vscode') return t('VS Code');
    if (record) return t('VSIX file');
    // Not there yet: Worktabs takes it from Open VSX while Codex is enabled.
    if (id === CODEX) return current ? t('Existing install / import updates') : t('Open VSX');
    return t('Worktabs / Open VSX');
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
    const candidates = [...new Map(sources.map((item) => [`${item.location}:${item.version}`, item])).values()].map(rememberCandidate);
    const allIds = new Set([...config.resolvedExtensions.filter((id) => !id.endsWith('.vsix')).map((id) => id.toLowerCase()), ...records.map((record) => record.id)]);
    const members = new Set(records.flatMap((record) => record.bundled || []));
    for (const id of broken.keys()) allIds.add(id);
    const rows = [...allIds].map((id) => {
      const record = records.find((item) => item.id === id);
      const current = installed.find((item) => item.id === id);
      const newer = newerImports.find((item) => item.id === id);
      // Open VSX can replace an import, and gives Codex, which the gallery install leaves out.
      // The extensions Worktabs installs from the gallery are on Open VSX already. Update checks
      // cover the Open VSX snapshots of this computer only, so a Linux one keeps the action, which
      // takes its newest release. A pack member has neither action: it follows its pack, so that
      // restoring the pack restores the member version that came with it.
      const member = members.has(id);
      const damaged = !current && broken.has(id);
      const openVsxAction = Boolean(openVsx) && !member && (record
        ? record.source.kind !== 'openvsx' || !local || damaged
        : id === CODEX || damaged);
      const repairable = damaged && canRepair(broken.get(id), record);
      return { id, broken: damaged, repairable, name: record?.name || current?.name || id, version: record?.version || current?.version || broken.get(id)?.version || '', prepared: target !== localTarget(), source: sourceLabel(id, record, current), newer: newer?.to || '', previous: Boolean(record?.previous) && !member, imported: Boolean(record), openVsx: openVsxAction, location: record?.source.location || '' };
    });
    const codeServerVersion = config.codeServerDir ? t('Custom (VS Code {version})', { version: vscodeVersion() }) : config.codeServerVersion;
    const errors = [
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
  async function useOpenVsx(ids, target = localTarget(), followUp = []) {
    await takeFromOpenVsx(ids, target, followUp);
    return { queued: true };
  }

  // useOpenVsx, resolving { done }: a promise of whether the batch succeeded.
  async function takeFromOpenVsx(ids, target, followUp = []) {
    if (!openVsx) throw new Error(t('Downloading from Open VSX is not available.'));
    const list = typeof ids === 'string' ? [ids] : ids;
    if (!Array.isArray(list) || !list.length || list.length > 20 || list.some((id) => typeof id !== 'string' || !EXTENSION_ID.test(id))) throw new Error(t('Invalid extension selection.'));
    if (!imports.TARGETS.includes(target)) throw new Error(t('Unsupported extension target.'));
    // A pack member comes and goes with its pack (see rollbackExtension).
    const records = extensionImports.records(target);
    for (const id of list) {
      const pack = records.find((entry) => (entry.bundled || []).includes(id.toLowerCase()));
      if (pack) throw new Error(t('{name} comes with {pack}. Take {pack} from Open VSX instead.', { name: id, pack: pack.name }));
    }
    assertIdle();
    const vscode = vscodeVersion();
    let releases;
    staging = true;
    try {
      releases = await resolveReleases(list.map((id) => id.toLowerCase()), target, vscode);
    } finally {
      staging = false;
    }
    const installed = installedFor(target);
    const items = releases.map((item) => ({ kind: 'import', id: item.id, name: item.name, from: installed.find((entry) => entry.id === item.id)?.version || '', to: item.version, target }));
    const run = updateCoordinator.begin(items, t('Preparing the download from Open VSX'));
    const done = new Promise((resolve, reject) => schedule(() => applyExtensionImports(run, (report) => stageReleases(releases, installed, target, vscode, report), target, followUp).then(resolve, reject)));
    return { done };
  }

  // Whether `target` has Codex: a snapshot for it, or on this computer an install that no
  // record keeps (one from before snapshots, which keeps running as it is).
  function hasCodex(target) {
    if (extensionImports.records(target).some((record) => record.id === CODEX)) return true;
    return target === localTarget() && localExtensions(config.resolvedExtensionsDir).some((item) => item.id === CODEX);
  }

  const codexTakes = new Map();
  const otherUpdate = () => staging || updateCoordinator.busy || ['preparing', 'waiting', 'applying'].includes(updateCoordinator.state.status);
  // Takes Codex from Open VSX for `target` when Codex is enabled and the target has none, and
  // resolves once it is there (#50). Concurrent callers share one take. Another update in
  // progress is waited for, as only one runs at a time. Rejects with why it is not there, so
  // that a Codex tab says so and a later start tries again.
  // `whenIdle`: wait only for this target's own take once it runs. A WSL tab waits here in the
  // middle of its start, and another update may wait for that start (a starting tab counts as
  // busy, and its resume restarts tabs). A take for a Linux target never waits for tabs
  // (shared: false), so joining one that runs is safe; one still waiting for another update, or
  // another update running now, is left to run after it.
  function ensureCodex(target = localTarget(), { whenIdle = false } = {}) {
    if (!config.agents.includes('codex') || hasCodex(target)) return Promise.resolve();
    if (!codexTakes.has(target)) {
      const entry = { running: false, promise: null };
      entry.promise = (async () => {
        const deadline = now() + IDLE_WAIT;
        while (otherUpdate()) {
          if (now() > deadline) throw new Error(t('Another update is in progress.'));
          await sleep(2000);
        }
        if (hasCodex(target)) return;
        entry.running = true;
        log(`taking Codex from Open VSX for ${target}`);
        // Updates on offer stay on offer: the take reports in their place while it runs.
        const offered = updateCoordinator.state.status === 'available' ? updateCoordinator.state.items : [];
        const { done } = await takeFromOpenVsx([CODEX], target);
        if (!(await done) || !hasCodex(target)) {
          const state = updateCoordinator.state;
          throw new Error(state.status === 'failed' && state.detail ? state.detail : t('Codex could not be installed from Open VSX.'));
        }
        if (offered.length && !updateCoordinator.busy) setUpdate({ status: 'available', items: offered });
      })().finally(() => codexTakes.delete(target));
      codexTakes.set(target, entry);
    }
    const entry = codexTakes.get(target);
    // The take runs synchronously up to its first wait, so `running` is already known here.
    if (whenIdle && !entry.running) {
      entry.promise.catch((error) => log(`Codex for ${target} not taken: ${error.message}`));
      return Promise.resolve();
    }
    return entry.promise;
  }

  // Downloads and stages `releases`, then checks them as an import batch is checked.
  async function stageReleases(releases, installed, target, vscode, report) {
    const records = [];
    for (const item of releases) {
      const onProgress = progressReporter((size, progress) => report({
        status: 'preparing', progress,
        detail: t('Downloading {name} {version} from Open VSX… {progress}', { name: item.name, version: item.version, progress: size }),
      }), { now });
      report({ status: 'preparing', detail: t('Downloading {name} {version} from Open VSX…', { name: item.name, version: item.version }) });
      records.push(await extensionImports.stage(item, target, { download: (release, file) => openVsx.download(release, file, { onProgress }) }));
    }
    validateBatch(records.map((record) => readVsix(record.file)), { target, vscode, installed, protectedIds: PROTECTED_IDS });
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
            install: (record) => servers.installExtension(extensionImports.package(record)),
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

  // Newer Open VSX releases of the extensions taken from there, as update items. The members of an
  // extension pack come with the pack, so they are not asked about on their own. Nor are those the
  // tabs leave out.
  async function openVsxUpdates(target = localTarget()) {
    const left = leftOutIds(target);
    const records = extensionImports.records(target).filter((record) => record.source?.kind === 'openvsx' && !left.has(record.id));
    if (!openVsx || !records.length) return { updates: [], errors: [] };
    const members = new Set(records.flatMap((record) => record.bundled || []));
    const vscode = vscodeVersion();
    const updates = [];
    const errors = [];
    for (const record of records) {
      if (members.has(record.id)) continue;
      try {
        const latest = await openVsx.latestRelease(record.id, target, vscode);
        if (latest && semver.valid(record.version) && semver.gt(latest.version, record.version)) {
          updates.push({ kind: 'openvsx', id: record.id, name: record.name, from: record.version, to: latest.version, target });
        }
      } catch (error) { errors.push(error.message); }
    }
    return { updates, errors };
  }

  // A gallery install can be repeated only if Worktabs knows the source and exact version.
  // A snapshot always takes precedence, including when its file has gone missing.
  function canRepair(entry, record) {
    if (!entry?.validLocation || !EXTENSION_ID.test(entry.id) || PROTECTED_IDS.includes(entry.id) ||
        typeof entry.version !== 'string' || !semver.valid(entry.version)) return false;
    if (record) return record.version === entry.version;
    return entry.source === 'gallery' && entry.id !== CODEX &&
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
        const spec = current ? extensionImports.package(current) : `${id}@${version}`;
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
  async function rollbackExtension(id, target) {
    const records = extensionImports.records(target);
    const pack = records.find((entry) => (entry.bundled || []).includes(id));
    if (pack) throw new Error(t('{name} comes with {pack}. Restore {pack} instead.', { name: records.find((entry) => entry.id === id)?.name || id, pack: pack.name }));
    const record = records.find((entry) => entry.id === id);
    if (!record?.previous) throw new Error(t('No previous version is available.'));
    const members = (record.bundled || []).filter((member) => records.find((entry) => entry.id === member)?.previous);
    const keys = [...members, id].map((each) => {
      const previous = records.find((entry) => entry.id === each).previous;
      /** @type {ReturnType<typeof readVsix> & { snapshotSource?: object, bundled?: string[] }} */
      const candidate = readVsix(extensionImports.package(previous));
      candidate.snapshotSource = previous.source;
      candidate.bundled = previous.bundled;
      return rememberCandidate(candidate).key;
    });
    return queueExtensionImports(keys, target);
  }

  return { extensionSpecs, offered, rememberCandidate, extensionState, queueExtensionImports, useOpenVsx, openVsxUpdates, repairExtension, rollbackExtension, pruneSnapshots, ensureCodex, hasCodex };
}

module.exports = { createExtensionManagement };
