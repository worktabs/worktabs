const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { readDesign, designKey, frontMatter, tokens, userHomeFor, scriptName } = require('../src/harness/harness-design');
const { tempDir } = require('./support');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// A worktree and a home folder with a harness of each kind.
function makeHarness(t) {
  const dir = tempDir(t);
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  write(path.join(repo, 'CLAUDE.md'), '# Repo\n\n@AGENTS.md\n\nSee [the guide](docs/CLAUDE.md). Run `/review-loop` before a PR.\n`@not-an-import.md`\n');
  write(path.join(repo, 'AGENTS.md'), 'Shared guide.\nUse the sync-ja skill for Japanese.\n');
  write(path.join(repo, 'docs', 'CLAUDE.md'), 'Docs notes.\n');
  write(path.join(repo, 'src', 'deep', 'CLAUDE.md'), 'Deep notes.\n');
  write(path.join(repo, '.worktrees', 'other', 'CLAUDE.md'), 'Another worktree.\n');
  write(path.join(repo, 'vendor-repo', '.git'), 'gitdir: elsewhere\n');
  write(path.join(repo, 'vendor-repo', 'CLAUDE.md'), 'Another checkout.\n');
  write(path.join(repo, '.claude', 'rules', 'ts.md'), '---\npaths:\n  - "src/**/*.ts"\n  - "test/**/*.ts"\n---\nTypeScript rules.\n');
  write(path.join(repo, '.claude', 'rules', 'always.md'), 'Always.\n');
  write(path.join(repo, '.claude', 'skills', 'sync-ja', 'SKILL.md'), '---\nname: sync-ja\ndescription: Translate the docs.\n---\nSteps.\n');
  write(path.join(repo, '.claude', 'skills', 'review-loop', 'SKILL.md'), 'No front matter.\n');
  write(path.join(repo, '.claude', 'agents', 'reviewer.md'), '---\nname: code-reviewer\ndescription: Reviews.\n---\n');
  write(path.join(repo, '.claude', 'commands', 'greet.md'), 'Say hi.\n');
  write(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/after-edit.mjs"' }] }],
    Stop: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:4567/hook' }] }],
  } }));
  write(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
  write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' } } }));
  write(path.join(home, '.claude', 'CLAUDE.md'), 'User notes.\n');
  write(path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\n');
  write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: '~/bin/greet.sh' }] }] } }));
  return { repo, home };
}

test('a diamond of imports keeps both sources, a back edge and same-named files', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  write(path.join(repo, 'CLAUDE.md'), '@a/rules.md\n@b/rules.md');
  for (const folder of ['a', 'b']) write(path.join(repo, folder, 'rules.md'), '@../common.md');
  write(path.join(repo, 'common.md'), '@CLAUDE.md');
  const { nodes, edges } = await readDesign(repo, { home: path.join(dir, 'home') });
  assert.equal(nodes.length, 4);
  assert.equal(edges.length, 5);
  assert.deepEqual(edges.filter((e) => e.to === 'ctx:common.md').map((e) => e.from).sort(), ['ctx:a/rules.md', 'ctx:b/rules.md']);
  assert.ok(edges.some((e) => e.from === 'ctx:common.md' && e.to === 'ctx:CLAUDE.md'));
});

test('the design lists the instruction files, with imports, links, rules, and nested files', async (t) => {
  const { repo, home } = makeHarness(t);
  const { nodes, edges } = await readDesign(repo, { home });
  const context = Object.fromEntries(nodes.filter((n) => n.lane === 'context').map((n) => [n.key, [n.scope, n.how]]));
  assert.deepEqual(context, {
    'CLAUDE.md': ['repo', 'root'],
    'AGENTS.md': ['repo', 'import'],
    '~/.claude/CLAUDE.md': ['user', 'root'],
    '.claude/rules/always.md': ['repo', 'rule'],
    '.claude/rules/ts.md': ['repo', 'path-rule'],
    'docs/CLAUDE.md': ['repo', 'nested'],
    'src/deep/CLAUDE.md': ['repo', 'nested'],
  });
  assert.deepEqual(nodes.find((n) => n.key === '.claude/rules/ts.md').paths, ['src/**/*.ts', 'test/**/*.ts']);
  const agents = nodes.find((n) => n.key === 'AGENTS.md');
  assert.ok(agents.bytes > 0 && agents.tokens > 0);
  const kinds = edges.filter((e) => e.kind !== 'mention').map((e) => `${e.kind} ${e.from} -> ${e.to}`);
  assert.deepEqual(kinds.sort(), ['import ctx:CLAUDE.md -> ctx:AGENTS.md', 'link ctx:CLAUDE.md -> ctx:docs/CLAUDE.md']);
});

test('the design lists skills, subagents, commands, hooks, and MCP servers of the repository and the user', async (t) => {
  const { repo, home } = makeHarness(t);
  const { nodes } = await readDesign(repo, { home });
  const ids = (lane) => nodes.filter((n) => n.lane === lane).map((n) => `${n.scope} ${n.id}`).sort();
  assert.deepEqual(ids('skills'), ['repo mcp:github', 'repo skill:review-loop', 'repo skill:sync-ja', 'user skill:mine']);
  assert.equal(nodes.find((n) => n.name === 'code-reviewer').file, '.claude/agents/reviewer.md');
  assert.equal(nodes.find((n) => n.name === 'sync-ja').file, '.claude/skills/sync-ja/SKILL.md');
  assert.equal(nodes.find((n) => n.scope === 'local' && n.lane === 'hooks').file, '.claude/settings.local.json');
  assert.deepEqual(ids('commands'), ['repo agent:code-reviewer', 'repo command:greet']);
  // Hook IDs are the record's keys: the app's own loopback port is left out.
  assert.deepEqual(ids('hooks'), [
    'local hook:Stop\tsay done',
    'repo hook:PostToolUse\tnode "$CLAUDE_PROJECT_DIR/.claude/hooks/after-edit.mjs"',
    'repo hook:Stop\thttp://127.0.0.1:<port>/hook',
    'user hook:SessionStart\t~/bin/greet.sh',
  ]);
  const edit = nodes.find((n) => n.event === 'PostToolUse');
  assert.equal(edit.matcher, 'Edit|Write');
  assert.equal(edit.name, 'after-edit.mjs');
});

