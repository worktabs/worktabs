#!/usr/bin/env node
// A preview of the Harness tab (#107): every repository with a harness record, its design read
// from the files (harness-design.js) laid over what the record observed (harness-record.js).
// Writes one self-contained HTML page and prints its path. Reads only; changes nothing.
//
//   node scripts/harness-preview.js [--data <Worktabs data folder>] [--out <file.html>]
//
// The data folder defaults to where Worktabs keeps it (%APPDATA%\Worktabs, or on macOS
// ~/Library/Application Support/Worktabs). The page is in English and has no network access.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readDesign } = require('../src/harness/harness-design');

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

function defaultDataDir() {
  if (process.env.WORKTABS_DATA_DIR) return process.env.WORKTABS_DATA_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Worktabs');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Worktabs');
  return path.join(os.homedir(), '.config', 'Worktabs');
}

async function main() {
  const dataDir = option('--data', defaultDataDir());
  const out = option('--out', path.join(os.tmpdir(), 'worktabs-harness-preview.html'));
  const reposDir = path.join(dataDir, 'repos');
  const repos = [];
  for (const id of fs.existsSync(reposDir) ? fs.readdirSync(reposDir) : []) {
    let record;
    try { record = JSON.parse(fs.readFileSync(path.join(reposDir, id, 'harness.json'), 'utf8')); } catch { continue; }
    if (!record?.repo || !record.days) continue;
    for (const day of Object.keys(record.days)) {
      if (new Date(day + 'T00:00:00').getTime() < Date.parse(record.rebuilt?.until)) delete record.days[day];
    }
    if (!Object.keys(record.days).length) continue;
    const design = await readDesign(record.repo, { home: os.homedir() });
    const label = record.repo.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
    repos.push({ id, label, repo: record.repo, record, design, hookSince: hookSince(record.repo, design) });
  }
  if (!repos.length) {
    console.error(`No harness records in ${reposDir}. Use Worktabs with Claude Code for a while first.`);
    process.exit(1);
  }
  repos.sort((a, b) => lastDay(b) .localeCompare(lastDay(a)));
  fs.writeFileSync(out, PAGE.replace('/*DATA*/null', JSON.stringify(repos).replace(/</g, '\\u003c')));
  console.log(out);
}

const lastDay = (repo) => Object.keys(repo.record.days).sort().at(-1) || '';

// The day each repository hook was added: the first commit that put its command in the settings
// file, else (not committed yet) the day the file last changed. "Should have run" counts only the
// days since. safe.directory lets Windows' git read a repository in WSL, which another user owns.
function hookSince(folder, design) {
  const since = {};
  for (const node of design.nodes.filter((n) => n.lane === 'hooks' && n.scope !== 'user')) {
    const file = path.join('.claude', node.scope === 'local' ? 'settings.local.json' : 'settings.json');
    let day = '';
    try {
      day = execFileSync('git', ['-c', 'safe.directory=*', '-C', folder, 'log', '--format=%cs', '--reverse', `-S${node.command}`, '--', file.split(path.sep).join('/')],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).split('\n')[0].trim();
    } catch {}
    if (!day) {
      try {
        const time = fs.statSync(path.join(folder, file)).mtime;
        day = `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(time.getDate()).padStart(2, '0')}`;
      } catch {}
    }
    if (day) since[node.id] = day;
  }
  return since;
}

