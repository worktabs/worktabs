// A repository's harness as designed: the instruction files, rules, skills, subagents, commands,
// hooks, and MCP servers its files and the user's settings declare, as nodes and edges. The
// Harness tab (#107) lays this over what the record (harness-record.js) observed, so the keys
// here match the record's: paths as shownPath() keeps them, hooks as `<event>\t<command>`.
//
// Reads files only, asynchronously: a folder in WSL is read through the distribution's agent, or
// through \\wsl.localhost when none runs (wsl-files.js), where a read waits for the distribution.
// Runs no Electron code, so the tests can load it.
const path = require('path');
const { parseLinuxPath, windowsPath } = require('../wsl/wsl');
const files = require('../wsl/wsl-files');
const { shownPath, shownCommand } = require('./harness-record');

// Folders not searched for nested CLAUDE.md files: tools' output, and other checkouts.
const SKIP = new Set(['.git', 'node_modules', '.worktrees', 'worktrees', 'dist', 'build', 'out', 'target', 'vendor', '.venv', 'venv', '__pycache__']);
const NESTED_DEPTH = 3;
const NESTED_FOLDERS = 2000;

/**
 * @typedef {{ id: string, lane: 'context'|'commands'|'skills'|'hooks', scope: 'repo'|'local'|'user',
 *   name: string, file?: string, key?: string, how?: string, bytes?: number, tokens?: number, paths?: string[],
 *   available?: number, kind?: string, description?: string, event?: string, matcher?: string, command?: string, type?: string }} DesignNode
 * @typedef {{ from: string, to: string, kind: 'import'|'link'|'mention', line?: number }} DesignEdge
 */

const readText = async (file) => { try { return await files.readText(file); } catch { return null; } };
/** @type {(dir: string) => Promise<import('../wsl/wsl-files').FileEntry[]>} */
const entries = async (dir) => { try { return await files.readEntries(dir); } catch { return []; } };
const readJson = async (file) => { try { return JSON.parse(await readText(file)); } catch { return null; } };

// A rough token count for the size of a file: about four ASCII characters per token, about one
// per other character (Japanese, say). Good enough to compare files, not to bill.
function tokens(text) {
  let ascii = 0;
  let other = 0;
  for (const ch of text) ch.charCodeAt(0) < 128 ? ascii++ : other++;
  return Math.round(ascii / 4 + other);
}

