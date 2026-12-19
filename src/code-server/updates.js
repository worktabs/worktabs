// Finds newer versions of code-server (GitHub releases) and of the extensions installed from
// Open VSX. Nothing is installed here; main.js applies an update when the user asks.
const fs = require('fs');
const { readExtensionIndexSync } = require('./extension-index');
const path = require('path');
const { net } = require('electron');
const { t } = require('../i18n');
const { releaseName } = require('./install');
const { oldEnough } = require('./release-age');
const { trustedBuildSha256 } = require('./code-server-sha256');

// Short names for the side bar; other extensions show their id.
function extensionName(id) {
  const names = { 'anthropic.claude-code': 'Claude Code', 'ms-ceintl.vscode-language-pack-ja': t('Japanese language pack') };
  return names[id.toLowerCase()] || id;
}

// Negative, zero or positive as version a is older than, equal to or newer than b.
function compareVersions(a, b) {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

// Whether an extension's engines.vscode ("^1.94.0", ">=1.94.0", "*") accepts the VS Code version.
// Like VS Code, a caret only sets the minimum.
function engineAccepts(range, vscodeVersion) {
  if (!range || range === '*') return true;
  const minimum = /(\d+\.\d+\.\d+)/.exec(range);
  return !minimum || compareVersions(vscodeVersion, minimum[1]) >= 0;
}

/** @returns {Promise<any>} */
async function getJson(url) {
  const res = await net.fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) {
    const reset = Number(res.headers?.get('x-ratelimit-reset'));
    if ([403, 429].includes(res.status) && res.headers?.get('x-ratelimit-remaining') === '0' && reset) {
      const time = new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      throw new Error(t('GitHub limits requests from this network until {time}. To check sooner, run gh auth login in a terminal.', { time }));
    }
    throw new Error(`${url}: HTTP ${res.status}`);
  }
  return res.json();
}

// The VS Code version inside a code-server install.
function vscodeVersion(codeServerDir) {
  return JSON.parse(fs.readFileSync(path.join(codeServerDir, 'lib', 'vscode', 'package.json'), 'utf8')).version;
}

const RELEASES = 'repos/coder/code-server/releases?per_page=20';

// GitHub answers 60 API requests an hour to an address that is not signed in, and everyone
// behind an office's address shares them. Through gh, signed in, the account's own limit applies.
async function codeServerReleases(runGh) {
  if (runGh) {
    try { return JSON.parse(await runGh(['api', RELEASES])); }
    catch { /* gh is missing or not signed in to github.com: ask without signing in. */ }
  }
  return getJson(`https://api.github.com/${RELEASES}`);
}

// The SHA-256 GitHub reports for a release asset ("sha256:<hex>" in its `digest`), or ''.
function assetSha256(asset) {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(typeof asset?.digest === 'string' ? asset.digest : '');
  return match ? match[1].toLowerCase() : '';
}

// The newest code-server release with a build for this machine (some releases have no Windows
// build) that was published at least `minimumDays` ago, as { version, sha256, builds } (sha256 of
// the build, '' when GitHub has none; builds: the SHA-256 of each build by name, for WSL's
// Linux builds later), or null. A build's own upload must be as old: a maintainer can replace the
// file of an old release, and the digest then describes the new file.
async function latestCodeServer(runGh, minimumDays = 0, now = Date.now()) {
  const uploadedLongAgo = (asset) => minimumDays <= 0 || [asset.created_at, asset.updated_at].every((time) => oldEnough(time, minimumDays, now));
  const releases = await codeServerReleases(runGh);
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    if (!oldEnough(release.published_at, minimumDays, now)) continue;
    const version = release.tag_name.replace(/^v/, '');
    const name = releaseName(version);
    const asset = name && release.assets.find((each) => each.name === `${name}.tar.gz`);
    // With a minimum age, a build GitHub reports no digest for could be replaced before it is
    // downloaded unchecked; it is not offered.
    if (!asset || !uploadedLongAgo(asset) || (minimumDays > 0 && !assetSha256(asset))) continue;
    /** @type {Record<string, string>} */
    const builds = {};
    for (const each of release.assets) {
      const build = /^(code-server-.+-(?:linux|macos|windows)-(?:amd64|arm64))\.tar\.gz$/.exec(each.name)?.[1];
      if (build && assetSha256(each) && uploadedLongAgo(each)) builds[build] = assetSha256(each);
    }
    return { version, sha256: assetSha256(asset), builds };
  }
  return null;
}

