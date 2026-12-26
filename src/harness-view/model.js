// What the Harness view shows, built from a repository's record (harness-record.js) and its
// design. Shared by the page and the unit tests.
const harnessModel = (() => {
  const names = typeof module === 'object' ? require('../agents/agent-names').AGENT_NAMES : AGENT_NAMES;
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

  const emptyTiming = () => ({ recorded: null, samples: 0, measured: 0, partial: false });

  // Both records cover the same hook on the same day. The older total can
  // also include earlier runs from before measured sample counts began.
  function hookTotals(record, picked) {
    const hooks = {};
    const total = emptyTiming();
    for (const date of picked) {
      const day = record.days?.[date];
      if (!day) continue;
      for (const key of new Set([...Object.keys(day.hooks || {}), ...Object.keys(day.timings || {})])) {
        const legacy = day.hooks?.[key];
        const timing = day.timings?.[key];
        const entry = (hooks[key] ||= { runs: 0, results: {}, timing: emptyTiming() });
        const samples = Number.isSafeInteger(timing?.n) && timing.n > 0 && Number.isFinite(timing.ms) && timing.ms >= 0 ? timing.n : 0;
        const measured = samples ? timing.ms : 0;
        const runs = Math.max(legacy?.runs || 0, samples);
        entry.runs += runs;
        for (const [r, n] of Object.entries(legacy?.results || {})) add(entry.results, r, n);
        // The old writer initialized ms to zero even if no duration arrived.
        const recorded = Math.max(Number.isFinite(legacy?.ms) ? legacy.ms : 0, measured);
        for (const target of [total, entry.timing]) {
          if (recorded || samples) target.recorded = (target.recorded || 0) + recorded;
          target.samples += samples;
          target.measured += measured;
          if (runs > samples || recorded > measured) target.partial = true;
        }
      }
    }
    return { total, hooks };
  }

  // The record's days in `picked`, summed.
  function summed(record, picked) {
    const s = { days: [], toolsByDay: {}, sessions: 0, turns: 0, tools: {}, skills: {}, agents: {}, commands: {}, reads: {}, mcp: {},
      instructions: {}, loads: {}, loaded: {}, subagentLoads: {}, hooks: hookTotals(record, picked).hooks, rereads: {} };
    for (const d of picked) {
      const day = record.days?.[d];
      if (!day) continue;
      s.days.push(d);
      s.sessions += day.sessions || 0;
      s.turns += day.turns || 0;
      s.toolsByDay[d] = { tools: { ...(day.tools || {}) }, turns: day.turns || 0, sessions: day.sessions || 0 };
      delete s.toolsByDay[d].tools[HANDBACK];
      for (const name of ['tools', 'skills', 'agents', 'commands', 'reads', 'mcp', 'rereads']) for (const [key, n] of Object.entries(day[name] || {})) add(s[name], key, n);
      for (const [key, v] of Object.entries(day.instructions || {})) {
        const e = (s.instructions[key] ||= { type: v.type, n: 0 });
        e.n += v.sessions || 0;
      }
      // How often each file loaded, each day the larger of two counts: InstructionsLoaded, which
      // says why but is not sent for every file (auto memory) nor by an older Claude Code, and the
      // transcript's list, which every session has.
      const fromHook = Object.fromEntries(Object.entries(day.loads || {}).map(([key, v]) => [
        key, Math.max(sum(Object.values(v.reasons || {})), sum(Object.values(v.from || {}))),
      ]));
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
    }
    delete s.tools[HANDBACK];
    return s;
  }

  // The hook's key in the record: its event and command (shownCommand in harness-record.js), as
  // the design's id is `hook:<event>\t<command>`.
  const hookKey = (node) => node.id.slice('hook:'.length);

  // Claude identifies calls by name, reads by file. Only infer a missing call
  // after a full date boundary for both this definition and the live counters.
  function skillUse(record, node, days, now, ambiguous = false) {
    const file = (node.scope === 'user' ? '~/' : '') + node.file;
    const since = Math.max(node.available, Date.parse(record.counting?.tools), Date.parse(record.counting?.turns));
    let eligible = false;
    let viaTool = 0;
    let typed = 0;
    let reads = 0;
    for (const key of periodDays(days, now)) {
      const day = record.days?.[key];
      if (!day) continue;
      reads += day.skillReads?.[file] || 0;
      viaTool += day.skills?.[node.name] || 0;
      typed += day.commands?.[node.name] || 0;
      if (startOfDay(key) >= since && (day.turns || Object.keys(day.tools || {}).some((tool) => tool !== HANDBACK && day.tools[tool]))) eligible = true;
    }
    const count = ambiguous ? null : viaTool + typed || (eligible ? 0 : null);
    return { count, viaTool, typed, reads, file };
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
      };
      lanes.context.push(card);
      if (warn) findings.push({ kind: 'warn', type: 'link-not-import', id: card.id, key, from: card.linkedFrom });
      if (node && reads && !loaded && !s.rereads[key]) findings.push({ kind: 'info', type: 'read-not-loaded', id: card.id, key, reads, tokens: node.tokens });
      if (s.rereads[key]) findings.push({ kind: 'info', type: 'loaded-and-read', id: card.id, key, reads: s.rereads[key] });
    };
    for (const n of nodes.filter((x) => x.lane === 'context')) contextCard(n.key, n);
    for (const key of new Set([...Object.keys(s.loaded), ...Object.keys(s.subagentLoads), ...Object.keys(s.rereads)])) if (!shown.has(key)) contextCard(key, null);
    const subagentLoads = sum(Object.values(s.subagentLoads).map((v) => v.n));
    const subagentTokens = sum(Object.entries(s.subagentLoads).map(([key, v]) => v.n * (byId[`ctx:${key}`]?.tokens || 0)));
    if (subagentTokens) findings.unshift({ kind: 'warn', type: 'subagents-reload', id: null, agents: sum(Object.values(s.agents)), loads: subagentLoads, tokens: subagentTokens });

    // Commands and subagents.
    for (const n of nodes.filter((x) => x.lane === 'commands')) {
      const used = n.kind === 'agent' ? s.agents[n.name] || 0 : s.commands[n.name] || 0;
      lanes.commands.push({ id: definitionId(n.id, n), lane: 'commands', kind: n.kind, name: n.name, node: n, scope: n.scope, style: used ? 'used' : 'unused', used });
    }
    for (const [name, n] of Object.entries(s.agents)) {
      if (!designed.has(`agent:${name}`)) lanes.commands.push({ id: `agent:${name}`, lane: 'commands', kind: 'agent', name, node: null, scope: 'builtin', style: 'undeclared', used: n });
    }
    for (const [name, n] of Object.entries(s.commands)) {
      if (designed.has(`command:${name}`) || nodes.some((x) => x.lane === 'skills' && x.kind !== 'mcp' && x.name === name)) continue;
      lanes.commands.push({ id: `command:${name}`, lane: 'commands', kind: 'command', name, node: null, scope: 'builtin', style: 'undeclared', used: n });
    }

    // Skills and MCP servers. A skill typed as /name does not go through the Skill tool. A
    // repository's skill and the user's skill of the same name are separate cards.
    const skills = nodes.filter((x) => x.lane === 'skills');
    for (const n of skills) {
      // A server's tools are named mcp__<server>__<tool>, with what a tool name cannot hold made _.
      const mcpName = n.name.replace(/[^\w-]/g, '_');
      const ambiguous = skills.some((other) => other !== n && other.kind !== 'mcp' && other.name === n.name);
      const evidence = n.kind === 'mcp' ? null : skillUse(record, n, days, now, ambiguous);
      const used = evidence ? evidence.count : s.mcp[n.name] || s.mcp[mcpName] || 0;
      const mentions = edges.filter((e) => e.kind === 'mention' && e.to === n.id).map((e) => ({ file: e.from.slice(4), line: e.line }));
      const id = definitionId(`${n.id}\t${n.scope}`, n);
      lanes.skills.push({
        id, lane: 'skills', kind: n.kind || 'skill', name: n.name, node: n, scope: n.scope, style: used === null ? 'unknown' : used ? 'used' : 'unused', used,
        evidence, ambiguous, mentions,
      });
      if (evidence?.count === 0) findings.push({ kind: 'info', type: 'skill-unobserved', id, name: n.name, reads: evidence.reads });
    }
    // Servers used that the repository's .mcp.json does not declare: the user's, a plugin's, or
    // one taken out since. The record names a server as its tools are named.
    const declaredMcp = new Set(nodes.filter((x) => x.lane === 'skills' && x.kind === 'mcp').flatMap((x) => [x.name, x.name.replace(/[^\w-]/g, '_')]));
    for (const [name, n] of Object.entries(s.mcp)) {
      if (!declaredMcp.has(name)) lanes.skills.push({ id: `mcp:${name}`, lane: 'skills', kind: 'mcp', name, node: null, scope: 'unknown', style: 'undeclared', used: n, viaTool: 0, typed: 0, mentions: [] });
    }
    for (const [name, n] of Object.entries(s.skills)) {
      if (!designed.has(`skill:${name}`)) lanes.skills.push({ id: `skill:${name}`, lane: 'skills', kind: 'skill', name, node: null, scope: 'builtin', style: 'undeclared', used: n, viaTool: n, typed: 0, mentions: [] });
    }

    // Matcher counts describe possible events. Only Stop summaries enumerate
    // executions, including silent ones. Other attachments are partial evidence.
    const declaredHooks = new Set();
    const reported = new Set();
    function addHook(card, key, obs) {
      const blocked = obs.results.hook_blocking_error || 0;
      const failed = sum(['hook_non_blocking_error', 'hook_error', 'hook_failed', 'hook_failure'].map((name) => obs.results[name] || 0));
      const stop = card.event === 'Stop';
      lanes.hooks.push({
        ...card, key, runs: obs.runs, timing: obs.timing, blocked, failed, warn: Boolean(blocked || failed),
        executions: stop && obs.runs ? obs.runs : null,
        observations: stop ? null : obs.runs,
      });
      // Aggregates are keyed by event and command. Repeated declarations
      // share the evidence, so a block produces just one finding.
      if ((blocked || failed) && !reported.has(key)) {
        reported.add(key);
        findings.push({ kind: 'warn', type: 'hook-problem', id: card.id, event: card.event,
          name: card.name || card.command, blocked, failed });
      }
    }
    for (const n of nodes.filter((x) => x.lane === 'hooks')) {
      const key = hookKey(n);
      declaredHooks.add(key);
      const obs = s.hooks[key] || { runs: 0, timing: emptyTiming(), results: {} };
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
      addHook({
        id: `${n.id}\t${n.scope}\t${n.matcher || ''}`, lane: 'hooks', event: n.event, name: n.name, matcher: n.matcher || '', command: n.command, node: n, scope: n.scope,
        style: obs.runs ? 'used' : 'unknown', expected,
      }, key, obs);
    }
    for (const [key, v] of Object.entries(s.hooks)) {
      if (declaredHooks.has(key)) continue;
      const [event, command] = key.split('\t');
      const app = APP_HOOK.test(command);
      const unnamed = UNNAMED.test(command);
      addHook({
        id: `hook:${key}`, lane: 'hooks', event, command, node: null, scope: app ? 'worktabs' : unnamed ? 'unknown' : 'user', style: 'undeclared',
        app, unnamed, expected: null,
      }, key, v);
    }
    const counts = {};
    for (const [lane, cards] of Object.entries(lanes)) {
      counts[lane] = { designed: nodes.filter((n) => n.lane === lane).length, undeclared: cards.filter((c) => c.style === 'undeclared').length };
    }
    const tools = sum(Object.values(s.tools));
    return {
      period: { days, from: picked[0], to: picked.at(-1), recorded: s.days },
      totals: { sessions: s.sessions, turns: s.turns, tools },
      instructions: instructionMap(lanes.context, edges, s.days.length > 0),
      lanes, counts, findings: s.turns || tools ? findings : findings.filter((f) => f.type === 'hook-problem'),
      counting: record.counting || {},
    };
  }

  // Only unconditional roots and their transitive imports belong in the
  // startup estimate. Imports can form cycles or be shared by several files.
  function footprint(design) {
    const roots = new Set(design.nodes.filter((n) => n.lane === 'context' && ['root', 'rule'].includes(n.how)).map((n) => n.id));
    for (const id of roots) {
      for (const e of design.edges) if (e.kind === 'import' && e.from === id) roots.add(e.to);
    }
    const size = sum(design.nodes.filter((n) => roots.has(n.id)).map((n) => n.tokens || 0));
    return { claude: size, agents: design.nodes.find((n) => n.id === 'ctx:AGENTS.md')?.tokens ?? null };
  }

  // A complete activity day needs its agent's counters from local midnight.
  // Keep earlier observations visible even when the start of either counter is unknown.
  // `excludedDays` (reportData in harness-view-data.js) can go after 2027-01-14. See #485.
  function coverageFor(record, picked, provider, excludedDays, agents) {
    return agents.filter(({ id }) => provider === 'all' || id === provider).map(({ id: agent, counters }) => {
      const start = Math.max(...counters.map((key) => Date.parse(record.counting?.[key])));
      // The old rebuild filled Claude Code's days only.
      const excluded = agent === 'claude' ? excludedDays.filter((day) => picked.includes(day)) : [];
      return { agent, start: Number.isFinite(start) ? start : null, excluded,
        days: 0, active: 0, comparable: 0, sessions: 0, startsOnly: 0, turns: 0, tools: 0,
        agents: 0, skills: 0, mcp: 0, requests: 0, invocations: {}, reads: {}, skillFiles: {} };
    });
  }

  // Match each local date separately. Equal totals over the whole period can
  // hide a missing sample on one day and an unfinished turn on another.
  function codexTokens(days) {
    let total = null;
    let turns = 0;
    let matched = true;
    let cached = 0;
    let other = 0;
    let output = 0;
    for (const day of days) {
      if (day.tokens) total = (total || 0) + day.tokens;
      turns += day.turns || 0;
      if ((day.coveredTurns || 0) !== (day.turns || 0) || (day.coveredTokens || 0) !== (day.tokens || 0)) matched = false;
      cached += day.tokenParts?.cached || 0;
      other += day.tokenParts?.other || 0;
      output += day.tokenParts?.output || 0;
    }
    const classified = cached + other + output;
    return { total, turns, perTurn: total && turns && matched ? total / turns : null, classified,
      parts: classified ? { cached, other, output, hitRate: cached + other ? cached / (cached + other) : null } : null };
  }

  // A request, a denial and a question are independent signals. In particular
  // PermissionDenied need not have a corresponding PermissionRequest.
  // `agents`: those the report counts, each with the record's key of its days (harnessAgents).
  function activity(record, picked, provider, excludedDays = [], agents) {
    const coverage = coverageFor(record, picked, provider, excludedDays, agents);
    const daysKeys = new Map(agents.map((agent) => [agent.id, agent.daysKey]));
    // What only one agent records is summed while that agent is shown: Codex's tokens and
    // inventory, Claude Code's hook times and denial outcomes.
    const shown = (id) => coverage.some((row) => row.agent === id);
    const usage = codexTokens(shown('codex') ? picked.map((day) => record.codexDays?.[day]).filter(Boolean) : []);
    const a = { coverage, selected: picked.length, days: 0, active: 0, startsOnly: 0, sessions: 0, turns: 0, tools: 0, agents: 0, skills: 0, mcp: 0,
      tokens: usage.total, timing: hookTotals(record, shown('claude') ? picked : []), approvals: {}, history: [], codex: { usage, days: 0, tools: {}, mcp: {}, skills: {} } };
    for (const day of picked) {
      const recorded = coverage.map((row) => ({ row, source: record[daysKeys.get(row.agent)]?.[day] })).filter(({ source }) => source);
      if (!recorded.length) continue;
      a.days++;
      const daily = { day, requests: 0, denials: 0, questions: 0 };
      let active = false;
      for (const { row, source } of recorded) {
        row.days++;
        row.sessions += source.sessions || 0;
        for (const [name, n] of Object.entries(source.skills || {})) add(row.invocations, name, n);
        for (const [name, files] of Object.entries(source.skillFiles || {})) {
          for (const [file, n] of Object.entries(files)) add((row.skillFiles[name] ||= {}), file, n);
        }
        for (const [file, n] of Object.entries(source.skillReads || {})) add(row.reads, file, n);
        const calls = sum(Object.values(source.tools || {})) - (source.tools?.[HANDBACK] || 0);
        if (source.turns || calls) {
          active = true;
          row.active++;
          if (row.start !== null && row.start <= startOfDay(day)) row.comparable++;
        } else if (source.sessions) {
          row.startsOnly += source.sessions;
        }
        row.turns += source.turns || 0;
        row.tools += calls;
        for (const key of ['agents', 'skills', 'mcp']) row[key] += sum(Object.values(source[key] || {}));
        // Only Claude Code records denial outcomes, and the report's column of them is its own.
        const denies = row.agent === 'claude';
        for (const field of denies ? ['permissions', 'denials', 'questions'] : ['permissions', 'questions']) {
          for (const [tool, count] of Object.entries(source[field] || {})) {
            const kind = field === 'permissions' ? (tool === 'AskUserQuestion' ? 'questions' : 'requests') : field;
            const id = names[row.agent].label + ' · ' + tool;
            const byTool = (a.approvals[id] ||= { requests: 0, denials: denies ? 0 : null, questions: 0 });
            if (kind === 'requests') row.requests += count;
            daily[kind] += count;
            byTool[kind] += count;
          }
        }
      }
      if (active) a.active++;
      const codex = shown('codex') && record.codexDays?.[day];
      if (codex) {
        a.codex.days++;
        for (const key of ['tools', 'skills', 'mcp']) {
          for (const [name, n] of Object.entries(codex[key] || {})) add(a.codex[key], name, n);
        }
      }
      if (daily.requests || daily.denials || daily.questions) a.history.push(daily);
    }
    for (const key of ['sessions', 'startsOnly', 'turns', 'tools', 'agents', 'skills', 'mcp']) {
      a[key] = sum(coverage.map((row) => row[key]));
    }
    return a;
  }

  function callsPerTurn(row) {
    return row.turns ? (row.tools / row.turns).toFixed(1) : null;
  }

  // Compare at most a week on either side. The commit day may contain
  // activity under both versions. Today is still incomplete.
  function aroundChange(record, change, now, provider, excludedDays = [], agents) {
    const days = periodDays(30, now).slice(0, -1);
    const i = days.indexOf(change);
    const width = Math.min(7, i, days.length - i - 1);
    if (width < 1) return null;
    const window = (picked) => ({ from: picked[0], to: picked.at(-1), ...activity(record, picked, provider, excludedDays, agents) });
    const before = window(days.slice(i - width, i));
    const after = window(days.slice(i + 1, i + 1 + width));
    // A single active date on either side gives no evidence of repeatability.
    const limited = [before, after].some((side) => side.coverage.some((row) => row.comparable < 2));
    return { before, after, limited };
  }

  // Keep directed pairs instead of walking a tree. Shared files and cycles
  // have one entry per path, and a repeated import cannot multiply a count.
  function instructionMap(cards, edges, recorded) {
    const files = new Map();
    const pairs = new Map();
    function file(id, card = null) {
      if (!files.has(id)) files.set(id, {
        id, key: id.slice(4), scope: card?.scope || (id.startsWith('ctx:~/') ? 'user' : 'unknown'),
        current: Boolean(card?.node), loaded: recorded && card ? card.loaded : null,
        parents: [], children: [], unassigned: null,
      });
      return files.get(id);
    }
    function pair(from, to) {
      const key = JSON.stringify([from, to]);
      if (!pairs.has(key)) {
        const edge = { from, to, imported: false, linked: false, loads: null };
        pairs.set(key, edge);
        file(from).children.push(edge);
        file(to).parents.push(edge);
      }
      return pairs.get(key);
    }
    for (const card of cards) file(card.id, card);
    for (const edge of edges) {
      if (edge.kind === 'import') pair(edge.from, edge.to).imported = true;
      if (edge.kind === 'link') pair(edge.from, edge.to).linked = true;
    }
    for (const card of cards) {
      for (const [source, count] of Object.entries(card.from)) {
        if (Number.isSafeInteger(count) && count > 0) pair('ctx:' + source, card.id).loads = count;
      }
    }
    for (const entry of files.values()) {
      if (entry.loaded !== null) entry.unassigned = Math.max(0, entry.loaded - sum(entry.parents.map((e) => e.loads || 0)));
    }
    return files;
  }

  // Findings can share a file, and the subagent summary has no card.
  // Keep the exact observation across refreshes even when the list changes order.
  function reportItem(view, id, type) {
    const card = Object.values(view.lanes).flat().find((c) => c.id === id);
    const finding = type && view.findings.find((f) => f.id === id && f.type === type);
    if (finding) return { card, finding };
    return card ? { card, finding: null } : null;
  }

  return { reportItem, activity, callsPerTurn, footprint, aroundChange, buildHarness, skillUse, summed, periodDays, dayOf, startOfDay };
})();
if (typeof module === 'object') module.exports = harnessModel;
