// What a Save sends from the Locations pane in Settings: only the rows the user changed, so
// that a WSL distribution nobody touched stays unanswered (the side bar keeps asking about it).
// The page loads this as a plain script; the tests require it.
/** @typedef {{ ghq: boolean, wsl: Record<string, boolean>, ssh: Record<string, boolean> }} SourceChecks */

/**
 * The checks in `current` that differ from `initial`, or null when none do.
 * @param {SourceChecks} initial
 * @param {SourceChecks} current
 * @returns {{ ghq?: boolean, wsl: Record<string, boolean>, ssh: Record<string, boolean> } | null}
 */
function changedSources(initial, current) {
  /** @param {Record<string, boolean>} before @param {Record<string, boolean>} after */
  const diff = (before, after) => Object.fromEntries(Object.entries(after).filter(([name, on]) => Boolean(before[name]) !== on));
  const wsl = diff(initial.wsl, current.wsl);
  const ssh = diff(initial.ssh, current.ssh);
  const ghq = initial.ghq !== current.ghq;
  if (!ghq && !Object.keys(wsl).length && !Object.keys(ssh).length) return null;
  return { ...(ghq ? { ghq: current.ghq } : {}), wsl, ssh };
}

if (typeof module === 'object') module.exports = { changedSources };
