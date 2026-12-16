// Shared dates for the single-provider reports and the combined Harness report.
// Use local time so the first Codex day is partial in every test timezone.
function overlappingActivity() {
  const now = new Date(2026, 11, 14, 18).getTime();
  const since = new Date(2026, 10, 1).toISOString();
  const codex = new Date(2026, 11, 12, 14, 30).toISOString();
  return {
    now, excludedDays: ['2026-12-07'],
    record: {
      counting: { turns: since, tools: since, codex, sessions: since },
      days: {
        '2026-12-08': { sessions: 3 },
        '2026-12-09': { turns: 1 },
        '2026-12-10': { sessions: 2, tools: { SubagentHandback: 1 } },
        '2026-12-11': { tools: { Read: 2 } },
        '2026-12-12': { sessions: 1 },
        '2026-12-13': { turns: 2, tools: { Bash: 4 } },
      },
      codexDays: {
        '2026-12-12': { turns: 1 },
        '2026-12-13': { tools: { commandExecution: 7 } },
      },
    },
  };
}

function hookSample() {
  const hook = (event, name, matcher = '') => ({ id: 'hook:' + event + '\t' + name, command: name, event, name,
    scope: 'repo', lane: 'hooks', matcher });
  const start = hook('SessionStart', 'session-start.sh');
  const post = hook('PostToolUse', 'checks.js', 'Bash|PowerShell');
  const stop = hook('Stop', 'checks.js');
  const design = { nodes: [start, post, stop], edges: [] };
  const day = { sessions: 6, turns: 48, tools: { Bash: 600, PowerShell: 29, Read: 81 }, hooks: {
    'Stop\tchecks.js': { runs: 48, ms: 10803, results: { hook_success: 48 } },
  } };
  return { design, record: { days: { '2026-12-12': day } } };
}

function instructionSample() {
  const root = 'CLAUDE.md';
  const usage = 'docs/usage.md';
  const dev = 'docs/dev.md';
  const nodes = [root, usage, dev, 'AGENTS.md'].map((key) => ({
    id: 'ctx:' + key, key, scope: 'repo', lane: 'context', tokens: 100, bytes: 400,
    how: key === root ? 'root' : key === 'AGENTS.md' ? 'codex' : 'import',
  }));
  const edge = (from, to, kind = 'import') => ({ from: 'ctx:' + from, to: 'ctx:' + to, kind });
  const edges = [edge(root, usage), edge(root, dev), edge(dev, usage), edge(dev, 'AGENTS.md', 'link')];
  const days = {
    '2026-12-10': { turns: 4, loads: {
      [root]: { reasons: { session_start: 4 } },
      [usage]: { reasons: { include: 15 }, from: { [root]: 12, [dev]: 3 } },
      [dev]: { reasons: { include: 7 }, from: { [root]: 7 } },
    } },
    '2026-11-28': { loads: { [usage]: { reasons: { include: 1, session_start: 2 }, from: { 'old.md': 1 } } } },
  };
  return { design: { nodes, edges }, record: { days } };
}

module.exports = { overlappingActivity, hookSample, instructionSample };