// The SHA-256 of the build `name` of code-server `version` on GitHub, or '' when GitHub reports
// none. For downloads that no update check looked up: the first start, and WSL. A build is
// uploaded before its release is published; one uploaded after it was replaced, and is refused
// (an error with the code BUILD_TOO_NEW) until it is `minimumDays` old, as an update would be.
// A release that is new itself is not held back here: the version was chosen already, by the
// app (tested) or by an update check (old enough).
async function codeServerSha256(version, name, runGh, { minimumDays = 0, now = Date.now() } = {}) {
  const route = `repos/coder/code-server/releases/tags/v${encodeURIComponent(version)}`;
  let release;
  if (runGh) {
    try { release = JSON.parse(await runGh(['api', route])); }
    catch { /* As codeServerReleases. */ }
  }
  release ||= await getJson(`https://api.github.com/${route}`);
  const asset = (release.assets || []).find((each) => each.name === `${name}.tar.gz`);
  const published = Date.parse(release.published_at);
  const replaced = [asset?.created_at, asset?.updated_at].filter((time) => typeof time === 'string' && Date.parse(time) > published);
  if (replaced.some((time) => !oldEnough(time, minimumDays, now))) {
    throw Object.assign(new Error(t('{name} of code-server {version} was uploaded again after its release was published, less than {days} days ago. It is not downloaded until it is that old (minimumReleaseAge).',
      { name: `${name}.tar.gz`, version, days: minimumDays })), { code: 'BUILD_TOO_NEW' });
  }
  return assetSha256(asset);
}

// Installed extensions by lowercase id: { id, version, targetPlatform, location }.
function installedExtensions(extensionsDir) {
  try {
    const inventory = readExtensionIndexSync(extensionsDir);
    return new Map([...inventory.byId].map(([id, entry]) => [id, {
      id: entry.originalId, version: entry.version, targetPlatform: entry.targetPlatform,
      location: path.join(extensionsDir, entry.relativeLocation),
    }]));
  } catch { return new Map(); }
}

// Lowercase ids of the listed extensions that activate as soon as VS Code starts, so a started
// instance can be expected to have activated them.
function startupExtensions(extensionsDir, ids) {
  const installed = installedExtensions(extensionsDir);
  return ids.filter((id) => {
    const extension = installed.get(id.toLowerCase());
    if (!extension) return false;
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(extension.location, 'package.json'), 'utf8'));
      return (manifest.activationEvents || []).some((event) => event === '*' || event === 'onStartupFinished');
    } catch {
      return false;
    }
  }).map((id) => id.toLowerCase());
}

// The newest release of an extension on Open VSX for the platform that is not a pre-release,
// runs on the VS Code version, and was published at least `minimumDays` ago, or null. The full
// version list is large (about 1 MB for Claude Code), so it is read only when the latest release
// does not qualify; it carries the time of each version.
async function latestExtension(id, targetPlatform, vscode, minimumDays = 0, now = Date.now()) {
  const query = `https://open-vsx.org/api/-/query?extensionId=${encodeURIComponent(id)}&targetPlatform=${targetPlatform}`;
  const usable = (e) => !e.preRelease && engineAccepts(e.engines?.vscode, vscode) && oldEnough(e.timestamp, minimumDays, now);
  const latest = (await getJson(query)).extensions || [];
  if (latest[0] && usable(latest[0])) return latest[0].version;
  const all = (await getJson(`${query}&includeAllVersions=true`)).extensions || [];
  return all.filter(usable).sort((a, b) => compareVersions(b.version, a.version))[0]?.version || null;
}

