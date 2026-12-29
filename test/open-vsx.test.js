const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createOpenVsx } = require('../src/code-server/open-vsx');

const API = 'https://open-vsx.org/api';

// An Open VSX entry, as the query and version endpoints answer it.
function entry(version, { preRelease = false, platform = 'win32-x64', engine = '^1.96.2', bundled = [], namespace = 'openai', name = 'chatgpt' } = {}) {
  const file = `${namespace}.${name}-${version}@${platform}`;
  return { namespace, name, displayName: 'Codex', version, preRelease, targetPlatform: platform, engines: { vscode: engine },
    bundledExtensions: bundled.map((id) => ({ namespace: id.split('.')[0], extension: id.split('.')[1] })),
    files: { download: `https://cdn.example/${file}.vsix`, sha256: `https://cdn.example/${file}.sha256` } };
}

// A fetch that answers the URLs in `routes` (a value, or a function of nothing) and 404 otherwise.
function fakeFetch(routes) {
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    if (!(url in routes)) return new Response(JSON.stringify({ error: 'Extension not found' }), { status: 404 });
    const value = typeof routes[url] === 'function' ? routes[url]() : routes[url];
    return value instanceof Response ? value : new Response(JSON.stringify(value), { status: 200 });
  };
  return { fetch, asked };
}

const query = (id, platform) => `${API}/-/query?extensionId=${id}&targetPlatform=${platform}`;

test('the newest release is taken over newer-numbered pre-releases and versions that need a newer VS Code', async () => {
  const { fetch, asked } = fakeFetch({
    [query('openai.chatgpt', 'win32-x64')]: { extensions: [entry('26.51106.51428', { preRelease: true })] },
    [`${query('openai.chatgpt', 'win32-x64')}&includeAllVersions=true`]: { extensions: [
      entry('26.51106.51428', { preRelease: true }), entry('26.1200.1', { engine: '^1.200.0' }),
      entry('26.1021.22027'), entry('26.1106.51428', { bundled: ['openai.codex-audio'] }), entry('26.5908.1', { preRelease: true }),
    ] },
  });
  const release = await createOpenVsx({ fetch }).latestRelease('openai.chatgpt', 'win32-x64', '1.145.2');
  assert.equal(release.version, '26.1106.51428');
  assert.equal(release.id, 'openai.chatgpt');
  assert.deepEqual(release.bundled, ['openai.codex-audio']);
  assert.equal(release.page, 'https://open-vsx.org/extension/openai/chatgpt');
  assert.equal(asked.length, 2);
});

test('the latest version is used without the full list when it is a usable release', async () => {
  const { fetch, asked } = fakeFetch({ [query('anthropic.claude-code', 'linux-x64')]: { extensions: [entry('2.1.322', { namespace: 'anthropic', name: 'claude-code', platform: 'linux-x64' })] } });
  assert.equal((await createOpenVsx({ fetch }).latestRelease('anthropic.claude-code', 'linux-x64', '1.145.2')).version, '2.1.322');
  assert.equal(asked.length, 1);
});

test('an extension published once for every platform is found as universal', async () => {
  const { fetch } = fakeFetch({ [query('openai.codex-audio', 'universal')]: { extensions: [entry('26.1106.51428', { platform: 'universal', name: 'codex-audio' })] } });
  const release = await createOpenVsx({ fetch }).latestRelease('openai.codex-audio', 'darwin-arm64', '1.145.2');
  assert.equal(release.targetPlatform, 'universal');
  assert.equal(await createOpenVsx({ fetch: fakeFetch({}).fetch }).latestRelease('acme.missing', 'win32-x64', '1.145.2'), null);
  // Platform builds that are only pre-releases, or need a newer VS Code, do not hide a universal release.
  const platformQuery = query('acme.tool', 'win32-x64');
  const mixed = fakeFetch({
    [platformQuery]: { extensions: [entry('3.0.0', { namespace: 'acme', name: 'tool', preRelease: true })] },
    [`${platformQuery}&includeAllVersions=true`]: { extensions: [entry('3.0.0', { namespace: 'acme', name: 'tool', preRelease: true }), entry('2.5.0', { namespace: 'acme', name: 'tool', engine: '^1.200.0' })] },
    [query('acme.tool', 'universal')]: { extensions: [entry('2.0.0', { namespace: 'acme', name: 'tool', platform: 'universal' })] },
  });
  assert.equal((await createOpenVsx({ fetch: mixed.fetch }).latestRelease('acme.tool', 'win32-x64', '1.145.2')).version, '2.0.0');
});

