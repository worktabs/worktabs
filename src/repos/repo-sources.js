// Which WSL distributions the repository list reads (#366). A distribution is read only when
// repoSources names it ("wsl:<name>"); one found installed that is neither named there nor in
// ignoredRepoSources is asked about in the side bar. Runs no Electron code, so the tests can load
// it.

const wslName = (source) => /^wsl:(.+)$/i.exec(source)?.[1] ?? null;
const isAllWsl = (source) => typeof source === 'string' && source.toLowerCase() === 'wsl';
const lower = (list) => new Set(list.filter((source) => typeof source === 'string').map((source) => source.toLowerCase()));

/**
 * repoSources with "wsl" (every distribution, as versions before read it) replaced by a
 * "wsl:<name>" for each distribution that the last list (`cached`, repos.json) had repositories
 * from, so that the same repositories show. null when there is no "wsl" to replace. A missing or
 * unreadable repos.json gives no distributions: each is then asked about as a new one. The order
 * of the other sources is kept, and a distribution already named is not named twice.
 * @param {string[]} sources
 * @param {{ sources: string[] }[] | null} cached
 * @returns {string[] | null}
 */
function migrateWslSource(sources, cached) {
  if (!sources.some(isAllWsl)) return null;
  const kept = sources.filter((source) => !isAllWsl(source));
  const named = lower(kept);
  for (const repo of cached || []) {
    for (const source of repo.sources) {
      const name = wslName(source);
      if (name && !named.has(source.toLowerCase())) {
        named.add(source.toLowerCase());
        kept.push(`wsl:${name}`);
      }
    }
  }
  return kept;
}

/**
 * The installed distributions not chosen yet: neither read (repoSources) nor declined
 * (ignoredRepoSources), in the order wsl.exe lists them.
 * @param {string[]} installed
 * @param {string[]} sources
 * @param {string[]} ignored
 * @returns {string[]}
 */
function newDistros(installed, sources, ignored) {
  const known = lower([...sources, ...ignored]);
  return installed.filter((name) => !known.has(`wsl:${name}`.toLowerCase()));
}

/**
 * The settings after an answer about `source` ("wsl:<name>"): `scan` adds it to repoSources,
 * otherwise to ignoredRepoSources; either way it leaves the other list. Also what a clone into a
 * distribution not chosen does (with scan), so that the new repository keeps showing.
 * @param {{ repoSources?: string[], ignoredRepoSources?: string[] }} config
 * @param {string} source
 * @param {boolean} scan
 * @returns {{ repoSources: string[], ignoredRepoSources: string[] }}
 */
function chooseSource({ repoSources = [], ignoredRepoSources = [] }, source, scan) {
  const key = source.toLowerCase();
  const without = (list) => list.filter((entry) => typeof entry !== 'string' || entry.toLowerCase() !== key);
  const adding = (list) => (lower(list).has(key) ? [...list] : [...list, source]);
  return scan
    ? { repoSources: adding(repoSources), ignoredRepoSources: without(ignoredRepoSources) }
    : { repoSources: without(repoSources), ignoredRepoSources: adding(ignoredRepoSources) };
}

/**
 * Saves an answer about `source` (chooseSource) to the settings file, only those two keys, and
 * then takes it into `config`: a write that fails leaves both as they were, and throws.
 * @param {{ config: { repoSources?: string[], ignoredRepoSources?: string[] }, saveConfig: Function }} deps
 * @param {string} source
 * @param {boolean} scan
 */
function saveSourceChoice({ config, saveConfig }, source, scan) {
  const next = chooseSource(config, source, scan);
  saveConfig({ ...config, ...next }, ['repoSources', 'ignoredRepoSources']);
  Object.assign(config, next);
}

/**
 * At start on Windows, before the last list is used: migrateWslSource, saved. A write that fails
 * still applies for this run (`log` says why), and is tried again at the next start.
 * @param {{ config: { repoSources: string[] }, saveConfig: Function, cached: { sources: string[] }[] | null, platform?: string, log?: (line: string) => void }} deps
 */
function migrateRepoSources({ config, saveConfig, cached, platform = process.platform, log = () => {} }) {
  if (platform !== 'win32') return;
  const migrated = migrateWslSource(config.repoSources, cached);
  if (!migrated) return;
  try {
    saveConfig({ ...config, repoSources: migrated }, ['repoSources']);
  } catch (error) {
    log(`repoSources: ${error.message}`);
  }
  config.repoSources = migrated;
}

module.exports = { chooseSource, migrateRepoSources, migrateWslSource, newDistros, saveSourceChoice };
