// What the Harness view shows, built from a repository's record (harness-record.js) and its
// design (harness-design.js): the lanes of cards, the findings, and which counts are estimated
// (rebuilt from transcripts, harness-rebuild.js). Pure, so the page and the unit tests share it.
// It returns data, not text: the page puts it into words with t().
const harnessModel = (() => {
  const DAY = 24 * 60 * 60 * 1000;
  // The tool events whose hooks run once per matching tool call.
  const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied'];
  // Claude Code sometimes writes these in place of a hook's command; which hook it was is lost.
  const UNNAMED = /^(http|command|prompt|agent) hook$/;
  // The hook Worktabs adds to every conversation it starts (hook-events.js), as the record names it.
  const APP_HOOK = /127\.0\.0\.1:<port>\/hook/;
  // The tool a subagent hands its result back through: one per Agent call, not the agent's work.
  const HANDBACK = 'SubagentHandback';

  const pad = (n) => String(n).padStart(2, '0');
  // The local date of a time, as YYYY-MM-DD (dayOf in harness-record.js).
  const dayOf = (time) => {
    const date = new Date(time);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  const startOfDay = (day) => {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date).getTime();
  };
  const add = (map, key, n) => { map[key] = (map[key] || 0) + n; };
  const sum = (values) => values.reduce((a, n) => a + n, 0);

  // The days of the period that ends today, oldest first.
  function periodDays(days, now) {
    const today = startOfDay(dayOf(now));
    // Days, not 24-hour steps: a day that changes the clock (daylight saving) is 23 or 25 hours.
    return Array.from({ length: days }, (_, i) => {
      const date = new Date(today);
      date.setDate(date.getDate() - (days - 1 - i));
      return dayOf(date.getTime());
    });
  }

  // Whether a day's counts were rebuilt from transcripts rather than recorded: the record was
  // rebuilt up to `until`, so a day that began before it holds rebuilt counts.
  function estimatedDay(record, day) {
    const until = record.rebuilt ? Date.parse(record.rebuilt.until) : NaN;
    return Number.isFinite(until) && startOfDay(day) < until;
  }

  // The record's days in `picked`, summed.
  function summed(record, picked) {
    const s = { days: [], toolsByDay: {}, sessions: 0, turns: 0, tools: {}, skills: {}, agents: {}, commands: {}, reads: {}, mcp: {},
      instructions: {}, loads: {}, loaded: {}, subagentLoads: {}, hooks: {}, hookLast: {} };
    for (const d of picked) {
      const day = record.days?.[d];
      if (!day) continue;
      s.days.push(d);
      s.sessions += day.sessions || 0;
      s.turns += day.turns || 0;
      s.toolsByDay[d] = { tools: { ...(day.tools || {}) }, turns: day.turns || 0, sessions: day.sessions || 0 };
      delete s.toolsByDay[d].tools[HANDBACK];
      for (const name of ['tools', 'skills', 'agents', 'commands', 'reads', 'mcp']) for (const [key, n] of Object.entries(day[name] || {})) add(s[name], key, n);
      for (const [key, v] of Object.entries(day.instructions || {})) {
        const e = (s.instructions[key] ||= { type: v.type, n: 0 });
        e.n += v.sessions || 0;
      }
      // How often each file loaded, each day the larger of two counts: InstructionsLoaded, which
      // says why but is not sent for every file (auto memory) nor by an older Claude Code, and the
      // transcript's list, which every session has.
      const fromHook = Object.fromEntries(Object.entries(day.loads || {}).map(([key, v]) => [key, sum(Object.values(v.reasons || {}))]));
      const fromTranscript = Object.fromEntries(Object.entries(day.instructions || {}).map(([key, v]) => [key, v.sessions || 0]));
      for (const key of new Set([...Object.keys(fromHook), ...Object.keys(fromTranscript)])) add(s.loaded, key, Math.max(fromHook[key] || 0, fromTranscript[key] || 0));
      for (const [key, v] of Object.entries(day.subagentLoads || {})) {
        const e = (s.subagentLoads[key] ||= { type: v.type, n: 0 });
        e.n += v.loads || 0;
      }
      for (const [key, v] of Object.entries(day.loads || {})) {
        const e = (s.loads[key] ||= { type: v.type, reasons: {}, from: {} });
        for (const [r, n] of Object.entries(v.reasons || {})) add(e.reasons, r, n);
        for (const [f, n] of Object.entries(v.from || {})) add(e.from, f, n);
      }
      for (const [key, v] of Object.entries(day.hooks || {})) {
        const e = (s.hooks[key] ||= { runs: 0, ms: 0, results: {} });
        e.runs += v.runs || 0;
        e.ms += v.ms || 0;
        for (const [r, n] of Object.entries(v.results || {})) add(e.results, r, n);
        if (!s.hookLast[key] || d > s.hookLast[key]) s.hookLast[key] = d;
      }
    }
    delete s.tools[HANDBACK];
    return s;
  }

  // The hook's key in the record: its event and command (shownCommand in harness-record.js), as
  // the design's id is `hook:<event>\t<command>`.
  const hookKey = (node) => node.id.slice('hook:'.length);

  // The comparison always ends today, even if the selected period has no uses. A period with
  // no record at all is different from one where the skill was never used.
  function skillUse(record, name, days, now) {
    let count = null;
    let estimated = false;
    for (const key of periodDays(days, now)) {
      const day = record.days?.[key];
      if (!day) continue;
      const uses = (day.skills?.[name] || 0) + (day.commands?.[name] || 0);
      count = (count || 0) + uses;
      if (uses && estimatedDay(record, key)) estimated = true;
    }
    return { count, estimated };
  }

  /**
   * The view of one repository over the `days` that end today.
   * @param {{ record: any, design: { nodes: any[], edges: any[] }, hookSince?: Record<string, string> }} data
   * @param {number} days
   * @param {number} now
   */
  function buildHarness(data, days, now) {
    const { record } = data;
    const nodes = data.design?.nodes || [];
    const edges = data.design?.edges || [];
    const picked = periodDays(days, now);
    const s = summed(record, picked);
    // The same sums over the estimated days only: a card whose count has any of them is marked.
    const est = summed(record, picked.filter((d) => estimatedDay(record, d)));
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    const designed = new Set(nodes.map((n) => n.id));
    const lanes = { context: [], commands: [], skills: [], hooks: [] };
    const findings = [];
    // A skill or subagent's display name can differ from its filename. Keep separately
    // selectable cards even when several definitions use the same name.
    const definitions = new Set();
    function definitionId(id, node) {
      if (definitions.has(id)) return `${id}\t${node.scope}\t${node.file}`;
      definitions.add(id);
      return id;
    }
    const estimated = est.days.length ? { from: est.days[0], to: est.days.at(-1) } : null;

    // Instruction files.
    const shown = new Set();
    const contextCard = (key, node) => {
      shown.add(key);
      const loaded = s.loaded[key] || 0;
      const reads = s.reads[key] || 0;
      const subagents = s.subagentLoads[key]?.n || 0;
      const linked = edges.find((e) => e.kind === 'link' && e.to === `ctx:${key}`);
      const imported = edges.find((e) => e.kind === 'import' && e.to === `ctx:${key}`);
      const type = s.loads[key]?.type || s.instructions[key]?.type || s.subagentLoads[key]?.type || '';
      const scope = node ? node.scope : type === 'AutoMem' ? 'memory' : key.startsWith('~/') ? 'user' : 'repo';
      const warn = Boolean(node && !loaded && linked && !imported);
      const card = {
        id: `ctx:${key}`, lane: 'context', key, node: node || null, scope, type,
        how: node ? node.how : type === 'AutoMem' ? 'memory' : type === 'Nested' ? 'nested' : 'loaded',
        style: !node ? 'undeclared' : loaded || reads || subagents ? 'used' : 'unused', warn,
        loaded, reads, subagents, sessions: s.sessions,
        reasons: s.loads[key]?.reasons || {}, from: s.loads[key]?.from || {},
        importedFrom: imported ? imported.from.slice(4) : null, linkedFrom: linked && !imported ? linked.from.slice(4) : null,
        estimated: Boolean(est.loaded[key] || est.reads[key] || est.subagentLoads[key]?.n),
      };
      lanes.context.push(card);
      if (warn) findings.push({ kind: 'warn', type: 'link-not-import', id: card.id, key, from: card.linkedFrom });
      if (node && reads && !loaded) findings.push({ kind: 'info', type: 'read-not-loaded', id: card.id, key, reads, tokens: node.tokens });
      if (loaded && reads) findings.push({ kind: 'info', type: 'loaded-and-read', id: card.id, key, loaded, reads });
    };
    for (const n of nodes.filter((x) => x.lane === 'context')) contextCard(n.key, n);
    for (const key of new Set([...Object.keys(s.loaded), ...Object.keys(s.subagentLoads)])) if (!shown.has(key)) contextCard(key, null);
    const subagentLoads = sum(Object.values(s.subagentLoads).map((v) => v.n));
    const subagentTokens = sum(Object.entries(s.subagentLoads).map(([key, v]) => v.n * (byId[`ctx:${key}`]?.tokens || 0)));
    if (subagentTokens) findings.unshift({ kind: 'warn', type: 'subagents-reload', id: null, agents: sum(Object.values(s.agents)), loads: subagentLoads, tokens: subagentTokens });

    // Commands and subagents.
    for (const n of nodes.filter((x) => x.lane === 'commands')) {
      const used = n.kind === 'agent' ? s.agents[n.name] || 0 : s.commands[n.name] || 0;
      const fromEstimate = n.kind === 'agent' ? est.agents[n.name] : est.commands[n.name];
      lanes.commands.push({ id: definitionId(n.id, n), lane: 'commands', kind: n.kind, name: n.name, node: n, scope: n.scope, style: used ? 'used' : 'unused', used, estimated: Boolean(fromEstimate) });
    }
    for (const [name, n] of Object.entries(s.agents)) {
      if (!designed.has(`agent:${name}`)) lanes.commands.push({ id: `agent:${name}`, lane: 'commands', kind: 'agent', name, node: null, scope: 'builtin', style: 'undeclared', used: n, estimated: Boolean(est.agents[name]) });
    }
    for (const [name, n] of Object.entries(s.commands)) {
      if (designed.has(`command:${name}`) || nodes.some((x) => x.lane === 'skills' && x.kind !== 'mcp' && x.name === name)) continue;
      lanes.commands.push({ id: `command:${name}`, lane: 'commands', kind: 'command', name, node: null, scope: 'builtin', style: 'undeclared', used: n, estimated: Boolean(est.commands[name]) });
    }

    // Skills and MCP servers. A skill typed as /name does not go through the Skill tool. A
    // repository's skill and the user's skill of the same name are separate cards.
    for (const n of nodes.filter((x) => x.lane === 'skills')) {
      // A server's tools are named mcp__<server>__<tool>, with what a tool name cannot hold made _.
      const mcpName = n.name.replace(/[^\w-]/g, '_');
      const used = n.kind === 'mcp' ? s.mcp[n.name] || s.mcp[mcpName] || 0 : (s.skills[n.name] || 0) + (s.commands[n.name] || 0);
      const fromEstimate = n.kind === 'mcp' ? est.mcp[n.name] || est.mcp[mcpName] : est.skills[n.name] || est.commands[n.name];
      const mentions = edges.filter((e) => e.kind === 'mention' && e.to === n.id).map((e) => ({ file: e.from.slice(4), line: e.line }));
      const id = definitionId(`${n.id}\t${n.scope}`, n);
      lanes.skills.push({
        id, lane: 'skills', kind: n.kind || 'skill', name: n.name, node: n, scope: n.scope, style: used ? 'used' : 'unused', used,
        viaTool: s.skills[n.name] || 0, typed: s.commands[n.name] || 0, mentions, estimated: Boolean(fromEstimate),
      });
      if (!used && n.kind !== 'mcp') findings.push({ kind: 'info', type: 'skill-unused', id, name: n.name });
    }
    // Servers used that the repository's .mcp.json does not declare: the user's, a plugin's, or
    // one taken out since. The record names a server as its tools are named.
    const declaredMcp = new Set(nodes.filter((x) => x.lane === 'skills' && x.kind === 'mcp').flatMap((x) => [x.name, x.name.replace(/[^\w-]/g, '_')]));
    for (const [name, n] of Object.entries(s.mcp)) {
      if (!declaredMcp.has(name)) lanes.skills.push({ id: `mcp:${name}`, lane: 'skills', kind: 'mcp', name, node: null, scope: 'unknown', style: 'undeclared', used: n, viaTool: 0, typed: 0, mentions: [], estimated: Boolean(est.mcp[name]) });
    }
    for (const [name, n] of Object.entries(s.skills)) {
      if (!designed.has(`skill:${name}`)) lanes.skills.push({ id: `skill:${name}`, lane: 'skills', kind: 'skill', name, node: null, scope: 'builtin', style: 'undeclared', used: n, viaTool: n, typed: 0, mentions: [], estimated: Boolean(est.skills[name]) });
    }

    // Hooks: how often each should have run, and how often the transcript shows it spoke.
    const declaredHooks = new Set();
    for (const n of nodes.filter((x) => x.lane === 'hooks')) {
      const key = hookKey(n);
      declaredHooks.add(key);
      const obs = s.hooks[key] || { runs: 0, ms: 0, results: {} };
      // Only the days since the hook was added count toward how often it should have run.
      const since = data.hookSince?.[n.id] || '';
      const tally = { tools: {}, turns: 0, sessions: 0 };
      for (const [d, counts] of Object.entries(s.toolsByDay)) {
        if (d < since) continue;
        tally.turns += counts.turns;
        tally.sessions += counts.sessions;
        for (const [tool, c] of Object.entries(counts.tools)) add(tally.tools, tool, c);
      }
      let expected = null;
      if (TOOL_EVENTS.includes(n.event)) {
        const all = !n.matcher || n.matcher === '*';
        let re = null;
        try {
          re = all ? null : new RegExp(`^(?:${n.matcher})$`);
        } catch {
          re = /$^/;
        }
        const parts = Object.entries(tally.tools).filter(([tool]) => all || re.test(tool));
        expected = { n: sum(parts.map(([, c]) => c)), parts, per: 'calls', since, complete: false };
      } else if (n.event === 'Stop') {
        // Every Stop hook run is in the transcript (stop_hook_summary), silent or not.
        expected = { n: tally.turns, parts: [['turns', tally.turns]], per: 'turns', since, complete: true };
      } else if (n.event === 'SessionStart') {
        expected = { n: tally.sessions, parts: [['sessions', tally.sessions]], per: 'sessions', since, complete: false };
      }
      const blocked = obs.results.hook_blocking_error || 0;
      // One command can be declared twice (two matchers, or two settings files): a card for each.
      lanes.hooks.push({
        id: `${n.id}\t${n.scope}\t${n.matcher || ''}`, lane: 'hooks', event: n.event, name: n.name, matcher: n.matcher || '', command: n.command, node: n, scope: n.scope,
        style: expected && !expected.n && !obs.runs ? 'unused' : 'used', runs: obs.runs, ms: obs.ms, blocked, expected,
        estimated: Boolean(est.hooks[key]?.runs),
      });
      if (expected && !expected.complete && expected.n) findings.push({ kind: 'info', type: obs.runs ? 'hook-spoke' : 'hook-silent', id: `${n.id}\t${n.scope}\t${n.matcher || ''}`, name: n.name, runs: obs.runs, expected: expected.n });
    }
    // Hooks run that no settings file declares now. Those last seen on rebuilt days were taken out
    // of the settings since: they go together in one card. The others likely come from a plugin,
    // which the design does not read yet.
    const gone = [];
    for (const [key, v] of Object.entries(s.hooks)) {
      if (declaredHooks.has(key)) continue;
      const [event, command] = key.split('\t');
      const app = APP_HOOK.test(command);
      const unnamed = UNNAMED.test(command);
      const last = s.hookLast[key];
      if (!app && !unnamed && estimatedDay(record, last)) {
        gone.push({ key, event, command, runs: v.runs, last });
        continue;
      }
      lanes.hooks.push({
        id: `hook:${key}`, lane: 'hooks', event, command, node: null, scope: app ? 'worktabs' : unnamed ? 'unknown' : 'user', style: 'undeclared',
        app, unnamed, runs: v.runs, ms: v.ms, blocked: v.results.hook_blocking_error || 0, expected: null, estimated: Boolean(est.hooks[key]?.runs),
      });
    }
    if (gone.length) {
      const runs = sum(gone.map((h) => h.runs));
      const last = gone.map((h) => h.last).sort().at(-1);
      lanes.hooks.push({ id: 'hooks:gone', lane: 'hooks', gone, node: null, scope: 'user', style: 'undeclared', runs, last, estimated: true });
      findings.push({ kind: 'warn', type: 'hooks-gone', id: 'hooks:gone', count: gone.length, runs, last });
    }

    const counts = {};
    for (const [lane, cards] of Object.entries(lanes)) {
      counts[lane] = { designed: nodes.filter((n) => n.lane === lane).length, undeclared: cards.filter((c) => c.style === 'undeclared').length };
    }
    const tools = sum(Object.values(s.tools));
    return {
      period: { days, from: picked[0], to: picked.at(-1), recorded: s.days },
      totals: { sessions: s.sessions, turns: s.turns, tools },
      estimated, lanes, counts, findings: s.days.length ? findings : [],
      counting: record.counting || {},
    };
  }

  return { buildHarness, skillUse, summed, periodDays, estimatedDay, dayOf, startOfDay, hookKey, DAY };
})();
if (typeof module === 'object') module.exports = harnessModel;