test('a pack member is taken at the pack version for the platform, else universal, and never as a pre-release', async () => {
  const { fetch } = fakeFetch({
    [`${API}/openai/codex-audio/universal/26.1021.22027`]: entry('26.1021.22027', { platform: 'universal', name: 'codex-audio' }),
    [`${API}/openai/codex-audio/universal/26.51106.51428`]: entry('26.51106.51428', { platform: 'universal', name: 'codex-audio', preRelease: true }),
  });
  const openVsx = createOpenVsx({ fetch });
  assert.equal((await openVsx.releaseOf('openai.codex-audio', '26.1021.22027', 'win32-x64')).version, '26.1021.22027');
  assert.equal(await openVsx.releaseOf('openai.codex-audio', '26.51106.51428', 'win32-x64'), null);
  assert.equal(await openVsx.releaseOf('openai.codex-audio', '1.0.0', 'win32-x64'), null);
});

test('a download is kept only when it matches the published SHA-256, and reports its progress', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-openvsx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const payload = Buffer.from('a complete VSIX payload');
  const sum = crypto.createHash('sha256').update(payload).digest('hex');
  const release = { ...entry('26.1106.51428'), name: 'Codex', version: '26.1106.51428', download: 'https://cdn.example/codex.vsix', sha256: 'https://cdn.example/codex.sha256' };
  const progress = [];
  const good = fakeFetch({
    [release.sha256]: () => new Response(`${sum}  codex.vsix\n`),
    [release.download]: () => new Response(payload, { headers: { 'content-length': String(payload.length) } }),
  });
  const file = path.join(root, 'codex.vsix');
  await createOpenVsx({ fetch: good.fetch }).download(release, file, { onProgress: (mb, total) => progress.push([mb, total]) });
  assert.deepEqual(fs.readFileSync(file), payload);
  assert.ok(progress.length >= 1);
  assert.equal(fs.existsSync(`${file}.part`), false);

  const broken = fakeFetch({
    [release.sha256]: () => new Response(`${'0'.repeat(64)}\n`),
    [release.download]: () => new Response(payload),
  });
  const other = path.join(root, 'broken.vsix');
  await assert.rejects(createOpenVsx({ fetch: broken.fetch }).download(release, other), /does not match its checksum/);
  assert.deepEqual(fs.readdirSync(root), ['codex.vsix']);

  const noSum = fakeFetch({ [release.sha256]: () => new Response('not found'), [release.download]: () => new Response(payload) });
  await assert.rejects(createOpenVsx({ fetch: noSum.fetch }).download(release, other), /no checksum/);
  const gone = fakeFetch({ [release.sha256]: () => new Response(sum), [release.download]: () => new Response('', { status: 503 }) });
  await assert.rejects(createOpenVsx({ fetch: gone.fetch }).download(release, other), /HTTP 503/);
  assert.deepEqual(fs.readdirSync(root), ['codex.vsix']);
});

// ---- The minimum release age (#368)

const NOW = Date.parse('2026-12-19T00:00:00Z');
const daysAgo = (days) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();
const claude = (version, days, options = {}) => ({ ...entry(version, { namespace: 'anthropic', name: 'claude-code', ...options }), timestamp: daysAgo(days) });

test('the newest release at least the minimum age old is taken, not the latest', async () => {
  const platform = query('anthropic.claude-code', 'win32-x64');
  const { fetch, asked } = fakeFetch({
    [platform]: { extensions: [claude('2.1.353', 0.5)] },
    [`${platform}&includeAllVersions=true`]: { extensions: [
      claude('2.1.353', 0.5), claude('2.1.352', 1.5), claude('2.1.351', 2.5), claude('2.1.350', 2.6, { preRelease: true }), claude('2.1.349', 3),
    ] },
  });
  const openVsx = createOpenVsx({ fetch, now: () => NOW });
  const told = [];
  const release = await openVsx.latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 2, (waiting) => told.push(waiting));
  assert.equal(release.version, '2.1.351');
  assert.equal(release.published, daysAgo(2.5));
  // The newer release held back, for the log, and for Settings with when it is old enough (#414).
  assert.equal(release.heldBack, '2.1.353');
  assert.deepEqual(told, [{ version: '2.1.353', published: daysAgo(0.5), eligibleAt: NOW + 1.5 * 24 * 60 * 60 * 1000 }]);
  assert.equal(asked.length, 2);
  // Without a minimum, the latest is taken at once, from the small answer.
  const now = await openVsx.latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 0);
  assert.equal(now.version, '2.1.353');
  assert.equal(now.heldBack, undefined);
  assert.equal(asked.length, 3);
});

