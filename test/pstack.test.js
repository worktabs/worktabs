const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { approvedPin } = require('../scripts/check-plugins');
const { git, makeRepo, tempDir } = require('./support');

const ROOT = path.join(__dirname, '..');
const CATALOGS = ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json'];
const CLAUDE = '.claude/settings.json';
const CODEX = '.codex/config.toml';

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

test('the checked-in project settings and catalogs select only the approved pstack source', () => {
  assert.match(approvedPin(read), /^[a-f0-9]{40}$/);
});

test('matching client catalogs cannot substitute another source or enable extra plugins', () => {
  for (const patch of [
    { url: 'https://github.com/another-owner/pstack-claude.git' },
    { url: 'https://github.com/michael-denyer/pstack-claude-kit.git' },
    { source: 'url' }, { path: 'plugins/other' }, { ref: 'main' }, { sha: 'abc123' },
  ]) {
    assert.throws(() => approvedPin((file) => {
      if (!CATALOGS.includes(file)) return read(file);
      const catalog = JSON.parse(read(file));
      Object.assign(catalog.plugins[0].source, patch);
      return JSON.stringify(catalog);
    }), /Unapproved plugin source|full commit SHA/);
  }
  function reject(name, change, reason) {
    assert.throws(() => approvedPin((file) => file === name ? change(read(file)) : read(file)), reason);
  }
  for (const file of CATALOGS) {
    reject(file, (s) => s.replace(/"[a-f0-9]{40}"/, `"${'f'.repeat(40)}"`), /same pstack commit/);
    reject(file, (s) => s.replace('"plugins": [', '"plugins": [{"name":"other"},'), /only pstack/);
  }
  reject(CLAUDE, (s) => s.replace('"enabledPlugins": {', '"enabledPlugins": {"extra":true,'), /Claude Code plugins/);
  reject(CLAUDE, (s) => s.replace('"directory"', '"github"'), /Claude Code marketplaces/);
  reject(CODEX, (s) => s + '\n[marketplaces.extra]\nsource = "."', /Codex project/);
  reject(CODEX, (s) => s + '\n[plugins."other@worktabs"]\nenabled = true', /Codex project/);
});

function write(repo, file, text) {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function commit(repo) {
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'test: update fixture');
  return git(repo, 'rev-parse', 'HEAD');
}

function pin(repo, sha) {
  for (const file of CATALOGS) {
    const catalog = JSON.parse(read(file));
    catalog.plugins[0].source.sha = sha;
    write(repo, file, JSON.stringify(catalog));
  }
}

function fixture(t, initial, missing = []) {
  const root = tempDir(t);
  const repo = makeRepo(root);
  pin(repo, initial);
  for (const file of [CLAUDE, CODEX]) write(repo, file, read(file));
  for (const file of missing) fs.rmSync(path.join(repo, file));
  const base = commit(repo);
  const summary = path.join(root, 'summary.md');
  function run(upstream, expectSuccess = true) {
    // The real CLI uses the production HTTPS origin. Only this child can map it to a local fixture.
    const env = { ...process.env, GITHUB_STEP_SUMMARY: summary, GIT_ALLOW_PROTOCOL: 'file' };
    if (upstream) {
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = `url.${pathToFileURL(upstream).href}.insteadOf`;
      env.GIT_CONFIG_VALUE_0 = 'https://github.com/michael-denyer/pstack-claude.git';
    }
    fs.writeFileSync(summary, '');
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-plugins.js'), base, 'HEAD'],
      { cwd: repo, encoding: 'utf8', env });
    assert.equal(result.status, expectSuccess ? 0 : 1, result.stderr);
    return fs.readFileSync(summary, 'utf8');
  }
  return { repo, run };
}

test('ordinary PRs skip the checklist and nested instructions trigger it without upstream access', (t) => {
  const { repo, run } = fixture(t, approvedPin(read));
  write(repo, 'src/example.js', '');
  commit(repo);
  assert.equal(run(), '');
  write(repo, 'src/AGENTS.md', 'Rules');
  commit(repo);
  const summary = run();
  assert.match(summary, /Agent configuration review/);
  assert.match(summary, /both Codex reviews/);
  assert.doesNotMatch(summary, /pstack update/);
});

test('a Claude hook change alone prompts review without fetching pstack', (t) => {
  const { repo, run } = fixture(t, approvedPin(read));
  const settings = JSON.parse(read(CLAUDE));
  settings.hooks.SessionStart[0].hooks[0].command = 'echo changed';
  write(repo, CLAUDE, JSON.stringify(settings));
  commit(repo);
  const summary = run();
  assert.match(summary, /Agent configuration review/);
  assert.doesNotMatch(summary, /pstack update/);
});

test('a pin update compares only the two plugin trees and renders filenames as data', (t) => {
  const upstream = makeRepo(tempDir(t));
  write(upstream, 'plugins/pstack/skills/example/SKILL.md', 'first');
  const before = commit(upstream);
  write(upstream, 'plugins/pstack/skills/example/SKILL.md', 'second');
  write(upstream, 'plugins/pstack/hooks/session-start.sh', 'exit 1');
  write(upstream, 'plugins/pstack/package.json', '{}');
  write(upstream, 'plugins/pstack/.claude-plugin/plugin.json', '{}');
  write(upstream, 'plugins/pstack/scripts/file`name.js', 'throw Error()');
  write(upstream, 'outside.js', '');
  const after = commit(upstream);
  const { repo, run } = fixture(t, before);
  pin(repo, after);
  commit(repo);
  const summary = run(upstream);
  assert.ok(summary.includes(`/compare/${before}..${after}`));
  assert.match(summary, /Startup and other hooks/);
  assert.match(summary, /Dependencies/);
  assert.match(summary, /Manifests and permissions/);
  assert.match(summary, /Skill instructions and playbooks/);
  assert.match(summary, /M `skills\/example\/SKILL.md`/);
  assert.match(summary, /A `scripts\/file%60name.js`/);
  assert.doesNotMatch(summary, /outside.js/);
});

test('missing upstream evidence blocks a changed pin', (t) => {
  const upstream = makeRepo(tempDir(t));
  const before = git(upstream, 'rev-parse', 'HEAD');
  write(upstream, 'plugins/pstack/package.json', '{}');
  const { repo, run } = fixture(t, before);
  pin(repo, commit(upstream));
  commit(repo);
  assert.match(run(upstream, false), /Blocked/);
});

test('a base from before pstack was adopted has no pin to compare, but the new pin must be approved', (t) => {
  const sha = approvedPin(read);
  const { repo, run } = fixture(t, sha, CATALOGS);
  pin(repo, sha);
  commit(repo);
  const summary = run();
  assert.match(summary, /Agent configuration review/);
  assert.match(summary, /pstack adoption/);
  assert.ok(summary.includes(`/tree/${sha}/plugins/pstack`));
  pin(repo, 'main');
  commit(repo);
  run(undefined, false);
});

test('a base with only one of the two catalogs is refused', (t) => {
  for (const file of CATALOGS) {
    const sha = approvedPin(read);
    const { repo, run } = fixture(t, sha, [file]);
    pin(repo, sha);
    commit(repo);
    assert.doesNotMatch(run(undefined, false), /pstack adoption/);
  }
});
