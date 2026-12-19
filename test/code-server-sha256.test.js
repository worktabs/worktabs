// The SHA-256 of the builds of the code-server version the app is tested with (#368).
const assert = require('node:assert/strict');
const test = require('node:test');
const { DEFAULTS } = require('../src/config');
const { BUILD_SHA256, trustedBuildSha256 } = require('../src/code-server/code-server-sha256');

test('the app has the SHA-256 of every build of its tested code-server version', () => {
  // Update BUILD_SHA256 when codeServerVersion changes.
  for (const build of ['linux-amd64', 'linux-arm64', 'macos-amd64', 'macos-arm64', 'windows-amd64']) {
    assert.match(BUILD_SHA256[`code-server-${DEFAULTS.codeServerVersion}-${build}`] || '', /^[0-9a-f]{64}$/, build);
  }
});

test('the app\'s own SHA-256 comes before a recorded one, and an unknown build has none', () => {
  const name = `code-server-${DEFAULTS.codeServerVersion}-windows-amd64`;
  assert.equal(trustedBuildSha256(name, { [name]: 'f'.repeat(64) }), BUILD_SHA256[name]);
  assert.equal(trustedBuildSha256('code-server-9.9.9-linux-amd64', { 'code-server-9.9.9-linux-amd64': 'f'.repeat(64) }), 'f'.repeat(64));
  assert.equal(trustedBuildSha256('code-server-9.9.9-linux-amd64'), '');
  assert.equal(trustedBuildSha256('constructor', {}), '');
});
