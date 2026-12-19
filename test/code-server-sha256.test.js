// The SHA-256 of the builds of the code-server version the app is tested with (#368).
const assert = require('node:assert/strict');
const test = require('node:test');
const { DEFAULTS } = require('../src/config');
const { BUILD_SHA256 } = require('../src/code-server/code-server-sha256');

test('the app has the SHA-256 of every build of its tested code-server version', () => {
  // Update BUILD_SHA256 when codeServerVersion changes.
  for (const build of ['linux-amd64', 'linux-arm64', 'macos-amd64', 'macos-arm64', 'windows-amd64']) {
    assert.match(BUILD_SHA256[`code-server-${DEFAULTS.codeServerVersion}-${build}`] || '', /^[0-9a-f]{64}$/, build);
  }
});
