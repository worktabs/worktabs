// Finds a newer release of Worktabs itself on GitHub, and the file of it for this machine. The
// fetching is injected, so the tests run without Electron.
const semver = require('semver');

const REPO = 'worktabs/worktabs';
const PAGE_SIZE = 50;
const RELEASES = `repos/${REPO}/releases?per_page=${PAGE_SIZE}`;
const CHECKSUMS = 'SHA256SUMS.txt';

// The zip (on Linux, the tar.gz) the release workflow publishes for this machine, or null when it publishes none. The
// app updates itself from the zip, not the installer, on Windows too (docs/install.md).
function assetName(version, { platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'win32' && arch === 'x64') return `Worktabs-${version}-win.zip`;
  if (platform === 'darwin' && arch === 'arm64') return `Worktabs-${version}-arm64-mac.zip`;
  if (platform === 'linux' && arch === 'x64') return `Worktabs-${version}-x64-linux.tar.gz`;
  return null;
}

function isPreview(version) {
  return /^\d+\.\d+\.\d+-preview\.\d+$/.test(version);
}

// The newest release newer than `current`, as { version, notesUrl, asset: { name, url, size },
// checksumsUrl }, or null. Opting in adds preview builds to the stable candidates.
function newestRelease(releases, current, machine = {}, { previewReleases = false, returnToStable = false } = {}) {
  // Only an explicit return from a preview can lift the minimum version.
  const allowOlder = returnToStable && isPreview(current);
  let best = null;
  for (const release of releases || []) {
    if (release.draft) continue;
    const version = semver.valid(release.tag_name);
    if (!version || (!allowOlder && !semver.gt(version, current))) continue;
    // Require both the preview tag and GitHub flag. Neither alone can opt a stable user in.
    if (release.prerelease || semver.prerelease(version)) {
      if (returnToStable || !previewReleases || !release.prerelease || !isPreview(version) || release.tag_name !== `v${version}`) continue;
    }
    if (best && !semver.gt(version, best.version)) continue;
    const name = assetName(version, machine);
    const assets = release.assets || [];
    const zip = assets.find((asset) => asset.name === name);
    const sums = assets.find((asset) => asset.name === CHECKSUMS);
    if (!zip || !sums) continue;
    best = {
      version,
      notesUrl: release.html_url || `https://github.com/${REPO}/releases/tag/v${version}`,
      asset: { name, url: zip.browser_download_url, size: zip.size || 0 },
      checksumsUrl: sums.browser_download_url,
    };
  }
  return best;
}

// The releases, through gh when it is signed in to github.com (the account's own rate limit),
// else without signing in. `runGh(args)` resolves gh's output; `getJson(url)` fetches JSON.
async function fetchReleases({ runGh, getJson }) {
  // A run of previews can push the latest stable release off the first page, or vice versa.
  const releases = [];
  for (let page = 1; ; page++) {
    const route = page === 1 ? RELEASES : `${RELEASES}&page=${page}`;
    let batch;
    if (runGh) {
      try { batch = JSON.parse(await runGh(['api', route])); }
      catch { runGh = null; }
    }
    batch ??= await getJson(`https://api.github.com/${route}`);
    releases.push(...batch);
    if (batch.length < PAGE_SIZE) return releases;
  }
}

// The SHA-256 of `name` in a SHA256SUMS.txt (sha256sum's format), lowercase, or null.
function checksumOf(text, name) {
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2] === name) return match[1].toLowerCase();
  }
  return null;
}

module.exports = { assetName, checksumOf, fetchReleases, isPreview, newestRelease };
