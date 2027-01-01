// The extension list, its sources and actions. Reading the inventory never starts an install.
const semver = require('semver');
const { t } = require('../i18n');
const { AGENTS, agentFor, isAgentExtension, leftOutExtensions } = require('../agents/agents');
const { defaultReleaseAge, releaseAgeDays } = require('./release-age');
const imports = require('./extension-imports');

const PROTECTED_IDS = ['worktabs.worktabs-helper'];
const EXTENSION_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;
const CODEX = AGENTS.codex.extension.toLowerCase();

function createExtensionInventory({ config, extensionImports, updateCoordinator, getServers, helperExtensions,
  vscodeVersion, checkError, platform, localTarget, discoverDesktop, localExtensions, rememberCandidate,
  extensionCandidates, releasesByTarget, wslServers = new Map(), missingReason = (_id, _target) => null, waitingByTarget = new Map() }) {
  // The days `key` waits, whether the settings file sets them itself, and what it waits without
  // that: the built-in days of an agent, else the default (#414).
  function releaseAge(key) {
    const own = Object.hasOwn(config.releaseAgeOverrides || {}, key);
    const fallback = key === 'default' ? defaultReleaseAge().default : defaultReleaseAge()[key] ?? config.minimumReleaseAge?.default ?? defaultReleaseAge().default;
    return { days: releaseAgeDays(config, key), own, fallback };
  }

  // Gallery installs predate snapshots. Older Claude installs can lack source metadata.
  // Codex was never installed from the gallery by default.
  function galleryAgent(item) {
    return isAgentExtension(item.id) && (item.installSource === 'gallery' ||
      (!item.installSource && item.id === AGENTS.claude.extension.toLowerCase()));
  }

  // The IDs of the records that the tabs of `target` leave out: those of an agent that `agents`
  // leaves out, with the rest of its extension pack (Codex Audio comes with Codex, from VS Code
  // as a record of its own).
  function leftOutIds(target, records = extensionImports.records(target)) {
    const left = new Set(leftOutExtensions(config.agents, target !== localTarget()));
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
    const configured = config.resolvedExtensions.filter((id) => !left.has(id.toLowerCase()) && !locked.has(id.toLowerCase()) && !agentFor([id]));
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

  // Desktop imports do not record the members of an agent's extension pack.
  function bundledIds(record) {
    return record.bundled || (Object.values(AGENTS).find((agent) => agent.extension.toLowerCase() === record.id)?.pack ?? []);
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

  // Settings builds a comparison from two consecutive reads. The second read
  // may cross the cleanup threshold while the first list's buttons are live.
  let previousKeys = new Set();
  function extensionState(target = localTarget()) {
    if (extensionCandidates.size > 2000) {
      for (const key of extensionCandidates.keys()) {
        if (!previousKeys.has(key)) extensionCandidates.delete(key);
      }
    }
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
      if (getServers() && unique.length) vscode = vscodeVersion();
    } catch (error) {
      versionError = error.message;
    }
    const desktopById = vscode ? desktopOffers(unique, target, vscode) : new Map();
    const candidates = unique.map(rememberCandidate);
    previousKeys = new Set(candidates.map((item) => item.key));
    const byLocation = new Map(candidates.map((item) => [item.location, item]));
    const allIds = configuredIds(records);
    const packs = packMembers([...installed, ...records]);
    for (const item of installed) if (packs.has(item.id)) allIds.add(item.id);
    for (const id of broken.keys()) allIds.add(id);
    const left = leftOutIds(target, records);
    const versions = releasesByTarget.get(target);
    const agentsById = new Map(Object.values(AGENTS).map(agent => [agent.extension.toLowerCase(), agent]));
    if (!local) {
      for (const [id, agent] of agentsById) if ('localOnly' in agent && agent.localOnly) allIds.delete(id);
    }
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
      // A release the last check found waiting, when it is newer than what is in use and than
      // the update offered (#414).
      const waiting = active === 'openvsx' && !pack ? waitingByTarget.get(target)?.get(id) : null;
      return {
        id, name: record?.name || current?.name || desktop?.name || agentsById.get(id)?.label || id, version, active, prepared: !local,
        location: record?.source.location || '', broken: damaged, repairable,
        pack: pack ? { id: pack.id, name: pack.id === CODEX ? 'Codex' : pack.name || pack.id, version: pack.version } : null,
        previous: pack || left.has(id) ? '' : record?.previous?.version || '',
        previousSource: pack ? '' : snapshotSource(record?.previous) || '',
        desktop, desktopNewer: active === 'vscode' && newer(desktop?.version),
        release, releaseNewer: active === 'openvsx' && newer(release),
        canTake: Boolean(!pack && !managed && !gallery && release && (active !== 'openvsx' || newer(release) || damaged)),
        // Why a configured gallery extension is not installed (galleryInstallSpec), until it is.
        missing: !version && !damaged ? missingReason(id, target) : null,
        waiting: waiting && newer(waiting.version) && !(semver.valid(release) && semver.gte(release, waiting.version)) ? waiting : null,
        age: releaseAge(id),
      };
    });
    const errors = [
      ...(versionError ? [versionError] : []),
      ...interrupted.map((folder) => t('An interrupted install may have left {folder} in the extensions folder.', { folder })),
      ...desktop.filter((item) => item.error).map((item) => item.error),
      ...(checkError() ? [checkError()] : []),
    ];
    const releaseAges = { default: releaseAge('default'), 'code-server': releaseAge('code-server') };
    const linux = platform === 'win32' ? ['linux-x64', 'linux-arm64'] : [];
    const targets = [localTarget(), ...linux];
    const relevant = new Set();
    if (platform === 'win32') {
      for (const manager of wslServers.values()) {
        if (manager.host || manager.shuttingDown || !manager.arch) continue;
        if (linux.includes(manager.target)) relevant.add(manager.target);
      }
      for (const arch of linux) if (extensionImports.records(arch).length) relevant.add(arch);
    }
    return { releaseAges, target, targets, wslTargets: [...relevant], rows, candidates, errors, update: updateCoordinator.state, codeServerVersion: config.codeServerVersion };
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

  return { extensionState, extensionSpecs, offered, leftOutIds, configuredIds, packMembers, bundledIds, galleryAgent, canRepair };
}

module.exports = { createExtensionInventory, PROTECTED_IDS, EXTENSION_ID };
