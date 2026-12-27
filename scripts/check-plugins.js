// @ts-check
// This check runs before npm ci. Keep it independent of both the app and the plugin.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UPSTREAM = 'https://github.com/michael-denyer/pstack-claude';
const DIRECTORY = 'plugins/pstack';
const CATALOGS = ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json'];

// The entire project TOML is two short tables. Review any extension of that scope explicitly.
const CODEX = `[marketplaces.worktabs]
source_type = "local"
source = "."

[plugins."pstack@worktabs"]
enabled = true`;

/** @param {(file: string) => string} read */
function approvedPin(read) {
  const pins = CATALOGS.map((file) => {
    const catalog = JSON.parse(read(file));
    const [plugin] = catalog.plugins;
    assert.equal(catalog.name, 'worktabs', file);
    assert(catalog.plugins.length === 1 && plugin.name === 'pstack', `Expected only pstack in ${file}`);
    const { sha } = plugin.source;
    assert.match(sha, /^[a-f0-9]{40}$/, `Pin a full commit SHA in ${file}`);
    assert.deepEqual({ ...plugin.source, path: plugin.source.path.replace(/^\.\//, '') }, {
      source: 'git-subdir', url: `${UPSTREAM}.git`, path: DIRECTORY, sha,
    }, `Unapproved plugin source in ${file}`);
    return sha;
  });
  assert.equal(pins[0], pins[1], 'Pin the same pstack commit for both clients');
  const settings = JSON.parse(read('.claude/settings.json'));
  assert.deepEqual(settings.enabledPlugins, { 'pstack@worktabs': true }, 'Unexpected Claude Code plugins');
  assert.deepEqual(settings.extraKnownMarketplaces, {
    worktabs: { source: { source: 'directory', path: './' } },
  }, 'Unexpected Claude Code marketplaces');
  assert.equal(read('.codex/config.toml').replaceAll('\r\n', '\n').trim(), CODEX, 'Unexpected Codex project configuration');
  return pins[0];
}

/** @param {string[]} args @param {string} [cwd] */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 90000, maxBuffer: 8 * 1024 * 1024 });
}

/** @param {string} before @param {string} after */
function changes(before, after) {
  // Never check out the proposed plugin. Read both trees by object ID, including for rollbacks.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktabs-pstack-'));
  try {
    git(['init', '--quiet', '--bare'], dir);
    git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', `${UPSTREAM}.git`, before, after], dir);
    for (const sha of [before, after]) {
      assert.equal(git(['cat-file', '-t', sha], dir).trim(), 'commit', `Invalid pstack commit ${sha}`);
      assert.equal(git(['cat-file', '-t', `${sha}:${DIRECTORY}`], dir).trim(), 'tree', `Missing ${DIRECTORY} at ${sha}`);
    }
    const fields = git(['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
      `${before}:${DIRECTORY}`, `${after}:${DIRECTORY}`], dir).split('\0');
    const groups = new Map();
    for (let i = 0; i < fields.length - 1; i += 2) {
      const file = fields[i + 1];
      const category = categoryOf(file);
      if (!groups.has(category)) groups.set(category, []);
      // Percent-encode Markdown delimiters, newlines and invisible controls in upstream filenames.
      const name = file.replace(/[^a-zA-Z0-9./_-]/gu, (c) => encodeURIComponent(c));
      groups.get(category).push(`- ${fields[i]} \`${name}\``);
    }
    return [...groups].sort().map(([kind, files]) => `### ${kind} (${files.length})\n\n${files.join('\n')}`).join('\n\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** @param {string} file */
function categoryOf(file) {
  if (/(^|\/)hooks?(\/|\.)/i.test(file)) return '1. Startup and other hooks';
  if (/(^|\/)(package(-lock)?\.json|requirements.*\.txt|pyproject\.toml|[^/]*lock(\.yaml)?$)/i.test(file)) return '2. Dependencies';
  if (/plugin\.json|permission|\.mcp\.json|settings\.json/i.test(file)) return '2. Manifests and permissions';
  if (/\.md$/i.test(file)) return '2. Skill instructions and playbooks';
  if (/(^|\/)scripts\/|\.(?:[mc]?[jt]s|ps1|sh|py|cmd|bat|awk)$/i.test(file)) return '2. Scripts';
  return '3. Other plugin files';
}

/** @param {string} text */
function report(text) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
  else console.log(text);
}

/** @param {string} file */
function needsReview(file) {
  return /(^|\/)\.(agents|claude|claude-plugin|codex)\//.test(file)
    || /(^|\/)(AGENTS(\.override)?|CLAUDE(\.local)?)\.md$/.test(file)
    || file.startsWith('.github/workflows/')
    || file === 'scripts/check-plugins.js' || file === 'test/pstack.test.js';
}

/** @param {string} base @param {string} head */
function review(base, head) {
  const start = git(['merge-base', base, head]).trim();
  const files = git(['diff', '--name-only', '-z', '--no-renames', start, head]).split('\0');
  if (files.some(needsReview)) {
    report(`## Agent configuration review

- [ ] Confirm approved plugin sources and matching full commit pins.
- [ ] Review upstream changes for any updated pin, including Markdown instructions.
- [ ] Check new commands, downloads, permissions and startup hooks.
- [ ] Record the reason for each change and the verification results in the PR.
- [ ] Confirm both Codex reviews on the current PR head before merging.
`);
  }
  const after = approvedPin((file) => git(['show', `${head}:${file}`]));
  if (!files.some((file) => CATALOGS.includes(file))) return;
  // A base with neither catalog has no earlier pin: a branch taken from before pstack was adopted.
  // With only one of them it is broken, and approvedPin fails on the missing one.
  if (!git(['ls-tree', '--full-tree', '--name-only', start, '--', ...CATALOGS]).trim()) {
    report(`## pstack adoption

The base has no plugin catalog, so there is no earlier pin to compare with. Review all of [\`${DIRECTORY}\` at \`${after}\`](${UPSTREAM}/tree/${after}/${DIRECTORY}), unless another branch already approved this commit.
`);
    return;
  }
  const before = approvedPin((file) => git(['show', `${start}:${file}`]));
  if (before === after) return;

  report(`## pstack update

[Compare upstream commits](${UPSTREAM}/compare/${before}..${after})

- Previous commit \`${before}\`
- Proposed commit \`${after}\`

Review \`${DIRECTORY}\` in priority order. A, M, D and T mean added, modified, deleted and changed file type.
`);
  try {
    const summary = changes(before, after) || 'No files changed in the plugin directory.';
    assert(Buffer.byteLength(summary) < 1000000, 'Plugin diff exceeds the Actions summary limit');
    report(summary);
  } catch (error) {
    report('**Blocked.** Could not verify both plugin trees. See the job log.');
    throw error;
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 0) approvedPin((file) => fs.readFileSync(file, 'utf8'));
  else if (args.length === 2) review(args[0], args[1]);
  else throw new Error('Usage: node scripts/check-plugins.js [base head]');
}

module.exports = { approvedPin };
