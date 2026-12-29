// Releases on Open VSX, read from its API, and downloading them as snapshots (#54). The fetch is
// injected: main.js gives Electron's net.fetch, which follows the system proxy, and the tests a
// fake. Only releases are taken, never pre-releases: Codex numbers its pre-releases 26.5xxxx,
// above its releases (26.1xxx), so a version comparison alone would pick them.
const crypto = require('crypto');
const fs = require('fs');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const semver = require('semver');
const { t } = require('../i18n');
const { DAY, oldEnough } = require('./release-age');

const API = 'https://open-vsx.org/api';
// As for any import: a VSIX is read whole, and Node cannot read 2 GiB or more into one buffer.
const MAX_DOWNLOAD_BYTES = 2 * 1024 ** 3 - 1;
// Pages of 100 versions read at most, in case an answer never says that it is the last. The
// agents have two to four (December 2026).
const MAX_PAGES = 20;

/**
 * @typedef {{ kind: 'openvsx', id: string, name: string, version: string, targetPlatform: string, download: string,
 *   sha256: string, bundled: string[], page: string, published: string, heldBack?: string }} Release
 * @typedef {{ version: string, published: string, eligibleAt: number | null }} Waiting The newest compatible
 *   release when none is old enough yet, and when the first of them will be (null: no time).
 * @typedef {(url: string, options?: { signal?: AbortSignal }) => Promise<Response>} Fetch
 */

// VS Code checks engines.vscode the same way when it installs (validateBatch does too).
function engineAccepts(range, vscode) {
  return typeof range === 'string' && semver.validRange(range) !== null && semver.satisfies(vscode, range, { includePrerelease: true });
}

/** @param {any} entry @returns {Release} */
function release(entry) {
  return {
    // What ExtensionImports.stage downloads, rather than copying or packing.
    kind: 'openvsx',
    id: `${entry.namespace}.${entry.name}`.toLowerCase(),
    name: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : `${entry.namespace}.${entry.name}`,
    version: entry.version,
    targetPlatform: entry.targetPlatform || 'universal',
    download: entry.files?.download,
    sha256: entry.files?.sha256,
    bundled: (entry.bundledExtensions || []).map((item) => `${item.namespace}.${item.extension}`.toLowerCase()),
    page: `https://open-vsx.org/extension/${entry.namespace}/${entry.name}`,
    // When Open VSX published this version (its `timestamp`), for the minimum release age.
    published: typeof entry.timestamp === 'string' ? entry.timestamp : '',
  };
}