// The fields of a Markdown file's YAML front matter that this needs: plain values, and lists
// (`paths:` followed by `- item` lines).
function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text || '');
  /** @type {Record<string, any>} */
  const fields = {};
  if (!match) return fields;
  let list = null;
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^\s+-\s*(.+)$/.exec(line);
    if (item && list) { list.push(unquote(item[1])); continue; }
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!field) continue;
    list = null;
    if (field[2] === '') fields[field[1]] = list = [];
    else if (/^\[.*\]$/.test(field[2])) fields[field[1]] = field[2].slice(1, -1).split(',').map((v) => unquote(v.trim())).filter(Boolean);
    else fields[field[1]] = unquote(field[2]);
  }
  return fields;
}
const unquote = (value) => value.replace(/^["']|["']$/g, '');

// The user's home folder as the app reads it: in WSL, the distribution user's, from where the
// folder is (/home/<user>/...), else /root.
function userHomeFor(folder, home) {
  const wsl = parseLinuxPath(folder);
  if (!wsl) return home;
  const user = /^\/home\/([^/]+)/.exec(wsl.path);
  return windowsPath(wsl.distro, user ? `/home/${user[1]}` : '/root');
}

// A file's key as the record keeps it: relative to the worktree, or from ~. In WSL, the record
// has Linux paths made relative the same way, and its ~ is the distribution user's home, while
// the files here are named by their \\wsl.localhost paths: one in that home (an import of the
// user's CLAUDE.md) is keyed from it as well.
function designKey(file, folder, home) {
  const key = shownPath(file, folder, home);
  const userHome = userHomeFor(folder, home);
  if (key !== file || userHome === home) return key;
  const rel = path.relative(userHome, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : key;
}

/**
 * Reads the harness of `folder` (a worktree) and of the user.
 * @param {string} folder
 * @param {{ home: string }} options  home: the user's home folder on this machine
 * @returns {Promise<{ nodes: DesignNode[], edges: DesignEdge[] }>}
 */
async function readDesign(folder, { home }) {
  // A remote workspace has no local project tree to walk.
  if (parseLinuxPath(folder)?.distro.startsWith('ssh:')) return { nodes: [], edges: [] };
  const userHome = userHomeFor(folder, home);
  /** @type {DesignNode[]} */
  const nodes = [];
  /** @type {DesignEdge[]} */
  const edges = [];
  const texts = new Map();
  const keyOf = (file) => designKey(file, folder, home);
  const userKey = (rel) => `~/${rel}`;

  const seen = new Set();
  const instruction = async (file, key, scope, how, extra = {}) => {
    if (seen.has(key)) return true;
    const text = await readText(file);
    if (text === null) return false;
    seen.add(key);
    const id = `ctx:${key}`;
    nodes.push({ id, lane: 'context', scope, name: path.posix.basename(key), key, how,
      bytes: Buffer.byteLength(text), tokens: tokens(text), ...extra });
    texts.set(id, text);
    // @path imports: loaded with the file that names them. Code spans and fences are skipped, as
    // Claude Code skips them.
    const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const m of prose.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[\w./-]+\.[\w]+)/gm)) {
      const target = m[1].startsWith('~/') ? path.join(userHome, m[1].slice(2)) : path.resolve(path.dirname(file), m[1]);
      const tkey = m[1].startsWith('~/') ? userKey(m[1].slice(2)) : keyOf(target);
      if (await instruction(target, tkey, scope, 'import')) edges.push({ from: id, to: `ctx:${tkey}`, kind: 'import' });
    }
    // A Markdown link to another instruction file is not loaded: the agent has to read it.
    for (const m of prose.matchAll(/\]\(((?:\.{0,2}\/)?[\w./-]+\.md)\)/g)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (/^(AGENTS|CLAUDE)\.md$/i.test(path.basename(target))) edges.push({ from: id, to: `ctx:${keyOf(target)}`, kind: 'link' });
    }
    return true;
  };

  await instruction(path.join(folder, 'CLAUDE.md'), 'CLAUDE.md', 'repo', 'root');
  await instruction(path.join(folder, '.claude', 'CLAUDE.md'), '.claude/CLAUDE.md', 'repo', 'root');
  await instruction(path.join(folder, 'CLAUDE.local.md'), 'CLAUDE.local.md', 'local', 'root');
  await instruction(path.join(userHome, '.claude', 'CLAUDE.md'), userKey('.claude/CLAUDE.md'), 'user', 'root');
  for (const [base, scope, prefix] of [[folder, 'repo', ''], [userHome, 'user', '~/']]) {
    const dir = path.join(base, '.claude', 'rules');
    for (const e of await entries(dir)) {
      if (!e.isFile() || !e.name.endsWith('.md')) continue;
      const file = path.join(dir, e.name);
      const paths = frontMatter(await readText(file)).paths;
      const list = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : [];
      await instruction(file, `${prefix}.claude/rules/${e.name}`, scope, list.length ? 'path-rule' : 'rule', list.length ? { paths: list } : {});
    }
  }
  // Codex reads AGENTS.md by itself; Claude Code loads it only when it is imported.
  await instruction(path.join(folder, 'AGENTS.md'), 'AGENTS.md', 'repo', 'codex');
  await nestedInstructions(folder, async (file) => {
    const key = keyOf(file);
    await instruction(file, key, 'repo', 'nested');
  });

  for (const [base, scope] of [[folder, 'repo'], [userHome, 'user']]) {
    const dir = path.join(base, '.claude');
    for (const e of await entries(path.join(dir, 'skills'))) {
      const text = await readText(path.join(dir, 'skills', e.name, 'SKILL.md'));
      if (text === null) continue;
      const fields = frontMatter(text);
      const name = fields.name || e.name;
      // A checkout or edit can only shorten the period we use for absence findings.
      const stat = await files.fileStat(path.join(dir, 'skills', e.name, 'SKILL.md')).catch(() => null);
      const available = stat ? Math.max(stat.birthtimeMs, stat.mtimeMs) : undefined;
      nodes.push({ id: `skill:${name}`, lane: 'skills', scope, name, available, file: `.claude/skills/${e.name}/SKILL.md`, description: fields.description || '' });
    }
    for (const e of await entries(path.join(dir, 'agents'))) {
      if (!e.name.endsWith('.md')) continue;
      const fields = frontMatter(await readText(path.join(dir, 'agents', e.name)));
      const name = fields.name || e.name.slice(0, -3);
      nodes.push({ id: `agent:${name}`, lane: 'commands', kind: 'agent', scope, name, file: `.claude/agents/${e.name}`, description: fields.description || '' });
    }
    for (const e of await entries(path.join(dir, 'commands'))) {
      if (!e.name.endsWith('.md')) continue;
      const name = e.name.slice(0, -3);
      nodes.push({ id: `command:${name}`, lane: 'commands', kind: 'command', scope, name, file: `.claude/commands/${e.name}` });
    }
  }

  /** @type {[string, DesignNode['scope']][]} */
  const settingsFiles = [
    [path.join(folder, '.claude', 'settings.json'), 'repo'],
    [path.join(folder, '.claude', 'settings.local.json'), 'local'],
    [path.join(userHome, '.claude', 'settings.json'), 'user'],
  ];
  for (const [file, scope] of settingsFiles) {
    const settings = await readJson(file);
    for (const [event, groups] of Object.entries(settings?.hooks || {})) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        for (const hook of group?.hooks || []) {
          const command = hook?.command || hook?.url || hook?.prompt;
          if (typeof command !== 'string' || !command) continue;
          nodes.push({ id: `hook:${event}\t${shownCommand(command)}`, lane: 'hooks', scope, event, matcher: group.matcher || '',
            command, type: hook.type || 'command', name: scriptName(command), file: `.claude/${path.basename(file)}` });
        }
      }
    }
  }

  const mcp = await readJson(path.join(folder, '.mcp.json'));
  for (const name of Object.keys(mcp?.mcpServers || {})) nodes.push({ id: `mcp:${name}`, lane: 'skills', kind: 'mcp', scope: 'repo', name, file: '.mcp.json' });

  // An instruction file that names a skill, subagent, or command (as `name` or `/name`): the
  // design expects it to be used from there.
  for (const ctx of nodes.filter((n) => n.lane === 'context')) {
    const lines = texts.get(ctx.id).split(/\r?\n/);
    for (const target of nodes.filter((n) => n.lane === 'skills' || n.lane === 'commands')) {
      const name = target.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(^|[^\\w/-])/?${name}(?![\\w-])`);
      const line = lines.findIndex((l) => re.test(l));
      if (line >= 0) edges.push({ from: ctx.id, to: target.id, kind: 'mention', line: line + 1 });
    }
  }
  return { nodes, edges };
}

// A hook's script, for a short label: the last file name with a script extension, else the
// command as it is.
function scriptName(command) {
  const names = command.match(/[\w.-]+\.(?:m?js|cjs|ts|sh|ps1|py|cmd|bat|exe)\b/g);
  return names ? names[names.length - 1] : command;
}

// Calls `found` for each CLAUDE.md below the folder's top, breadth first, at most NESTED_DEPTH
// levels down. Folders with a .git of their own (worktrees and other checkouts kept inside) are
// other harnesses, not this one's.
async function nestedInstructions(folder, found) {
  let level = [folder];
  let visited = 0;
  for (let depth = 0; depth < NESTED_DEPTH && level.length; depth++) {
    const next = [];
    for (const dir of level) {
      if (++visited > NESTED_FOLDERS) return;
      const list = await entries(dir);
      if (depth > 0 && list.some((e) => e.name === '.git')) continue;
      if (depth > 0 && list.some((e) => e.isFile() && e.name === 'CLAUDE.md')) await found(path.join(dir, 'CLAUDE.md'));
      for (const e of list) if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.')) next.push(path.join(dir, e.name));
    }
    level = next;
  }
}

module.exports = { readDesign, designKey, frontMatter, tokens, userHomeFor, scriptName };