// Updates available now, { updates: [{ kind: 'code-server' | 'extension', id, name, from, to }],
// errors: [message] }. Each source fails on its own, so a GitHub limit does not hide the Open VSX
// updates. codeServerVersion is null when code-server is not managed by the app (codeServerDir is
// set). Extensions are compared against the running code-server's VS Code, so one that needs a
// newer VS Code shows up after code-server is updated. runGh(args) runs gh and resolves its output.
// releaseAge(id): the days "code-server" or an extension must have been public (release-age.js).
// A code-server update carries the SHA-256 of its build, which the download is checked against.
async function findUpdates({ codeServerVersion, codeServerDir, extensionsDir, extensions, lockedExtensions = [], runGh = null,
  releaseAge = (_id) => 0, now = Date.now() }) {
  const updates = [];
  const errors = [];
  if (codeServerVersion) {
    try {
      const latest = await latestCodeServer(runGh, releaseAge('code-server'), now);
      if (latest && compareVersions(latest.version, codeServerVersion) > 0) {
        updates.push({ kind: 'code-server', id: 'code-server', name: 'code-server', from: codeServerVersion, to: latest.version, sha256: latest.sha256, builds: latest.builds });
      }
    } catch (error) { errors.push(error.message); }
  }
  const vscode = vscodeVersion(codeServerDir);
  const installed = installedExtensions(extensionsDir);
  for (const id of extensions) {
    if (lockedExtensions.includes(id.toLowerCase())) continue;
    if (id.toLowerCase().endsWith('.vsix')) continue;
    const current = installed.get(id.toLowerCase());
    if (!current) continue;
    try {
      const latest = await latestExtension(current.id, current.targetPlatform, vscode, releaseAge(current.id), now);
      if (latest && compareVersions(latest, current.version) > 0) {
        updates.push({ kind: 'extension', id: current.id, name: extensionName(id) === id ? current.id : extensionName(id), from: current.version, to: latest });
      }
    } catch (error) { errors.push(error.message); }
  }
  return { updates, errors };
}

// The SHA-256 to check a download of build `name` of code-server `version` against, when no
// update check is downloading it (the first start, WSL). The app's own for its tested version, or
// the one an update recorded (`recorded`), needs no request. Else GitHub is asked
// (codeServerSha256). If it cannot be asked, the download is refused while code-server has a
// minimum release age (minimumDays), as the file could then be anything; with none it goes
// ahead unchecked, as before. A release with no digest on GitHub goes ahead unchecked (logged).
/** @param {string} version @param {string} name
 * @param {{ recorded?: Record<string, string>, minimumDays?: number, runGh?: ((args: string[]) => Promise<string>) | null, log?: (line: string) => void, now?: number }} options */
async function codeServerBuildSha256(version, name, { recorded = {}, minimumDays = 0, runGh = null, log = () => {}, now = Date.now() } = {}) {
  const trusted = trustedBuildSha256(name, recorded);
  if (trusted) return trusted;
  let sha256;
  try {
    sha256 = await codeServerSha256(version, name, runGh, { minimumDays, now });
  } catch (error) {
    if (error.code === 'BUILD_TOO_NEW') throw error;
    if (minimumDays > 0) {
      throw new Error(t('Could not read the SHA-256 of {name} from GitHub, so it was not downloaded: {error}', { name: `${name}.tar.gz`, error: error.message }), { cause: error });
    }
    log(`could not read the SHA-256 of ${name} from GitHub; downloading it unchecked: ${error.message}`);
    return '';
  }
  if (!sha256) log(`GitHub has no SHA-256 for ${name}; downloading it unchecked`);
  return sha256;
}

module.exports = { codeServerBuildSha256, codeServerSha256, findUpdates, getJson, startupExtensions };
