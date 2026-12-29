const { sanitizedError } = require('./code-server-launch');

/**
 * @typedef {({ reason: 'held', days: number } & import('./open-vsx').Waiting)
 *   | { reason: 'unavailable', vscode: string }
 *   | { reason: 'failed', version: string | null, error: string, distros?: string[] }} MissingReason
 */

/**
 * @param {{ configuredExtensions: () => string[], records: (target: string) => { id: string }[],
 *   localTarget: () => string, log: (line: string) => void, changed: () => void }} options
 */
function createMissingExtensions({ configuredExtensions, records, localTarget, log, changed }) {
  /** @type {Map<string, Map<string, MissingReason>>} */
  const missingByTarget = new Map();
  let dismissed = false;

  function missingReason(id, target) {
    return missingByTarget.get(target)?.get(id) || null;
  }

  /** @param {MissingReason | null} reason */
  function rememberMissing(id, target, reason) {
    if (!missingByTarget.has(target)) missingByTarget.set(target, new Map());
    const failed = reason?.reason === 'failed' || missingReason(id, target)?.reason === 'failed';
    if (reason) missingByTarget.get(target).set(id, reason);
    else missingByTarget.get(target).delete(id);
    if (failed) changed();
  }

  function galleryInstalled(id, target, distro = null) {
    id = String(id).toLowerCase();
    const missing = missingReason(id, target);
    if (distro && missing?.reason === 'failed' && missing.distros) {
      const distros = missing.distros.filter((each) => each !== distro);
      if (distros.length) return rememberMissing(id, target, { ...missing, distros });
    }
    rememberMissing(id, target, null);
  }

  function galleryFailed(id, target, version, error, distro = null) {
    id = String(id).toLowerCase();
    const message = sanitizedError(error?.message ?? error);
    log(`${id} for ${distro ? `${target} (${distro})` : target} not installed: ${message}`);
    dismissed = false;
    const previous = missingReason(id, target);
    const distros = [...new Set([...(previous?.reason === 'failed' && previous.distros || []), ...(distro ? [distro] : [])])];
    rememberMissing(id, target, { reason: 'failed', version: version || null, error: message, ...(distros.length ? { distros } : {}) });
    return message;
  }

  // Forgets the failures of extensions taken out of `extensions` or imported as a snapshot since.
  // Settings and Retry read the same map, so they lose them here too.
  function pruneFailures() {
    const configured = new Set(configuredExtensions().map((each) => each.toLowerCase()));
    for (const [target, byId] of missingByTarget) {
      const failed = [...byId].filter(([, missing]) => missing.reason === 'failed').map(([id]) => id);
      if (!failed.length) continue;
      let imported;
      try { imported = new Set(records(target).map((record) => record.id)); }
      catch { imported = new Set(); }
      for (const id of failed) if (!configured.has(id) || imported.has(id)) byId.delete(id);
    }
  }

  // The failures for the side bar's card, which stays closed after × until the next one.
  function listFailures() {
    if (dismissed) return [];
    const items = [];
    for (const [target, byId] of missingByTarget) {
      for (const [id, missing] of byId) {
        if (missing.reason === 'failed') items.push({ id, target, local: target === localTarget(), ...(missing.distros ? { distros: missing.distros } : {}) });
      }
    }
    return items;
  }

  // What the side bar asks for on every push: this is when removed and imported extensions are forgotten.
  function failedInstalls() {
    pruneFailures();
    return listFailures();
  }

  function dismissFailedInstalls() {
    dismissed = true;
    changed();
  }

  return { missingReason, rememberMissing, galleryInstalled, galleryFailed, pruneFailures, listFailures, failedInstalls, dismissFailedInstalls };
}

module.exports = { createMissingExtensions };
