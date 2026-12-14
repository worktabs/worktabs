// Generate a reviewable pin diff. Never install or execute a candidate tool.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const AdmZip = require('adm-zip');
const semver = require('semver');
const { toolCredits } = require('../src/tool-credits');

const file = path.join(__dirname, '../src/harness/visualizers.json');
const maxBytes = 128 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const parts = [];
  let length = 0;
  for await (const part of response.body) {
    length += part.length;
    if (length > maxBytes) throw new Error('Download too large: ' + url);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function latest(id, get) {
  const json = async url => JSON.parse((await get(url)).toString('utf8'));
  const api = 'https://api.github.com/repos/' + toolCredits[id].repo;
  let version, commit;
  if (id === 'rungraph') {
    const pkg = await json('https://registry.npmjs.org/rungraph/latest');
    version = pkg.version;
    commit = pkg.gitHead;
  } else {
    const release = await json(api + '/releases/latest');
    if (release.draft || release.prerelease) throw new Error('Expected a stable release for ' + id);
    version = release.tag_name.replace(/^v/, '');
  }
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || semver.valid(version) !== version) {
    throw new Error('Invalid release version for ' + id);
  }
  // The release assets are addressed by version. Resolve the tag to an immutable
  // commit for the source link, including annotated tags.
  const ref = id === 'rungraph' ? commit : 'v' + version;
  if (id === 'rungraph' && !/^[0-9a-f]{40}$/.test(commit)) throw new Error('Missing npm gitHead');
  const { sha } = await json(api + '/commits/' + ref);
  if (!/^[0-9a-f]{40}$/.test(sha) || (id === 'rungraph' && sha !== commit)) throw new Error('Invalid source for ' + id);
  return { version, commit: sha };
}

// Read the expected member only, without writing upstream paths to disk.
function executable(archive, name, windows) {
  let data;
  if (windows) {
    const entries = new AdmZip(archive).getEntries().filter(e => e.entryName === name + '/zoe.exe');
    if (entries.length !== 1 || entries[0].header.size > maxBytes) throw new Error('Invalid Zoetrope zip');
    data = entries[0].getData();
  } else {
    data = execFileSync('tar', ['-xzOf', '-', name + '/zoe'], {
      input: archive, maxBuffer: maxBytes, timeout: 30000, windowsHide: true,
    });
  }
  if (!data.length) throw new Error('Missing Zoetrope executable');
  return hash(data);
}

async function pinRelease(id, current, source, get) {
  const repo = toolCredits[id].repo;
  const { version, commit } = source;
  if (id === 'zoetrope') {
    const platforms = {};
    for (const [platform, { target }] of Object.entries(current.platforms)) {
      const windows = platform === 'win32-x64';
      const name = 'zoetrope-' + version + '-' + target;
      const asset = name + (windows ? '.zip' : '.tar.gz');
      const data = await get(`https://github.com/${repo}/releases/download/v${version}/${asset}`);
      platforms[platform] = { target, archive: hash(data), executable: executable(data, name, windows) };
    }
    return { version, commit, platforms };
  }
  const url = id === 'office'
    ? `https://codeload.github.com/${repo}/tar.gz/${commit}`
    : `https://registry.npmjs.org/rungraph/-/rungraph-${version}.tgz`;
  return { version, commit, archive: hash(await get(url)) };
}

async function check(pins, get = download, verify = false) {
  const next = { ...pins };
  const changes = [];
  for (const [id, pin] of Object.entries(pins)) {
    const source = await latest(id, get);
    if (source.version === pin.version && source.commit !== pin.commit) throw new Error('Source changed for pinned ' + id);
    if (verify) {
      const actual = await pinRelease(id, pin, pin, get);
      if (JSON.stringify(actual) !== JSON.stringify(pin)) throw new Error('Checksum mismatch for ' + id);
    }
    if (!semver.gt(source.version, pin.version)) continue;
    const { repo, name } = toolCredits[id];
    next[id] = await pinRelease(id, pin, source, get);
    const url = `https://github.com/${repo}/compare/${pin.commit}...${source.commit}`;
    changes.push(`- [${name} ${pin.version} → ${source.version}](${url})`);
  }
  return { next, changes };
}

async function main() {
  const pins = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { next, changes } = await check(pins, download, process.argv.includes('--verify'));
  if (!changes.length) {
    console.log('All visualizers are up to date.');
    return;
  }
  const body = [
    '## Upstream changes', '', ...changes, '',
    'Review the linked source changes and release artifacts before merging.',
    'Check the viewer adapters and confirm the permissions and transcript scope still match the download prompts.',
    'The update job calculated the hashes without running the tools.',
  ].join('\n');
  console.log(body);
  if (process.argv.includes('--write')) {
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
    if (process.env.VISUALIZER_PR_BODY) fs.writeFileSync(process.env.VISUALIZER_PR_BODY, body + '\n');
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { check, executable };
