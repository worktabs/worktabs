// The SHA-256 of each build of the code-server version the app is tested with
// (DEFAULTS.codeServerVersion in config.js), from the digests GitHub reported for the release's
// assets when that version was chosen. The first download is checked against them without
// asking GitHub, and against what the files were then, not what they are now. Update them with
// codeServerVersion; a test checks that they cover it:
//   gh api repos/coder/code-server/releases/tags/v<version> --jq '.assets[] | [.name, .digest] | @tsv'
/** @type {Record<string, string>} Build name (without .tar.gz) -> lowercase hex SHA-256 */
const BUILD_SHA256 = {
  'code-server-4.139.1-linux-amd64': '53029be6c5781b7bca49b815fcc9a2a3fc111813ad8c9965b2c0f0d2985a0674',
  'code-server-4.139.1-linux-arm64': '0edb4b60d9c4744b2dd14b0911e3c2e6dd8c6f3c13bd58bda23ae744e59e7df1',
  'code-server-4.139.1-macos-amd64': '7b3e644460cdc08027d5d305f04117bffd554b6e7983eca568fe3e8048917670',
  'code-server-4.139.1-macos-arm64': 'be45844038d9c48f012e8a716765dc189432100b6fff801c93ab75ef36dbe8e6',
  'code-server-4.139.1-windows-amd64': 'bc89bee4caf393cfff7856bf52a815df347cf48bf290339fbbee5314f89c71ab',
};

const SHA256 = /^[0-9a-f]{64}$/;

// The `codeServerSha256` setting, which an update writes with codeServerVersion: build name ->
// SHA-256, keeping only entries of that form.
/** @returns {Record<string, string>} */
function normalizeBuildSha256(value) {
  /** @type {Record<string, string>} */
  const builds = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return builds;
  for (const [name, sha256] of Object.entries(value)) {
    if (/^code-server-[\w.-]+$/.test(name) && typeof sha256 === 'string' && SHA256.test(sha256.toLowerCase())) builds[name] = sha256.toLowerCase();
  }
  return builds;
}

// The trusted SHA-256 of build `name`: the app's own, else the one an update recorded, else ''.
/** @param {string} name @param {Record<string, string>} [recorded] */
function trustedBuildSha256(name, recorded = {}) {
  return (Object.hasOwn(BUILD_SHA256, name) && BUILD_SHA256[name]) || (Object.hasOwn(recorded, name) && recorded[name]) || '';
}

module.exports = { BUILD_SHA256, normalizeBuildSha256, trustedBuildSha256 };