test('when no compatible release is old enough, the newest is told with when the oldest of them is (#396)', async () => {
  const platform = query('anthropic.claude-code', 'win32-x64');
  const { fetch } = fakeFetch({
    [platform]: { extensions: [claude('2.1.353', 0.5)] },
    [`${platform}&includeAllVersions=true`]: { extensions: [
      claude('2.1.353', 0.5), claude('2.1.352', 1.5, { preRelease: true }), claude('2.1.351', 3), claude('2.1.350', 4, { engine: '^1.999.0' }),
    ] },
  });
  const told = [];
  const openVsx = createOpenVsx({ fetch, now: () => NOW });
  assert.equal(await openVsx.latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 7, (waiting) => told.push(waiting)), null);
  // 2.1.351, three days old, is the first to reach seven days: in four days, not seven after the newest.
  assert.deepEqual(told, [{ version: '2.1.353', published: daysAgo(0.5), eligibleAt: NOW + 4 * 24 * 60 * 60 * 1000 }]);
  // No compatible release at all is not waiting.
  told.length = 0;
  assert.equal(await createOpenVsx({ fetch: fakeFetch({}).fetch }).latestRelease('acme.missing', 'win32-x64', '1.145.2', 7, (waiting) => told.push(waiting)), null);
  assert.deepEqual(told, []);
});

test('a latest release old enough needs no full list, and one with no time is never old enough', async () => {
  const platform = query('anthropic.claude-code', 'win32-x64');
  const old = fakeFetch({ [platform]: { extensions: [claude('2.1.340', 10)] } });
  assert.equal((await createOpenVsx({ fetch: old.fetch, now: () => NOW }).latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 7)).version, '2.1.340');
  assert.equal(old.asked.length, 1);
  const untimed = { ...claude('2.1.340', 10) };
  delete untimed.timestamp;
  const none = fakeFetch({ [platform]: { extensions: [untimed] }, [`${platform}&includeAllVersions=true`]: { extensions: [untimed] } });
  assert.equal(await createOpenVsx({ fetch: none.fetch, now: () => NOW }).latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 1), null);
});

test('platform builds that are all too new fall back to an old enough universal release', async () => {
  const platform = query('acme.tool', 'win32-x64');
  const tool = (version, days, platformName) => ({ ...entry(version, { namespace: 'acme', name: 'tool', platform: platformName }), timestamp: daysAgo(days) });
  const { fetch } = fakeFetch({
    [platform]: { extensions: [tool('3.0.0', 1, 'win32-x64')] },
    [`${platform}&includeAllVersions=true`]: { extensions: [tool('3.0.0', 1, 'win32-x64')] },
    [query('acme.tool', 'universal')]: { extensions: [tool('2.0.0', 30, 'universal')] },
  });
  const told = [];
  const release = await createOpenVsx({ fetch, now: () => NOW }).latestRelease('acme.tool', 'win32-x64', '1.145.2', 7, (waiting) => told.push(waiting));
  assert.equal(release.version, '2.0.0');
  assert.equal(release.targetPlatform, 'universal');
  // The platform build still waiting is told, as installing it without waiting would take it (#414).
  assert.equal(release.heldBack, '3.0.0');
  assert.deepEqual(told, [{ version: '3.0.0', published: daysAgo(1), eligibleAt: NOW + 6 * 24 * 60 * 60 * 1000 }]);
});

// The full list as Open VSX gives it: 100 entries a page, the highest version first.
const pages = (platform, entries, size = 100) => Object.fromEntries(Array.from({ length: Math.ceil(entries.length / size) }, (_, n) =>
  [`${platform}&includeAllVersions=true${n ? `&offset=${n * size}` : ''}`, { offset: n * size, totalSize: entries.length, extensions: entries.slice(n * size, (n + 1) * size) }]));