test('an instruction file that names a skill or command is linked to it, with the line', async (t) => {
  const { repo, home } = makeHarness(t);
  const { edges } = await readDesign(repo, { home });
  const mentions = edges.filter((e) => e.kind === 'mention').map((e) => `${e.from} -> ${e.to} @${e.line}`).sort();
  assert.deepEqual(mentions, ['ctx:AGENTS.md -> skill:sync-ja @2', 'ctx:CLAUDE.md -> skill:review-loop @5']);
});

test('a folder without a harness has an empty design', async (t) => {
  const dir = tempDir(t);
  assert.deepEqual(await readDesign(dir, { home: path.join(dir, 'nobody') }), { nodes: [], edges: [] });
});

test('front matter, token estimates, script names, and the home of a WSL folder', () => {
  assert.deepEqual(frontMatter('---\nname: a\npaths: ["x/**", \'y\']\nlist:\n  - one\n  - "two"\n---\nbody'),
    { name: 'a', paths: ['x/**', 'y'], list: ['one', 'two'] });
  assert.deepEqual(frontMatter('no front matter'), {});
  assert.equal(tokens('abcd'.repeat(10)), 10);
  assert.equal(tokens('日本語'), 3);
  assert.equal(scriptName('input=$(cat); node "$CLAUDE_PROJECT_DIR"/.claude/hooks/checks.js post-commit'), 'checks.js');
  assert.equal(scriptName('say done'), 'say done');
  assert.equal(userHomeFor('\\\\wsl.localhost\\Ubuntu\\home\\me\\src\\app', '/ignored'), '\\\\wsl.localhost\\Ubuntu\\home\\me');
  assert.equal(userHomeFor('\\\\wsl.localhost\\Ubuntu\\srv\\app', '/ignored'), '\\\\wsl.localhost\\Ubuntu\\root');
  assert.equal(userHomeFor(path.join('C:', 'src'), 'HOME'), 'HOME');
});

test('in WSL, a file in the distribution user\'s home is keyed from ~ as the record keys it', { skip: process.platform !== 'win32' && 'WSL paths are Windows paths' }, () => {
  const folder = '\\\\wsl.localhost\\Ubuntu\\home\\me\\src\\app';
  const home = 'C:\\Users\\me';
  assert.equal(designKey('\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\shared.md', folder, home), '~/.claude/shared.md');
  assert.equal(designKey('\\\\wsl.localhost\\Ubuntu\\home\\me\\src\\app\\docs\\a.md', folder, home), 'docs/a.md');
  assert.equal(designKey('\\\\wsl.localhost\\Ubuntu\\etc\\a.md', folder, home), '\\\\wsl.localhost\\Ubuntu\\etc\\a.md');
  assert.equal(designKey('C:\\Users\\me\\.claude\\a.md', 'C:\\src\\app', home), '~/.claude/a.md');
});

test('a WSL folder\'s design is read through the distribution\'s agent while it runs', async (t) => {
  const { wslDistro } = require('../src/wsl/wsl');
  const { fakeAgent } = require('./support');
  const root = tempDir(t);
  const fake = fakeAgent(root);
  const distro = wslDistro('WorktabsDesignTest');
  const saved = { agent: distro.agent, request: distro.request };
  t.after(() => Object.assign(distro, saved));
  distro.agent = fake.agent;
  distro.request = fake.request;
  const linux = (file) => path.join(root, ...file.split('/').filter(Boolean));
  write(linux('/home/me/src/app/CLAUDE.md'), '# App\n\n@~/.claude/shared.md\n');
  write(linux('/home/me/src/app/docs/CLAUDE.md'), 'Docs notes.\n');
  write(linux('/home/me/src/app/.claude/skills/ship/SKILL.md'), '---\nname: ship\n---\n');
  write(linux('/home/me/.claude/shared.md'), 'Shared.\n');
  write(linux('/home/me/.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
  const { nodes } = await readDesign('\\\\wsl.localhost\\WorktabsDesignTest\\home\\me\\src\\app', { home: path.join(root, 'windows-home') });
  assert.deepEqual(nodes.filter((n) => n.lane === 'context').map((n) => n.key).sort(), ['CLAUDE.md', 'docs/CLAUDE.md', '~/.claude/shared.md']);
  const skill = nodes.find((n) => n.id === 'skill:ship');
  assert.ok(skill?.available > 0);
  assert.ok(nodes.some((n) => n.id === 'hook:Stop\tsay done' && n.scope === 'user'));
  // Every read went to the agent, by Linux path, and each kind of read was used.
  assert.ok(fake.requests.every((r) => r.path.startsWith('/home/me/')));
  assert.deepEqual([...new Set(fake.requests.map((r) => r.op))].sort(), ['entries', 'read', 'stat']);
});