/** @param {{ fetch: Fetch, timeout?: number, now?: () => number }} options */
function createOpenVsx({ fetch, timeout = 20000, now = Date.now }) {
  async function get(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res;
  }

  // The answer of a query, or no extensions when there is no such extension (the API answers
  // that with an empty list, but a 404 means the same).
  /** @returns {Promise<any>} */
  async function json(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (res.status === 404) return { extensions: [] };
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  }

  // The newest release of `id` for `target` whose engines.vscode accepts `vscode` and that Open
  // VSX published at least `minimumDays` ago (release-age.js), or null. An extension built once
  // for every platform is published as universal, which a query for a platform does not return,
  // so universal is asked next, also when the platform builds are only pre-releases, need a newer
  // VS Code, or are all too new. The full version list is large (about 1 MB), so it is read only
  // when the latest version does not qualify. It carries each version's time, so the age needs no
  // request per version. It comes in pages, the highest version first, so the pages are read up to
  // the first with a release to take: Codex's pre-releases have the higher numbers and can fill a
  // page by themselves (#676). `heldBack` names a newer release that is not old enough yet.
  // When compatible releases exist but none is old enough, `onWaiting` is told the newest of them
  // and when the oldest of them reaches the age: the first that will install. When an older one
  // is old enough, it is told the newest one still waiting and when that one will be (#414).
  /** @param {(waiting: Waiting) => void} [onWaiting] @returns {Promise<Release | null>} */
  async function latestRelease(id, target, vscode, minimumDays = 0, onWaiting = undefined) {
    const at = now();
    // Compatible releases that are all too new, of the platform and of universal.
    const young = [];
    // The release taken, with the newest compatible one still waiting that is newer, if any: of
    // this platform, or of the platform before universal.
    const take = (found, waiting) => {
      const newer = semver.valid(found.version) ? waiting.filter((entry) => semver.gt(entry.version, found.version)) : [];
      if (!newer.length) return release(found);
      const held = newer.reduce((a, b) => (semver.gt(b.version, a.version) ? b : a));
      const time = Date.parse(held.timestamp);
      onWaiting?.({ version: held.version, published: release(held).published, eligibleAt: Number.isFinite(time) ? time + minimumDays * DAY : null });
      return { ...release(found), heldBack: held.version };
    };
    for (const platform of [target, 'universal']) {
      const query = `${API}/-/query?extensionId=${encodeURIComponent(id)}&targetPlatform=${platform}`;
      const usable = (entry) => !entry.preRelease && entry.files?.download && engineAccepts(entry.engines?.vscode, vscode);
      const aged = (entry) => oldEnough(entry.timestamp, minimumDays, at);
      const latest = (await json(query)).extensions || [];
      if (!latest.length) continue;
      if (usable(latest[0]) && aged(latest[0])) return take(latest[0], young);
      for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
        const answer = await json(`${query}&includeAllVersions=true${offset ? `&offset=${offset}` : ''}`);
        const all = answer.extensions || [];
        const newest = all.filter((entry) => usable(entry) && semver.valid(entry.version)).sort((a, b) => semver.rcompare(a.version, b.version));
        const found = newest.find(aged);
        if (found) return take(found, [...young, ...newest]);
        young.push(...newest);
        offset += all.length;
        if (!all.length || !(answer.totalSize > offset)) break;
      }
    }
    if (young.length && onWaiting) {
      const newest = young.reduce((a, b) => (semver.gt(b.version, a.version) ? b : a));
      const times = young.map((entry) => Date.parse(entry.timestamp)).filter(Number.isFinite);
      onWaiting({ version: newest.version, published: release(newest).published, eligibleAt: times.length ? Math.min(...times) + minimumDays * DAY : null });
    }
    return null;
  }

  // `version` of `id` for `target` (or universal), when it is a release; else null. The members
  // of an extension pack are taken at the version of the pack where they have one.
  /** @returns {Promise<Release | null>} */
  async function releaseOf(id, version, target) {
    const [namespace, name] = id.split('.');
    for (const platform of [target, 'universal']) {
      const res = await fetch(`${API}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${platform}/${encodeURIComponent(version)}`, { signal: AbortSignal.timeout(timeout) });
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`${id} ${version}: HTTP ${res.status}`);
      const entry = /** @type {any} */ (await res.json());
      if (entry.error) continue;
      return entry.preRelease || !entry.files?.download ? null : release(entry);
    }
    return null;
  }

  // Downloads `item`'s VSIX to `file`, checked against the SHA-256 that Open VSX publishes beside
  // it. The checksum comes from the same server, so it catches a broken or cut download, not a
  // server that serves something else. onProgress(receivedMB, totalMB).
  /** @param {Release} item @param {string} file @param {{ onProgress?: (mb: number, totalMb: number) => void }} [options] */
  async function download(item, file, { onProgress = () => {} } = {}) {
    const expected = (await (await get(item.sha256)).text()).trim().split(/\s+/)[0].toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(t('Open VSX has no checksum for {name} {version}.', { name: item.name, version: item.version }));
    // No timeout: a large file on a slow line takes minutes (380 MB took up to 8 minutes).
    const res = await fetch(item.download);
    if (!res.ok || !res.body) throw new Error(t('Could not download {name} {version} from Open VSX (HTTP {status}).', { name: item.name, version: item.version, status: res.status }));
    const total = Number(res.headers.get('content-length')) || 0;
    if (total > MAX_DOWNLOAD_BYTES) throw new Error(t('The extension archive is too large.'));
    const hash = crypto.createHash('sha256');
    let received = 0;
    const partial = `${file}.part`;
    try {
      await pipeline(Readable.fromWeb(/** @type {any} */ (res.body)), new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > MAX_DOWNLOAD_BYTES) return callback(new Error(t('The extension archive is too large.')));
          hash.update(chunk);
          onProgress(received / 2 ** 20, total / 2 ** 20);
          callback(null, chunk);
        },
      }), fs.createWriteStream(partial));
      if (hash.digest('hex') !== expected) throw new Error(t('The download of {name} {version} from Open VSX does not match its checksum.', { name: item.name, version: item.version }));
      fs.renameSync(partial, file);
    } finally {
      fs.rmSync(partial, { force: true });
    }
  }

  return { latestRelease, releaseOf, download };
}

module.exports = { createOpenVsx, engineAccepts };