// The page: styles, layout, and the client-side code that builds the lanes from the data.
const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Harness preview</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { --bg:#f3f3f3; --panel:#fff; --card:#fff; --text:#333; --muted:#6f6f6f; --border:#d4d4d4; --accent:#0066b8;
  --ok:#13793a; --warn:#a34700; --user:#8250df; --wt:#13793a; --builtin:#6e6e6e; --edge:#8a8a8a; color-scheme: light; }
@media (prefers-color-scheme: dark) { :root { --bg:#181818; --panel:#1f1f1f; --card:#252526; --text:#e6e6e6; --muted:#9d9d9d;
  --border:#3a3a3a; --accent:#4da6ff; --ok:#3ccf7a; --warn:#ffa53d; --user:#b392f0; --wt:#3ccf7a; --builtin:#9d9d9d; --edge:#6b6b6b; color-scheme: dark; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 12px "Segoe UI", system-ui, -apple-system, sans-serif; }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 10px 16px; background: var(--panel); border-bottom: 1px solid var(--border); }
.head h1 { font-size: 15px; margin: 0 8px 0 0; font-weight: 600; }
select { font: inherit; color: inherit; background: var(--card); border: 1px solid var(--border); border-radius: 4px; padding: 3px 6px; }
.chip { padding: 2px 8px; border: 1px solid var(--border); border-radius: 10px; color: var(--muted); }
.chip b { color: var(--text); }
.legend { margin-left: auto; display: flex; gap: 12px; color: var(--muted); flex-wrap: wrap; }
.sw { display: inline-block; width: 22px; height: 12px; border-radius: 3px; border: 1.5px solid var(--muted); vertical-align: -2px; margin-right: 4px; }
.sw.faint { opacity: .4; } .sw.dotted { border-style: dotted; border-width: 2px; }
.body { display: flex; min-height: calc(100vh - 50px); }
#canvas { flex: 1; min-width: 0; position: relative; padding: 12px 14px 16px; overflow-x: auto; }
svg#edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; }
.lanes { display: grid; grid-template-columns: 150px repeat(4, minmax(190px, 1fr)); gap: 24px; position: relative; }
.lane h2 { font-size: 11px; font-weight: 600; color: var(--muted); margin: 0 0 8px; display: flex; justify-content: space-between; }
.lane h2 span { font-weight: 400; }
.card { position: relative; background: var(--card); border: 1.5px solid var(--border); border-radius: 8px; padding: 8px 10px; margin-bottom: 10px; cursor: pointer; }
.card:hover { border-color: var(--accent); }
.card.faint { opacity: .5; } .card.dotted { border-style: dotted; border-width: 2px; }
.card.sel { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent); }
.card.warn::after { content: "⚠"; position: absolute; right: 8px; top: 6px; color: var(--warn); }
.card.empty { background: transparent; border-style: dashed; color: var(--muted); text-align: center; cursor: default; }
.t { font-weight: 600; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; padding-right: 14px; }
.mono { font-family: Consolas, "Cascadia Mono", Menlo, monospace; font-size: 11.5px; }
.scope { font-size: 10px; font-weight: 500; padding: 0 5px; border-radius: 3px; border: 1px solid currentColor; line-height: 15px; }
.s-repo, .s-local { color: var(--accent); } .s-user, .s-memory { color: var(--user); } .s-worktabs { color: var(--wt); } .s-builtin, .s-unknown { color: var(--builtin); }
.m { color: var(--muted); margin-top: 3px; line-height: 1.45; } .m b { color: var(--text); }
.bar { height: 4px; border-radius: 2px; background: color-mix(in srgb, var(--muted) 25%, transparent); margin-top: 6px; overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--ok); }
.finds { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; margin-top: 18px; }
.find { border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 6px; padding: 7px 10px; background: var(--card); line-height: 1.45; cursor: pointer; }
.find b { display: block; margin-bottom: 2px; }
.find.warn { border-left-color: var(--warn); } .find.ok { border-left-color: var(--ok); }
.foot { color: var(--muted); font-size: 10.5px; margin-top: 12px; }
.insp { flex: none; width: 380px; background: var(--panel); border-left: 1px solid var(--border); padding: 14px 16px; }
.insp h3 { margin: 0; font-size: 14px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.insp .sub { color: var(--muted); margin: 4px 0 12px; word-break: break-all; }
.cmp { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
.cmp th { text-align: left; font-size: 10.5px; color: var(--muted); font-weight: 600; padding: 4px 6px; border-bottom: 1px solid var(--border); }
.cmp td { vertical-align: top; padding: 6px; border-bottom: 1px solid var(--border); line-height: 1.45; }
.cmp td:first-child { color: var(--muted); width: 70px; }
.box { border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; line-height: 1.5; }
.box h4 { margin: 0 0 4px; font-size: 11.5px; }
.stack { display: flex; height: 14px; border-radius: 3px; overflow: hidden; margin: 6px 0 4px; background: color-mix(in srgb, var(--muted) 25%, transparent); }
.stack span { display: block; height: 100%; }
.edge-label { font-size: 10px; fill: var(--muted); paint-order: stroke; stroke: var(--bg); stroke-width: 3px; }
@media (max-width: 900px) { .body { flex-direction: column; } .insp { width: auto; border-left: 0; border-top: 1px solid var(--border); } }
</style>
</head>
<body>
<div class="head">
  <h1>Harness: designed and observed</h1>
  <select id="repo"></select>
  <select id="period"><option value="1">Last day</option><option value="7">Last 7 days</option><option value="30" selected>Last 30 days</option></select>
  <span class="chip" id="stats"></span>
  <div class="legend"><span><span class="sw"></span>Designed, observed</span><span><span class="sw faint"></span>Designed, not observed</span><span><span class="sw dotted"></span>Observed, not declared here</span></div>
</div>
<div class="body">
  <div id="canvas"><svg id="edges"></svg><div class="lanes" id="lanes"></div><div class="finds" id="finds"></div><div class="foot" id="foot"></div></div>
  <div class="insp" id="insp"></div>
</div>
<script>
const REPOS = /*DATA*/null;
const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied'];
const SCOPES = { repo: 'Repository', local: 'Local', user: 'User', memory: 'Memory', worktabs: 'Worktabs', builtin: 'Built in', unknown: 'Unknown' };
const REASONS = { session_start: 'start', include: 'import', path_glob_match: 'path rule', nested_traversal: 'nested', compact: 'compaction' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const scope = (s) => '<span class="scope s-' + s + '">' + SCOPES[s] + '</span>';
const k = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
// A file's label: with its folders inside the worktree, without them for the user's files.
const fileLabel = (key) => key.startsWith('~/') ? key.split('/').pop() : key;
// Claude Code sometimes writes these in place of a hook's command; which hook it was is lost.
const UNNAMED = /^(http|command|prompt|agent) hook$/;
let view = null;

// The record's days in the period, summed.
function summed(record, days) {
  const all = Object.keys(record.days).sort();
  const last = all.at(-1);
  const from = new Date(new Date(last + 'T00:00:00').getTime() - (days - 1) * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  const first = from.getFullYear() + '-' + pad(from.getMonth() + 1) + '-' + pad(from.getDate());
  const picked = all.filter((d) => d >= first);
  const s = { days: picked, toolsByDay: {}, sessions: 0, turns: 0, tools: {}, skills: {}, agents: {}, commands: {}, reads: {}, mcp: {}, instructions: {}, loads: {}, loaded: {}, subagentLoads: {}, hooks: {} };
  const add = (m, key, n) => { m[key] = (m[key] || 0) + n; };
  // How often each file loaded, each day the larger of two counts: InstructionsLoaded, which says
  // why but which an older Claude Code (or a day before the app counted it) does not send, and the
  // transcript's attachments, which every session has (the files loaded at the start, again after
  // compaction, and nested ones).
  for (const d of picked) {
    const day = record.days[d];
    s.sessions += day.sessions || 0; s.turns += day.turns || 0;
    s.toolsByDay[d] = { ...(day.tools || {}), turns: day.turns || 0, sessions: day.sessions || 0 };
    for (const name of ['tools', 'skills', 'agents', 'commands', 'reads', 'mcp']) for (const [key, n] of Object.entries(day[name] || {})) add(s[name], key, n);
    for (const [key, v] of Object.entries(day.instructions || {})) { const e = (s.instructions[key] ||= { type: v.type, n: 0 }); e.n += v.sessions; }
    const fromHook = Object.fromEntries(Object.entries(day.loads || {}).map(([key, v]) => [key, Object.values(v.reasons || {}).reduce((a, n) => a + n, 0)]));
    const fromTranscript = Object.fromEntries(Object.entries(day.instructions || {}).map(([key, v]) => [key, v.sessions || 0]));
    for (const key of new Set([...Object.keys(fromHook), ...Object.keys(fromTranscript)])) add(s.loaded, key, Math.max(fromHook[key] || 0, fromTranscript[key] || 0));
    for (const [key, v] of Object.entries(day.subagentLoads || {})) { const e = (s.subagentLoads[key] ||= { type: v.type, n: 0 }); e.n += v.loads; }
    for (const [key, v] of Object.entries(day.loads || {})) {
      const e = (s.loads[key] ||= { type: v.type, reasons: {}, from: {} });
      for (const [r, n] of Object.entries(v.reasons || {})) add(e.reasons, r, n);
      for (const [f, n] of Object.entries(v.from || {})) add(e.from, f, n);
    }
    for (const [key, v] of Object.entries(day.hooks || {})) {
      const e = (s.hooks[key] ||= { runs: 0, ms: 0, results: {} });
      e.runs += v.runs; e.ms += v.ms;
      for (const [r, n] of Object.entries(v.results || {})) add(e.results, r, n);
    }
  }
  delete s.tools.SubagentHandback;
  return s;
}

function build(repo, days) {
  const { nodes, edges } = repo.design;
  const s = summed(repo.record, days);
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const cards = { context: [], commands: [], skills: [], hooks: [] };
  const finds = [];
  const loadsOf = (key) => s.loaded[key] || 0;

  // Context
  const shown = new Set();
  const contextCard = (key, node) => {
    shown.add(key);
    const loaded = loadsOf(key);
    const selfRead = s.reads[key] || 0;
    const sub = s.subagentLoads[key]?.n || 0;
    const linked = edges.find((e) => e.kind === 'link' && e.to === 'ctx:' + key);
    const imported = edges.find((e) => e.kind === 'import' && e.to === 'ctx:' + key);
    const type = s.loads[key]?.type || s.instructions[key]?.type || s.subagentLoads[key]?.type || '';
    const sc = node ? node.scope : type === 'AutoMem' ? 'memory' : key.startsWith('~/') ? 'user' : 'repo';
    const warn = node && !loaded && linked && !imported;
    const style = !node ? 'dotted' : loaded || selfRead || sub ? '' : 'faint';
    const how = !node ? (type === 'AutoMem' ? 'auto memory' : type === 'Nested' ? 'nested' : type || 'loaded')
      : { root: 'root file', import: 'imported', rule: 'rule', 'path-rule': 'path rule', nested: 'nested', codex: 'read by Codex' }[node.how] || node.how;
    const lines = ['Loaded <b>' + loaded + '</b>' + (selfRead ? ' · read by agent <b>' + selfRead + '</b>' : '') + (sub ? ' · subagents <b>' + sub + '</b>' : '')];
    cards.context.push({ id: 'ctx:' + key, style: style + (warn ? ' warn' : ''), detail: { lane: 'context', key, node, loaded, selfRead, sub, linked, imported, how, sc },
      html: '<div class="t"><span class="mono">' + esc(fileLabel(key)) + '</span>' + scope(sc) + '</div>'
        + '<div class="m">' + (node ? k(node.tokens) + ' tok · ' : '') + how + '<br>' + lines.join('') + '</div>'
        + '<div class="bar"><i style="width:' + Math.min(100, (loaded / Math.max(1, s.sessions)) * 100) + '%"></i></div>' });
    if (warn) finds.push({ kind: 'warn', id: 'ctx:' + key, title: key + ' is not loaded', body: linked.from.slice(4) + ' links to it, but a link is not an @import.' });
    if (node && selfRead && !loaded) finds.push({ kind: 'info', id: 'ctx:' + key, title: 'Agents read ' + key + ' on their own', body: selfRead + ' reads, and it is never loaded. Importing it would load it every time (' + k(node.tokens) + ' tok).' });
  };
  for (const n of nodes.filter((x) => x.lane === 'context')) contextCard(n.key, n);
  for (const key of new Set([...Object.keys(s.loads), ...Object.keys(s.instructions), ...Object.keys(s.subagentLoads)])) if (!shown.has(key)) contextCard(key, null);
  const subTotal = Object.entries(s.subagentLoads).reduce((a, [key, v]) => a + v.n * (byId['ctx:' + key]?.tokens || 0), 0);
  if (subTotal) finds.unshift({ kind: 'warn', id: 'conv', title: 'Subagents load the instructions again', body: Object.values(s.agents).reduce((a, n) => a + n, 0) + ' subagents loaded the instruction files ' + Object.values(s.subagentLoads).reduce((a, v) => a + v.n, 0) + ' times: about ' + k(subTotal) + ' tokens in all.' });

  // Commands and subagents
  const designed = new Set(nodes.map((n) => n.id));
  for (const n of nodes.filter((x) => x.lane === 'commands')) {
    const used = n.kind === 'agent' ? s.agents[n.name] || 0 : s.commands[n.name] || 0;
    cards.commands.push({ id: n.id, style: used ? '' : 'faint', detail: { lane: 'commands', node: n, used },
      html: '<div class="t"><span class="mono">' + (n.kind === 'command' ? '/' : '') + esc(n.name) + '</span>' + scope(n.scope) + '</div><div class="m">' + (n.kind === 'agent' ? 'Subagent' : 'Command') + ' · <b>' + used + '</b></div>' });
  }
  for (const [name, n] of Object.entries(s.agents)) if (!designed.has('agent:' + name)) cards.commands.push({ id: 'agent:' + name, style: 'dotted', detail: { lane: 'commands', name, used: n, builtin: true },
    html: '<div class="t">' + esc(name) + scope('builtin') + '</div><div class="m">Subagent · <b>' + n + '</b></div>' });
  for (const [name, n] of Object.entries(s.commands)) if (!designed.has('command:' + name) && !designed.has('skill:' + name)) cards.commands.push({ id: 'command:' + name, style: 'dotted', detail: { lane: 'commands', name, used: n, builtin: true },
    html: '<div class="t"><span class="mono">/' + esc(name) + '</span>' + scope('builtin') + '</div><div class="m">Command · <b>' + n + '</b></div>' });

  // Skills and MCP servers. A skill typed as /name does not go through the Skill tool.
  for (const n of nodes.filter((x) => x.lane === 'skills')) {
    // A server's tools are named mcp__<server>__<tool>, with what a tool name cannot hold made _.
    const used = n.kind === 'mcp' ? s.mcp[n.name] || s.mcp[n.name.replace(/[^\w-]/g, '_')] || 0 : (s.skills[n.name] || 0) + (s.commands[n.name] || 0);
    const mentions = edges.filter((e) => e.kind === 'mention' && e.to === n.id);
    cards.skills.push({ id: n.id, style: used ? '' : 'faint', detail: { lane: 'skills', node: n, used, mentions },
      html: '<div class="t"><span class="mono">' + esc(n.name) + '</span>' + scope(n.scope) + '</div><div class="m">' + (n.kind === 'mcp' ? 'MCP server · calls <b>' + used + '</b>' : 'Used <b>' + used + '</b>') + (mentions.length ? '<br>Named in ' + mentions.map((e) => esc(e.from.slice(4)) + ':' + e.line).join(', ') : '') + '</div>' });
    if (!used && n.kind !== 'mcp') finds.push({ kind: 'info', id: n.id, title: n.name + ' was not used in this period', body: 'Check it against requests that match its description before calling it unused.' });
  }
  for (const [name, n] of Object.entries(s.skills)) if (!designed.has('skill:' + name)) cards.skills.push({ id: 'skill:' + name, style: 'dotted', detail: { lane: 'skills', name, used: n, builtin: true },
    html: '<div class="t"><span class="mono">' + esc(name) + '</span>' + scope('builtin') + '</div><div class="m">Used <b>' + n + '</b></div>' });

  // Hooks: how often each should have run, and how often the transcript shows it spoke.
  for (const n of nodes.filter((x) => x.lane === 'hooks')) {
    const obs = s.hooks[n.event + '\t' + n.id.split('\t').slice(1).join('\t')] || { runs: 0, ms: 0, results: {} };
    // Only the days since the hook was added count toward how often it should have run.
    const since = repo.hookSince?.[n.id] || '';
    const tally = {};
    for (const [d, counts] of Object.entries(s.toolsByDay)) if (d >= since) for (const [tool, c] of Object.entries(counts)) tally[tool] = (tally[tool] || 0) + c;
    delete tally.SubagentHandback;
    let exp = null;
    if (TOOL_EVENTS.includes(n.event)) {
      const all = !n.matcher || n.matcher === '*';
      let re = null; try { re = all ? null : new RegExp('^(?:' + n.matcher + ')$'); } catch { re = /$^/; }
      const parts = Object.entries(tally).filter(([tool]) => tool !== 'turns' && tool !== 'sessions' && (all || re.test(tool)));
      exp = { n: parts.reduce((a, [, c]) => a + c, 0), parts, since };
    } else if (n.event === 'Stop') exp = { n: tally.turns || 0, parts: [['turns', tally.turns || 0]], complete: true, since };
    else if (n.event === 'SessionStart') exp = { n: tally.sessions || 0, parts: [['starts', tally.sessions || 0]], since };
    const blocked = obs.results.hook_blocking_error || 0;
    const line = exp?.complete ? 'Ran <b>' + obs.runs + '</b> / ' + exp.n + ' turns · ' + (obs.ms / 1000).toFixed(1) + ' s'
      : exp ? 'Should run ≤ <b>' + exp.n + '</b> · spoke <b>' + obs.runs + '</b>' + (blocked ? ' · blocked <b>' + blocked + '</b>' : '') : 'Spoke <b>' + obs.runs + '</b>';
    cards.hooks.push({ id: n.id, style: exp && !exp.n && !obs.runs ? 'faint' : '', detail: { lane: 'hooks', node: n, obs, exp, blocked },
      html: '<div class="t">' + esc(n.event) + scope(n.scope) + '</div><div class="m"><span class="mono">' + esc(n.name) + '</span>' + (n.matcher ? ' · <span class="mono">' + esc(n.matcher) + '</span>' : '') + '<br>' + line + '</div>'
        + (exp && exp.n ? '<div class="bar"><i style="width:' + Math.min(100, obs.runs / exp.n * 100) + '%"></i></div>' : '') });
    if (exp && !exp.complete && exp.n) finds.push({ kind: 'info', id: n.id, title: n.name + (obs.runs ? ' spoke ' + obs.runs + ' of ≤ ' + exp.n + ' times' : ' never spoke'),
      body: 'A hook that succeeds silently leaves no trace, so this counts what it said, not how often it ran.' });
  }
  for (const [key, v] of Object.entries(s.hooks)) {
    if (designed.has('hook:' + key)) continue;
    const [event, command] = key.split('\t');
    const ours = /127\.0\.0\.1:<port>\/hook/.test(command);
    const unnamed = UNNAMED.test(command);
    const sc = ours ? 'worktabs' : unnamed ? 'unknown' : 'user';
    cards.hooks.push({ id: 'hook:' + key, style: 'dotted', detail: { lane: 'hooks', key, obs: v, ours, unnamed },
      html: '<div class="t">' + (ours ? 'App hook' : unnamed ? 'Unnamed ' + esc(command) : esc(event)) + scope(sc) + '</div><div class="m">'
        + (ours ? event + ' <b>' + v.runs + '</b> (no times recorded)' : unnamed ? event + ' <b>' + v.runs + '</b> · which hook is not recorded' : '<span class="mono">' + esc(command.slice(0, 48)) + '</span> · <b>' + v.runs + '</b>') + '</div>' });
  }
  for (const lane of ['commands', 'skills', 'hooks']) if (!cards[lane].length) cards[lane].push({ id: 'none-' + lane, style: 'empty', html: 'None' });

  const lineEdges = [];
  for (const c of cards.context) { const n = c.detail.loaded; if (n) lineEdges.push(['conv', c.id, c.detail.sc === 'memory' ? 'user' : 'obs', n]); }
  for (const e of edges) {
    if (e.kind === 'import') { const seen = s.loads[e.to.slice(4)]?.from?.[e.from.slice(4)]; lineEdges.push([e.from, e.to, seen ? 'obs' : 'import', seen ? '@import ' + seen : '@import']); }
    if (e.kind === 'link') lineEdges.push([e.from, e.to, 'link', 'link only']);
    if (e.kind === 'mention') lineEdges.push([e.from, e.to, 'design', '']);
  }
  for (const c of [...cards.skills, ...cards.commands]) if (c.detail?.used) lineEdges.push(['conv', c.id, 'obs', c.detail.used]);
  return { s, cards, finds, lineEdges };
}

function render() {
  const repo = REPOS[document.getElementById('repo').value];
  view = build(repo, Number(document.getElementById('period').value));
  const { s, cards, finds } = view;
  const tools = Object.entries(s.tools).sort((a, b) => b[1] - a[1]);
  document.getElementById('stats').innerHTML = s.days.length ? (s.days[0] + (s.days.length > 1 ? ' – ' + s.days.at(-1) : '')) + ' · starts <b>' + s.sessions + '</b> · turns <b>' + s.turns + '</b> · tool calls <b>' + tools.reduce((a, [, n]) => a + n, 0) + '</b>' : 'No days';
  const lane = (title, list, count) => '<div class="lane"><h2>' + title + ' <span>' + count + '</span></h2>' + list.map((c) => '<div class="card ' + c.style + '" id="' + esc(c.id) + '">' + c.html + '</div>').join('') + '</div>';
  const declared = (l) => repo.design.nodes.filter((n) => n.lane === l).length;
  document.getElementById('lanes').innerHTML =
    '<div class="lane"><h2>Conversations</h2><div class="card" id="conv" style="margin-top:30px"><div class="t">Claude Code</div><div class="m">Starts <b>' + s.sessions + '</b> · turns <b>' + s.turns + '</b><br>' + tools.slice(0, 4).map(([t, n]) => esc(t) + ' ' + n).join(' · ') + '</div></div>'
    + '<div class="card dotted faint" id="codex"><div class="t">Codex</div><div class="m">Not recorded yet</div></div></div>'
    + lane('Context', cards.context, declared('context') + ' + ' + cards.context.filter((c) => c.style.includes('dotted')).length)
    + lane('Commands and subagents', cards.commands, declared('commands') + ' + ' + cards.commands.filter((c) => c.style.includes('dotted')).length)
    + lane('Skills', cards.skills, declared('skills') + ' + ' + cards.skills.filter((c) => c.style.includes('dotted')).length)
    + lane('Hooks', cards.hooks, declared('hooks') + ' + ' + cards.hooks.filter((c) => c.style.includes('dotted')).length);
  document.getElementById('finds').innerHTML = finds.slice(0, 8).map((f, i) => '<div class="find ' + f.kind + '" data-i="' + i + '"><b>' + esc(f.title) + '</b>' + esc(f.body) + '</div>').join('');
  const counting = repo.record.counting || {};
  document.getElementById('foot').textContent = 'Design: the files of ' + repo.repo + ' and ~/.claude. Observed: Worktabs’ harness.json. Tokens are estimated from the length of the text.'
    + (counting.loads ? ' Load reasons, reads, and subagent loads are counted since ' + counting.loads.slice(0, 10) + '.' : ' This record is from a version that does not count load reasons, reads, or subagent loads yet.');
  for (const el of document.querySelectorAll('.card[id]')) el.onclick = () => select(el.id);
  for (const el of document.querySelectorAll('.find')) el.onclick = () => { const f = finds[Number(el.dataset.i)]; if (f.id) select(f.id); };
  const first = finds.find((f) => f.id && document.getElementById(f.id))?.id || cards.context[0]?.id;
  first ? select(first) : (document.getElementById('insp').innerHTML = '');
  requestAnimationFrame(draw);
}

function select(id) {
  for (const el of document.querySelectorAll('.card.sel')) el.classList.remove('sel');
  document.getElementById(id)?.classList.add('sel');
  const card = Object.values(view.cards).flat().find((c) => c.id === id);
  document.getElementById('insp').innerHTML = card?.detail ? inspector(card.detail) : '<h3>Claude Code</h3><div class="sub">Every start, turn, and tool call the record counted in this period.</div>';
}

function inspector(d) {
  const row = (label, design, seen) => '<tr><td>' + label + '</td><td>' + design + '</td><td>' + seen + '</td></tr>';
  const table = (rows) => '<table class="cmp"><tr><th></th><th>Designed</th><th>Observed</th></tr>' + rows.join('') + '</table>';
  const s = view.s;
  if (d.lane === 'context') {
    const loads = s.loads[d.key];
    const reasons = loads ? Object.entries(loads.reasons).map(([r, n]) => (REASONS[r] || r) + ' ' + n).join(', ') : '—';
    const from = loads?.from ? Object.entries(loads.from).map(([f, n]) => esc(f) + ' ' + n).join(', ') : '';
    return '<h3><span class="mono">' + esc(d.key) + '</span>' + scope(d.sc) + '</h3><div class="sub">' + (d.node ? d.node.bytes + ' bytes ≈ ' + k(d.node.tokens) + ' tok' + (d.node.paths ? ' · paths ' + esc(d.node.paths.join(', ')) : '') : 'Not declared in this repository') + '</div>'
      + table([
        row('How', esc(d.how) + (d.imported ? ' from ' + esc(d.imported.from.slice(4)) : '') + (d.linked && !d.imported ? '<br>linked (not imported) from ' + esc(d.linked.from.slice(4)) : ''), 'Loaded <b>' + d.loaded + '</b>' + (reasons !== '—' ? '<br>' + reasons : '') + (from ? '<br>from ' + from : '')),
        row('Read', 'Loaded, so no need', d.selfRead ? 'Read by agents <b>' + d.selfRead + '</b>' : '0'),
        row('Subagents', 'Each subagent loads it again', d.sub ? '<b>' + d.sub + '</b> loads' + (d.node ? ' ≈ ' + k(d.sub * d.node.tokens) + ' tok' : '') : '0'),
      ])
      + '<div class="box"><h4>Reading this</h4>"Loaded" comes from Claude Code’s InstructionsLoaded hook when the record has it, else from the transcript, which writes the files again after each compaction. "Read by agents" counts Read calls on this file.</div>';
  }
  if (d.lane === 'hooks') {
    if (!d.node) return '<h3>' + (d.ours ? 'App hook' : esc(d.key.split('\t')[0])) + scope(d.ours ? 'worktabs' : d.unnamed ? 'unknown' : 'user') + '</h3><div class="sub mono">' + esc(d.key.split('\t')[1]) + '</div>'
      + '<div class="box">' + (d.ours ? 'Worktabs adds this HTTP hook to every conversation it starts, for the state badges. Only its Stop runs are in the transcript, and without times.'
        : d.unnamed ? 'In some sessions Claude Code writes "' + esc(d.key.split('\t')[1]) + '" in place of the command, so these runs cannot be matched to a hook. They are likely the hooks above.'
          : 'Not in this repository’s settings: it comes from the user’s settings, a plugin, or a file that is gone.') + '<br>Runs counted: <b>' + d.obs.runs + '</b></div>';
    const exp = d.exp;
    const said = d.obs.runs;
    return '<h3>' + esc(d.node.event) + scope(d.node.scope) + '</h3><div class="sub mono">' + esc(d.node.command) + '</div>'
      + table([
        row('When', esc(d.node.event) + (d.node.matcher ? '<br>matcher <span class="mono">' + esc(d.node.matcher) + '</span>' : ''), exp ? exp.parts.map(([t, n]) => esc(t) + ' ' + n).join(' + ') || 'no matching calls' : '—'),
        row('Ran', 'Every matching call' + (exp?.since ? '<br>since ' + esc(exp.since) : ''), exp ? (exp.complete ? '<b>' + said + '</b> (all)' : '≤ <b>' + exp.n + '</b> (should)') : '—'),
        row('Spoke', '—', '<b>' + said + '</b>' + (d.obs.ms ? ' · ' + (d.obs.ms / 1000).toFixed(1) + ' s' : '')),
        row('Blocked', 'Exit code 2 blocks', '<b>' + d.blocked + '</b>'),
      ])
      + (exp && !exp.complete ? '<div class="box"><h4>Reading the counts</h4><div class="stack"><span style="width:' + Math.max(1, Math.min(100, said / Math.max(1, exp.n) * 100)) + '%;background:var(--ok)"></span></div>Spoke ' + said + ' · silent (should) ' + Math.max(0, exp.n - said)
        + '<br>The transcript keeps a hook run only when the hook printed something or blocked. "Should" counts the tool calls its matcher covers, summed by day, so it is an upper bound on a day the hook was added.</div>' : '')
      + '<div class="box"><h4>What the gap tells</h4>Always silent: it passes quietly, or its matcher does not match.<br>Speaks on every call: it may be noisy, or it adds context each time.</div>';
  }
  if (d.lane === 'skills') {
    const n = d.node;
    return '<h3><span class="mono">' + esc(n?.name || d.name) + '</span>' + scope(n ? n.scope : 'builtin') + '</h3><div class="sub">' + esc(n?.description || (n ? '' : 'Not declared in this repository')) + '</div>'
      + table([row('Used', d.mentions?.length ? 'Named in ' + d.mentions.map((e) => esc(e.from.slice(4)) + ' line ' + e.line).join(', ') : '—', '<b>' + d.used + '</b>' + (n && n.kind === 'mcp' ? ' (tool calls)' : n ? ' (Skill tool ' + (s.skills[n.name] || 0) + ', typed /' + esc(n.name) + ' ' + (s.commands[n.name] || 0) + ')' : ''))]);
  }
  return '<h3><span class="mono">' + esc(d.node?.name || d.name) + '</span>' + scope(d.node ? d.node.scope : 'builtin') + '</h3><div class="sub">' + esc(d.node?.description || '') + '</div>'
    + table([row('Used', d.node ? (d.node.kind === 'agent' ? '.claude/agents' : '.claude/commands') : 'Built in', '<b>' + d.used + '</b>')]);
}

function draw() {
  const svg = document.getElementById('edges');
  const base = document.getElementById('canvas').getBoundingClientRect();
  const css = getComputedStyle(document.documentElement);
  const color = { obs: css.getPropertyValue('--ok'), user: css.getPropertyValue('--user'), import: css.getPropertyValue('--accent'), link: css.getPropertyValue('--warn'), design: css.getPropertyValue('--edge') };
  const laneOf = (el) => [...document.querySelectorAll('.lane')].indexOf(el.closest('.lane'));
  let out = '';
  for (const [a, b, kind, label] of view.lineEdges) {
    const ea = document.getElementById(a), eb = document.getElementById(b);
    if (!ea || !eb) continue;
    const ra = ea.getBoundingClientRect(), rb = eb.getBoundingClientRect();
    let d, lx, ly, anchor = 'middle';
    if (laneOf(ea) === laneOf(eb)) {
      const x = ra.right - base.left - 26, y1 = ra.bottom - base.top, y2 = rb.top - base.top;
      d = 'M' + x + ',' + (y2 > y1 ? y1 : y1 - ra.height) + ' L' + x + ',' + (y2 > y1 ? y2 : rb.bottom - base.top);
      lx = x - 6; ly = (y1 + y2) / 2 + 4; anchor = 'end';
    } else {
      const x1 = ra.right - base.left, y1 = ra.top + ra.height / 2 - base.top, x2 = rb.left - base.left, y2 = rb.top + rb.height / 2 - base.top;
      d = 'M' + x1 + ',' + y1 + ' C' + (x1 + Math.min(80, (x2 - x1) / 2)) + ',' + y1 + ' ' + (x2 - 60) + ',' + y2 + ' ' + x2 + ',' + y2;
      lx = x1 + 14; ly = y1 + (y2 > y1 ? 14 : -6);
    }
    const dash = kind === 'link' ? '5 4' : kind === 'design' || kind === 'import' ? '3 4' : '';
    out += '<path d="' + d + '" fill="none" stroke="' + color[kind] + '" stroke-width="' + (kind === 'design' ? 1 : 1.6) + '" stroke-dasharray="' + dash + '" opacity="' + (kind === 'design' ? .55 : .9) + '" marker-end="url(#m-' + kind + ')"/>';
    if (label !== '' && kind !== 'design') out += '<text class="edge-label" x="' + lx + '" y="' + ly + '" text-anchor="' + anchor + '">' + esc(label) + '</text>';
  }
  const markers = Object.entries(color).map(([key, c]) => '<marker id="m-' + key + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="' + c + '"/></marker>').join('');
  svg.innerHTML = '<defs>' + markers + '</defs>' + out;
}

const picker = document.getElementById('repo');
picker.innerHTML = REPOS.map((r, i) => '<option value="' + i + '">' + esc(r.label) + '</option>').join('');
picker.onchange = render;
document.getElementById('period').onchange = render;
window.onresize = () => requestAnimationFrame(draw);
render();
</script>
</body>
</html>`;

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