test('releases behind a page of pre-releases are found before an old universal one (#676)', async () => {
  const codex = (version, days, options = {}) => ({ ...entry(version, { platform: 'linux-x64', ...options }), timestamp: daysAgo(days) });
  const platform = query('openai.chatgpt', 'linux-x64');
  const previews = Array.from({ length: 99 }, (_, n) => codex(`26.5${String(1300 - n).padStart(4, '0')}.1`, n / 2, { preRelease: true }));
  const { fetch, asked } = fakeFetch({
    [platform]: { extensions: [previews[0]] },
    ...pages(platform, [...previews, codex('26.1218.102019', 0.5), codex('26.1218.51550', 5), codex('26.1218.42203', 6), ...Array.from({ length: 150 }, (_, n) => codex(`26.${1100 - n}.1`, 30 + n))]),
    [query('openai.chatgpt', 'universal')]: { extensions: [codex('0.4.78', 300, { platform: 'universal' })] },
  });
  const told = [];
  const release = await createOpenVsx({ fetch, now: () => NOW }).latestRelease('openai.chatgpt', 'linux-x64', '1.145.2', 2, (waiting) => told.push(waiting));
  assert.equal(release.version, '26.1218.51550');
  assert.equal(release.targetPlatform, 'linux-x64');
  // The one still waiting was on the page before.
  assert.equal(release.heldBack, '26.1218.102019');
  assert.equal(told[0].version, '26.1218.102019');
  // The third page and universal were not needed.
  assert.deepEqual(asked.map((url) => url.slice(platform.length)), ['', '&includeAllVersions=true', '&includeAllVersions=true&offset=100']);
});

test('all pages are read when no release is old enough, and an answer without an end stops', async () => {
  const platform = query('anthropic.claude-code', 'win32-x64');
  const { fetch } = fakeFetch({ [platform]: { extensions: [claude('2.1.300', 0.5)] },
    ...pages(platform, Array.from({ length: 120 }, (_, n) => claude(`2.1.${300 - n}`, 0.5 + n / 100))) });
  const told = [];
  assert.equal(await createOpenVsx({ fetch, now: () => NOW }).latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 7, (waiting) => told.push(waiting)), null);
  // The oldest is on the second page: it is the first to reach the age.
  assert.equal(told[0].version, '2.1.300');
  assert.equal(Math.round((told[0].eligibleAt - NOW) / 36e5), Math.round((7 - 1.69) * 24));
  let count = 0;
  const endless = async () => { count++; return new Response(JSON.stringify({ totalSize: 1e9, extensions: [claude('2.1.300', 0.5)] })); };
  assert.equal(await createOpenVsx({ fetch: endless, now: () => NOW }).latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 7), null);
  assert.ok(count < 50, `${count} requests`);
});

test('a page that cannot be read fails the lookup instead of taking an older universal release', async () => {
  const platform = query('openai.chatgpt', 'win32-x64');
  const { fetch } = fakeFetch({
    [platform]: { extensions: [entry('26.51300.1', { preRelease: true })] },
    ...pages(platform, Array.from({ length: 150 }, (_, n) => entry(`26.${51300 - n}.1`, { preRelease: true }))),
    [`${platform}&includeAllVersions=true&offset=100`]: () => new Response('busy', { status: 503 }),
    [query('openai.chatgpt', 'universal')]: { extensions: [entry('0.4.78', { platform: 'universal' })] },
  });
  await assert.rejects(createOpenVsx({ fetch }).latestRelease('openai.chatgpt', 'win32-x64', '1.145.2'), /HTTP 503/);
});

test('a failure to read the version times fails the lookup instead of taking the latest', async () => {
  const platform = query('anthropic.claude-code', 'win32-x64');
  const { fetch } = fakeFetch({
    [platform]: { extensions: [claude('2.1.353', 0.5)] },
    [`${platform}&includeAllVersions=true`]: () => new Response('busy', { status: 503 }),
  });
  await assert.rejects(createOpenVsx({ fetch, now: () => NOW }).latestRelease('anthropic.claude-code', 'win32-x64', '1.145.2', 2), /HTTP 503/);
});
