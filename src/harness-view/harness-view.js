// The Harness view's page: one repository's harness as designed (its files) laid over what its
// Claude Code sessions used (the record), in four lanes, with an inspector for the card selected
// and the findings above the lanes. What it shows is built by model.js; this puts it into words.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const NUMBER = new Intl.NumberFormat(pageLanguage);
const num = (n) => NUMBER.format(n);
const DATE = new Intl.DateTimeFormat(pageLanguage, { month: 'numeric', day: 'numeric' });
const date = (day) => DATE.format(new Date(harnessModel.startOfDay(day)));
// Token counts, short: 5.5k.
const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

const SCOPES = {
  repo: t('Repository'), local: t('Local'), user: t('User'), memory: t('Memory'),
  worktabs: 'Worktabs', builtin: t('Built in'), unknown: t('Unknown'),
};
const HOW = {
  root: t('Root file'), import: t('Imported'), rule: t('Rule'), 'path-rule': t('Path rule'), nested: t('Nested'),
  codex: t('Codex instructions'), memory: t('Auto memory'), loaded: t('Loaded'),
};
const REASONS = {
  session_start: t('start'), include: t('import'), path_glob_match: t('path rule'), nested_traversal: t('nested'), compact: t('compaction'),
};

const chip = (scope) => `<span class="chip s-${esc(scope)}">${esc(SCOPES[scope] || scope)}</span>`;
// A file's label: with its folders inside the repository, without them for the user's files.
const fileLabel = (key) => (key.startsWith('~/') ? key.split('/').pop() : key);
// Set the widths once the bars are in the page.
const bar = (part, whole) => (whole ? `<div class="bar"><i data-width="${Math.min(100, (part / whole) * 100)}"></i></div>` : '');

let data = null;
let view = null;
// The header outlives the report. Only these choices need to survive reopening it.
let selection = { repo: null, folder: null, card: null, finding: null, change: null };

// ---- Cards

function contextCard(c) {
  const how = HOW[c.how] || c.how;
  const lines = [t('Loaded {count}', { count: `<b>${num(c.loaded)}</b>` })];
  if (c.reads) lines.push(t('read by agents {count}', { count: `<b>${num(c.reads)}</b>` }));
  if (c.subagents) lines.push(t('subagents {count}', { count: `<b>${num(c.subagents)}</b>` }));
  const imports = view.instructions.get(c.id).parents.filter((e) => e.imported);
  const from = imports.length > 1 ? esc(t('Imported by {count} files', { count: num(imports.length) }))
    : c.importedFrom ? t('{how} from {file}', { how: esc(how), file: esc(c.importedFrom) }) : esc(how);
  return `<div class="t"><span class="mono">${esc(fileLabel(c.key))}</span>${chip(c.scope)}</div>`
    + `<div class="m">${c.node ? `${esc(t('≈ {count} tokens', { count: tok(c.node.tokens) }))} · ` : ''}${from}<br>${lines.join(' · ')}</div>${bar(c.loaded, c.sessions)}`;
}

function commandCard(c) {
  const name = c.kind === 'command' ? `/${c.name}` : c.name;
  const kind = c.kind === 'agent' ? t('Subagent') : t('Command');
  return `<div class="t"><span class="mono">${esc(name)}</span>${chip(c.scope)}</div><div class="m">${esc(kind)} · <b>${num(c.used)}</b></div>`;
}

function skillCounts(count, reads) {
  return t('Calls by name {count} · reads {reads}', { count: count === null ? '—' : num(count), reads: reads ? num(reads) : '—' });
}

function skillCard(c) {
  const used = c.kind === 'mcp'
    ? t('MCP server · calls {count}', { count: `<b>${num(c.used)}</b>` })
    : esc(skillCounts(c.used, c.evidence?.reads));
  const named = c.mentions.length ? `<br>${t('Named in {files}', { files: esc(c.mentions.map((m) => `${m.file}:${m.line}`).join(', ')) })}` : '';
  return `<div class="t"><span class="mono">${esc(c.name)}</span>${chip(c.scope)}</div><div class="m">${used}${named}</div>`;
}

function hookLabel(c) {
  return c.app ? t('App hook') : c.unnamed ? t('Unnamed hook') : c.name || c.command;
}

function hookLine(c) {
  const lines = [];
  if (c.expected) lines.push(t('Potential matches {count}', { count: num(c.expected.n) }));
  if (c.executions !== null) lines.push(t('Confirmed runs {count}', { count: num(c.executions) }));
  else if (c.observations) lines.push(t('Result records {count}', { count: num(c.observations) }));
  else lines.push(t('No run evidence'));
  if (c.blocked) lines.push(t('Blocks {count}', { count: num(c.blocked) }));
  if (c.failed) lines.push(t('Errors {count}', { count: num(c.failed) }));
  if (c.timing.recorded !== null) lines.push(timingLine(c.timing));
  return esc(lines.join(' · '));
}

function hookCard(c) {
  const matcher = c.matcher ? ` · <span class="mono">${esc(c.matcher)}</span>` : '';
  return `<div class="t">${esc(c.event)}${chip(c.scope)}</div><div class="m"><span class="mono">${esc(hookLabel(c))}</span>${matcher}<br>${hookLine(c)}</div>`;
}

const LANES = [
  ['context', t('Instruction files'), contextCard],
  ['commands', t('Commands and subagents'), commandCard],
  ['skills', t('Skills and MCP servers'), skillCard],
  ['hooks', t('Hooks'), hookCard],
];

// ---- Findings

function findingText(f) {
  switch (f.type) {
    case 'link-not-import':
      return [t('No recorded load for {file}', { file: f.key }), t('{from} links to it, but a link is not an @import.', { from: f.from })];
    case 'read-not-loaded':
      return [t('Agents read {file} on their own', { file: f.key }), t('Read by agents: {reads}. No load was recorded. Importing it would load it every time ({tokens} tokens).', { reads: num(f.reads), tokens: tok(f.tokens) })];
    case 'loaded-and-read':
      return [t('{file} was read after loading', { file: f.key }), t('Reads after a load in the same session: {count}', { count: num(f.reads) })];
    case 'subagents-reload':
      return [t('Subagents load the instructions again'), t('Subagents: {agents}. Instruction files loaded by them: {loads}, about {tokens} tokens in all.', { agents: num(f.agents), loads: num(f.loads), tokens: tok(f.tokens) })];
    case 'skill-unobserved':
      return [t('{name} · no explicit invocation in the last {days} days', { name: f.name, days: view.period.days }),
        t('Confirmed file reads {count}. A read alone does not show that the skill ran.', { count: f.reads ? num(f.reads) : '—' })];
    case 'hook-problem':
      return [t('{event} · {name} · blocks {blocked} · errors {failed}', { event: f.event, name: f.name, blocked: num(f.blocked), failed: num(f.failed) }),
        t('Check the hook result for this event. A block may be intentional.')];
    default:
      return [f.type, ''];
  }
}

// ---- Inspector

function table(rows) {
  return `<table><tr><th></th><th>${esc(t('Designed'))}</th><th>${esc(t('Observed'))}</th></tr>`
    + rows.map(([label, designed, observed]) => `<tr><td>${esc(label)}</td><td>${designed}</td><td>${observed}</td></tr>`).join('')
    + '</table>';
}

function inspector(c) {
  if (c.lane === 'context') {
    const reasons = Object.entries(c.reasons).map(([r, n]) => `${esc(REASONS[r] || r)} ${num(n)}`).join(', ');
    const from = Object.entries(c.from).map(([f, n]) => `${esc(f)} ${num(n)}`).join(', ');
    const how = c.node ? esc(HOW[c.how] || c.how) : '—';
    return `<h3><span class="mono">${esc(c.key)}</span>${chip(c.scope)}</h3>`
      + `<div class="sub">${c.node ? esc(t('{bytes} bytes ≈ {tokens} tokens', { bytes: num(c.node.bytes), tokens: tok(c.node.tokens) })) + (c.node.paths ? ` · ${esc(c.node.paths.join(', '))}` : '') : esc(t('Not declared in this repository'))}</div>`
      + table([
        [t('Loaded'), how, `<b>${num(c.loaded)}</b>${reasons ? `<br>${reasons}` : ''}${from ? `<br>${t('From {files}', { files: from })}` : ''}`],
        [t('Read'), '—', c.reads ? t('By agents {count}', { count: `<b>${num(c.reads)}</b>` }) : '0'],
        [t('Subagents'), esc(t('Each subagent loads it again')), c.subagents ? `<b>${num(c.subagents)}</b>${c.node ? ` ${esc(t('≈ {count} tokens', { count: tok(c.subagents * c.node.tokens) }))}` : ''}` : '0'],
      ])
      + `<div class="help">${esc(t('"Loaded" counts Claude Code\'s InstructionsLoaded hook, which says why, or the files the transcript lists, which every session has: each day the larger. "Read" counts Read calls on the file.'))}</div>`;
  }
  if (c.lane === 'hooks') {
    const e = c.expected;
    const parts = e ? e.parts.map(([what, n]) => `${esc(what === 'turns' ? t('turns') : what === 'sessions' ? t('starts') : what)} ${num(n)}`).join(' + ') || esc(t('no matching calls')) : '—';
    const note = c.event === 'Stop' ? t('Stop summaries include silent runs. Missing summaries leave the run count unknown.')
      : t('A matching event is only an upper bound. Hooks can filter events or finish silently. The transcript can show output or a block without giving a complete run count.');
    const why = c.app ? t('Worktabs adds this hook for conversation state badges.')
      : c.unnamed ? t('Claude Code omitted the command, so these results cannot be linked to a specific script.')
        : !c.node ? t('This hook is absent from the settings files in this report.') : '';
    return `<h3>${esc(c.event)} · ${esc(hookLabel(c))}${chip(c.scope)}</h3><div class="sub mono">${esc(c.command)}</div>`
      + table([
        [t('Potential matches'), esc(c.matcher || c.event) + (e?.since ? `<br>${esc(t('since {day}', { day: date(e.since) }))}` : ''), parts],
        [t('Confirmed runs'), '—', c.executions === null ? '—' : num(c.executions)],
        [t('Result records'), '—', c.observations === null ? '—' : num(c.observations)],
        [t('Blocked'), '—', num(c.blocked)],
        [t('Errors'), '—', num(c.failed)],
        ...timingFields().map(([label, read]) => [label, '—', esc(read(c.timing))]),
      ])
      + `<div class="help">${esc([why, note].filter(Boolean).join(' '))}</div>`;
  }
  if (c.lane === 'skills') {
    const how = c.kind === 'mcp' ? t('(tool calls)') : c.node && c.used !== null
      ? t('(Skill tool {tool}, typed {typed})', { tool: num(c.evidence.viaTool), typed: num(c.evidence.typed) }) : '';
    const calls = c.ambiguous && c.evidence ? t('Several definitions share this name. Calls cannot be assigned to one file.')
      : c.used === null ? t('Insufficient evidence') : num(c.used);
    return `<h3><span class="mono">${esc(c.name)}</span>${chip(c.scope)}</h3>`
      + `<div class="sub">${esc(c.node?.description || (c.node ? '' : t('Not declared in this repository')))}</div>`
      + table([[c.kind === 'mcp' ? t('Used') : t('Calls by name'), c.mentions.length ? esc(t('Named in {files}', { files: c.mentions.map((m) => `${m.file}:${m.line}`).join(', ') })) : '—', `<b>${esc(calls)}</b> ${esc(how)}`],
        ...(c.evidence ? [[t('Confirmed reads'), esc(c.evidence.file), c.evidence.reads ? num(c.evidence.reads) : '—']] : [])]);
  }
  return `<h3><span class="mono">${esc(c.name)}</span>${chip(c.scope)}</h3><div class="sub">${esc(c.node?.description || '')}</div>`
    + table([[t('Used'), esc(c.node ? (c.kind === 'agent' ? '.claude/agents' : '.claude/commands') : t('Built in')), `<b>${num(c.used)}</b>`]]);
}

// ---- Drawing

function comparison(card) {
  if (card?.kind !== 'skill' || !card.node) return '';
  const periods = [[7, t('Last 7 days')], [30, t('Last 30 days')]];
  return '<div class="comparison">' + periods.map(([days, label]) => {
    const result = harnessModel.skillUse(data.record, card.node, Number(days), data.now, card.ambiguous);
    return `<span>${esc(label)} <b>${esc(skillCounts(result.count, result.reads))}</b></span>`;
  }).join('') + '</div>';
}

/** @type {HTMLElement | null} */
let trigger = null;
let fromMap = false;
const { drawMap, relationshipText } = createInstructionMap({
  $, num, esc, chip, open: (id) => select(id, null, true, true),
});

// Keep a single inspector so resizing preserves open-file errors and focus.
function placeDetail() {
  if (!trigger || !$('report').clientWidth) return;
  const side = $('report').clientWidth >= 860;
  const panel = $('inspector');
  $('claude-report').classList.toggle('beside', side);
  const anchor = trigger.closest('#instruction-map') || trigger;
  if (side ? panel.parentElement === $('claude-report') : anchor.nextElementSibling === panel) return;
  const focused = /** @type {HTMLElement} */ (document.activeElement);
  const restore = panel.contains(focused);
  if (side) $('claude-report').append(panel);
  else anchor.after(panel);
  if (restore) focused.focus({ preventScroll: true });
}

new ResizeObserver(placeDetail).observe($('report'));

function clearDetail() {
  trigger = null;
  $('claude-report').classList.remove('beside');
  $('inspector').hidden = true;
  $('claude-report').append($('inspector'));
  $('detail').replaceChildren();
  for (const button of document.querySelectorAll('.card.selected, .finding.selected')) {
    button.classList.remove('selected');
    button.setAttribute('aria-pressed', 'false');
  }
}

$('close-detail').addEventListener('click', () => {
  const previous = trigger;
  selection.card = selection.finding = null;
  clearDetail();
  fromMap = false;
  previous?.focus();
});

function revealDetail() {
  if (!trigger) return;
  $('inspector').scrollIntoView({ block: 'nearest' });
  trigger.scrollIntoView({ block: 'nearest' });
}

function select(id, type = null, focus = false, map = false) {
  const file = view.instructions.get(id);
  // A parent path can survive the file or have no current design node.
  // Keep its evidence selectable without manufacturing a source action.
  const item = harnessModel.reportItem(view, id, type) || (map && file ? { card: null, finding: null } : null);
  fromMap = Boolean(map && file);
  selection.card = fromMap ? id : item?.card?.id ?? null;
  selection.finding = item?.finding?.type ?? null;
  if (!item) return;
  const { card, finding } = item;
  const hint = fromMap || (finding && card) ? null : finding || view.findings.find((f) => f.id === id);
  const index = finding && String(view.findings.indexOf(finding));
  for (const button of document.querySelectorAll('.card[data-id], .finding')) {
    const element = /** @type {HTMLElement} */ (button);
    const active = finding ? element.dataset.i === index : element.dataset.id === id;
    element.classList.toggle('selected', active);
    element.setAttribute('aria-pressed', String(active));
    if (active) trigger = element;
  }
  if (file) drawMap(view.instructions, id);
  if (fromMap) trigger = $('map-file');
  $('inspector').hidden = false;
  placeDetail();
  const detail = $('detail');
  const [title, body] = hint ? findingText(hint) : ['', ''];
  detail.innerHTML = (hint ? `<h3>${esc(title)}</h3><div class="explanation">${esc(body)}</div>` : '')
    + comparison(card) + (file && (!card || !view.period.recorded.length)
      ? '<h3>' + esc(file.key) + chip(file.scope) + '</h3>' : card ? inspector(card) : '')
    + (file ? relationshipText(file) : '');
  addSourceAction(detail, card);
  $('inspector').scrollTop = 0;
  if (focus) {
    $('close-detail').focus({ preventScroll: true });
    revealDetail();
  }
}

function addSourceAction(detail, card) {
  const file = card?.node?.file || card?.node?.key;
  if (!file || card.scope === 'user' || !data.files.includes(file)) return;
  const button = document.createElement('button');
  button.className = 'open-file';
  button.textContent = t('Open {file} in Code', { file: file.split('/').pop() });
  button.title = file;
  const error = document.createElement('div');
  button.addEventListener('click', async () => {
    button.disabled = true;
    error.textContent = '';
    const opened = await window.host.openFile(data.revision, file).catch(() => false);
    button.disabled = false;
    if (!opened) error.textContent = t('Could not open the file. Check that the file exists and VS Code is running.');
  });
  const table = detail.querySelector('table');
  detail.insertBefore(button, table);
  detail.insertBefore(error, table);
}

// Summary metrics use the selected provider. The Claude inventory retains
// Claude denominators even when the summary includes both agents.
function metric(title, value) {
  return '<div><span>' + esc(title) + '</span><b>' + esc(value) + '</b></div>';
}

function measures(labels, rows) {
  const cells = (tag, row) => '<tr>' + row.map((v, i) => {
    const label = tag === 'td' && i ? ' data-label="' + esc(labels[i]) + '"' : '';
    return '<' + tag + label + '>' + esc(v ?? '—') + '</' + tag + '>';
  }).join('') + '</tr>';
  return '<div class="measurements"><table><thead>' + cells('th', labels) + '</thead><tbody>'
    + rows.map((row) => cells('td', row)).join('') + '</tbody></table></div>';
}

const elapsed = (ms) => ms === null ? '—' : t('{count} ms', { count: num(ms) });

function timingLine(timing) {
  const duration = t('Recorded time {time}', { time: elapsed(timing.recorded) });
  const samples = timing.samples ? t('Timed runs {count}', { count: num(timing.samples) }) : t('Sample count unknown');
  return duration + ' · ' + samples + (timing.partial && timing.samples ? ' · ' + t('Partial coverage') : '');
}

/** @returns {Array<[string, (v: {recorded: number|null, measured: number, samples: number, partial: boolean}) => string]>} */
function timingFields() {
  return [
    [t('Recorded time'), (v) => elapsed(v.recorded)],
    [t('Timed runs'), (v) => v.samples ? num(v.samples) : '—'],
    [t('Time with known samples'), (v) => v.samples ? elapsed(v.measured) : '—'],
    [t('Mean per timed run'), (v) => v.samples ? elapsed(v.measured / v.samples) : '—'],
    [t('Timing coverage'), (v) => !v.samples ? t('Unknown') : v.partial ? t('Partial coverage') : t('All recorded runs')],
  ];
}
const providerValue = () => /** @type {HTMLSelectElement} */ ($('provider')).value;
// Whether to show the parts that explain one agent's own records: it, or all agents, is chosen.
const shows = (agent) => ['all', agent].includes(providerValue());
// What each agent's tool calls count.
const TOOL_NOTES = {
  claude: () => t('Claude Code counts tool starts.'),
  codex: () => t('Codex counts completed tool items.'),
};

const agentName = (row) => AGENT_NAMES[row.agent].label;
const counterDate = new Intl.DateTimeFormat(pageLanguage, { dateStyle: 'short', timeStyle: 'short' });
const counterStart = (row) => row.start === null ? t('Unknown') : counterDate.format(row.start);

function changeReport() {
  if (!data) return;
  const picker = /** @type {HTMLSelectElement} */ ($('change'));
  selection.change = picker.selectedOptions[0]?.textContent;
  const day = picker.value;
  const comparison = harnessModel.aroundChange(data.record, day, data.now, providerValue(), data.excludedDays, data.agents);
  const out = $('change-results');
  if (!comparison) {
    out.textContent = !data.changes ? t('Git history is unavailable.') : !day ? t('No recent harness commits.')
      : t('A full day on both sides of this change is needed.');
    return;
  }
  const { before, after } = comparison;
  const excluded = [before, after].map((side) => side.coverage.find((r) => r.agent === 'claude')?.excluded.length || 0);
  const range = (a) => date(a.from) + ' – ' + date(a.to);
  const pair = (name, read) => [name, ...[before, after].map((a) => a.days ? read(a) : null)];
  out.innerHTML = measures([t('Recorded activity'), t('Before · {range}', { range: range(before) }), t('After · {range}', { range: range(after) })], [
    [t('Selected days'), before.selected, after.selected],
    [t('Recorded days'), before.days, after.days],
    [t('Active days'), before.active, after.active],
    ...before.coverage.map((row, i) => [agentName(row) + ' · ' + t('Recorded / active days'), ...[row, after.coverage[i]].map((r) =>
      t('{recorded} / {active}', { recorded: r.days, active: r.active }))]),
    ...before.coverage.flatMap((row, i) => {
      const pair = [row, after.coverage[i]];
      return pair.some((r) => r.active !== r.comparable)
        ? [[agentName(row) + ' · ' + t('Active days with counters since midnight'), ...pair.map((r) => r.comparable)]] : [];
    }),
    ...(excluded.some(Boolean) ? [[t('Excluded Claude Code days'), ...excluded]] : []),
    ...before.coverage.flatMap((row, i) => {
      const sides = [row, after.coverage[i]];
      return [
        [agentName(row) + ' · ' + t('Turns'), ...sides.map((r) => r.days ? num(r.turns) : null)],
        [agentName(row) + ' · ' + t('Tool calls'), ...sides.map((r) => r.days ? num(r.tools) : null)],
        [agentName(row) + ' · ' + t('Calls per turn'), ...sides.map(harnessModel.callsPerTurn)],
      ];
    }),
    pair(t('Skill events'), (a) => a.skills),
    ...(shows('claude') ? timingFields().map(([label, read]) =>
      pair(t('Claude hooks · {label}', { label }), (a) => read(a.timing.total))) : []),
  ]) + (comparison.limited ? '<p><b>' + esc(t('Too little evidence to compare. Each selected agent needs at least two active days on each side with both counters running from midnight.')) + '</b></p>' : '')
    + '<p>' + esc(t('Up to seven full days on each side, across all worktrees. The change day and today are excluded. Workloads and recording coverage may differ.')) + '</p>';
}

function skillSignals(coverage) {
  const rows = [];
  for (const row of coverage) {
    const append = (signal, name, count) => rows.push([agentName(row), signal, name, num(count)]);
    for (const [name, n] of Object.entries(row.invocations)) {
      let remaining = Number(n);
      for (const [file, count] of Object.entries(row.skillFiles[name] || {})) {
        append(t('Explicit calls'), name + ' · ' + file, count);
        remaining -= Number(count);
      }
      if (remaining > 0) append(t('Calls by name'), name, remaining);
    }
    if (row.agent === 'claude') {
      const typed = new Map(view.lanes.skills.filter((c) => c.evidence?.typed).map((c) => [c.name, c.evidence.typed]));
      for (const [name, n] of typed) append(t('Matching slash commands'), name, n);
    }
    for (const [file, n] of Object.entries(row.reads)) append(t('Confirmed reads'), file, n);
  }
  const start = Date.parse(data.record.counting?.skillReads);
  return (rows.length ? measures([t('Agent'), t('Signal'), t('Skill name or file'), t('Count')], rows) : esc(t('No records')))
    + '<p>' + esc(t('Calls use the reported name. Reads identify the file and never add to calls. Only successful Claude Read events and single Codex reads with output are visible.'))
    + ' ' + esc(Number.isFinite(start) ? t('Read tracking since {time}', { time: counterDate.format(start) }) : t('Read coverage unknown')) + '</p>';
}

function tokenDetail({ total, turns, perTurn, classified, parts }) {
  if (total === null) return esc(t('No token updates were recorded.'));
  const rate = parts?.hitRate == null ? '—' : new Intl.NumberFormat(pageLanguage, { style: 'percent', maximumFractionDigits: 2 }).format(parts.hitRate);
  const values = metric(t('Cached input'), parts ? num(parts.cached) : '—')
    + metric(t('Other input'), parts ? num(parts.other) : '—')
    + metric(t('Output'), parts ? num(parts.output) : '—')
    + metric(t('Total tokens'), num(total)) + metric(t('Input cache hit rate'), rate)
    + metric(t('Tokens per Codex turn'), perTurn === null ? '—' : num(perTurn));
  const notes = [
    !parts && t('The total has no recorded breakdown.'),
    parts && classified !== total && t('Only {count} of {total} tokens have a breakdown. The hit rate covers that input only.', { count: num(classified), total: num(total) }),
    parts && t('The hit rate divides cached input by all measured input. Output includes reasoning.'),
    perTurn === null ? t('Token updates and completed Codex turns do not have matching coverage.') : t('Measured over {count} Codex turns.', { count: num(turns) }),
  ];
  return '<div class="token-values">' + values + '</div><p>' + esc(notes.filter(Boolean).join(' ')) + '</p>';
}

function providerComparison(a) {
  const rows = a.coverage;
  const line = (label, read) => [label, ...rows.map(read)];
  const count = (label, key) => line(label, (r) => r.days ? num(r[key]) : null);
  $('breakdown').innerHTML = measures([t('Recorded activity'), ...rows.map(agentName)], [
    count(t('MCP calls'), 'mcp'), count(t('Skill events'), 'skills'), count(t('Subagent starts'), 'agents'),
  ]);
  const totals = rows.length > 1 && a.days ? '<p><b>' + esc(t('Combined · {turns} turns · {calls} tool calls', {
    turns: num(a.turns), calls: num(a.tools),
  })) + '</b></p>' : '';
  const notes = [
    ...rows.map((r) => TOOL_NOTES[r.agent]?.()),
    t('Tool calls include MCP calls. Each rate uses that agent’s turns. A dash means no records or no denominator.'),
    t('Active days include a turn or tool call. Missing dates tell us nothing about activity.'),
    rows.length > 1 && t('Overlapping dates count once.'),
  ];
  return measures([t('Recorded activity'), ...rows.map(agentName)], [
    line(t('Recorded days'), (r) => r.days), line(t('Active days'), (r) => r.active),
    count(t('Turns'), 'turns'), count(t('Tool calls'), 'tools'), line(t('Calls per turn'), harnessModel.callsPerTurn),
    count(t('Session starts'), 'sessions'), count(t('Approval requests'), 'requests'),
  ]) + totals + '<p>' + esc(notes.filter(Boolean).join(' ')) + '</p>';
}

// The excluded Claude Code days come from the old rebuild; drop their strings after
// 2027-01-14 with reportData in harness-view-data.js. See #485.
function recordingDetails(rows) {
  const notes = [];
  for (const row of rows) {
    if (row.excluded.length) notes.push(t('Excluded Claude Code dates · {dates}', {
      dates: row.excluded.map(date).join(', '),
    }));
    if (row.startsOnly) notes.push(t('{agent} starts on dates without turns or tool calls · {count}', {
      agent: agentName(row), count: num(row.startsOnly),
    }));
  }
  return measures([t('Agent'), t('Turn and tool counters since')], rows.map((row) => [agentName(row), counterStart(row)]))
    + notes.map((note) => '<p>' + esc(note) + '</p>').join('');
}

function renderInsights() {
  const provider = providerValue();
  const { period } = view;
  const a = harnessModel.activity(data.record, harnessModel.periodDays(period.days, data.now), provider, data.excludedDays, data.agents);
  const size = harnessModel.footprint(data.design);
  const claude = shows('claude');
  const codex = shows('codex');
  $('totals').textContent = date(period.from) + ' – ' + date(period.to) + ' · '
    + t('{n} of {days} days with records', { n: num(a.days), days: period.days }) + ' · ' + t('Active days {count}', { count: num(a.active) });
  $('coverage').innerHTML = providerComparison(a);
  const notice = [
    !a.days && t('No activity recorded for this selection.'),
    ...a.coverage.filter((row) => row.days).map((row) => row.start === null ? t('{agent} · counter start unknown', { agent: agentName(row) })
      : row.start > harnessModel.startOfDay(period.from) && t('{agent} · partial coverage', { agent: agentName(row) })),
    ...a.coverage.map((row) => row.excluded.length && t('Claude Code days excluded for legacy estimates · {count}', { count: row.excluded.length })),
  ].filter(Boolean);
  $('notice').hidden = !notice.length;
  $('notice').textContent = notice.join(' · ');
  $('recording-body').innerHTML = recordingDetails(a.coverage);
  const count = (n) => a.days ? num(n) : '—';
  $('agent-detail').hidden = !codex;
  $('agent-detail').innerHTML = '<p>' + esc(t('Codex · recorded days {days} · reported tokens {tokens} · AGENTS.md {size}', {
    days: a.codex.days, tokens: a.tokens == null ? '—' : num(a.tokens),
    size: size.agents == null ? t('not found') : t('≈ {count} tokens', { count: tok(size.agents) }),
  })) + '</p><div class="sub">' + esc(t('Codex counts live turns, completed tool items and explicit skill events. Automatic instruction loads and implicit skill use are unknown.')) + '</div>'
    + [a.codex.tools, a.codex.mcp, a.codex.skills].map((group, i) => {
      const entries = Object.entries(group);
      return entries.length ? '<p><b>' + esc([t('Tools'), t('MCP servers'), t('Skills')][i]) + '</b> · '
        + entries.map(([key, n]) => esc(key) + ' × ' + num(n)).join(' · ') + '</p>' : '';
    }).join('');
  $('codex-tokens').hidden = !codex;
  $('token-body').innerHTML = codex ? tokenDetail(a.codex.usage) : '';
  $('skill-evidence').innerHTML = skillSignals(a.coverage);
  const costs = $('costs');
  costs.hidden = !claude;
  const reload = view.lanes.context.filter((c) => c.subagents);
  const known = reload.reduce((total, c) => total + c.subagents * (c.node?.tokens || 0), 0);
  $('cost-title').textContent = t('Claude Code · startup ≈ {startup} tokens · hooks · {timing}', {
    startup: tok(size.claude), timing: timingLine(a.timing.total),
  });
  const fields = timingFields();
  const hookRows = Object.entries(a.timing.hooks).sort(([, x], [, y]) => y.timing.recorded - x.timing.recorded)
    .map(([key, entry]) => {
      const hook = view.lanes.hooks.find((c) => c.key === key);
      const label = hook ? hook.event + ' · ' + hookLabel(hook) : key;
      return [label, ...fields.map(([, read]) => read(entry.timing))];
    });
  $('cost-body').innerHTML = '<p>' + esc(t('Startup includes current root files, unconditional rules and imports. Subagent loads with known file sizes account for about {count} tokens.', { count: tok(known) }))
    + ' ' + esc(t('Recorded time includes older totals and may overlap across hooks. Only durations with known sample counts contribute to the mean. A dash means unavailable.')) + '</p>'
    + (hookRows.length ? measures([t('Hook'), ...fields.map(([label]) => label)],
      [[t('All hooks'), ...fields.map(([, read]) => read(a.timing.total))], ...hookRows]) : '');
  const requests = Object.entries(a.approvals);
  $('approval-title').textContent = t('Approval requests {requests} · denials {denials} · questions {questions}', {
    requests: count(a.history.reduce((v, h) => v + h.requests, 0)),
    denials: claude && period.recorded.length ? num(a.history.reduce((v, h) => v + h.denials, 0)) : '—',
    questions: count(a.history.reduce((v, h) => v + h.questions, 0)),
  });
  const columns = [t('Requests'), t('Claude denials'), t('Questions')];
  $('approval-body').innerHTML = '<p>' + esc(t('Requests and denials are independent events. Codex denial outcomes are unavailable.')) + '</p>'
    + (requests.length ? measures([t('Agent and tool'), ...columns], requests.map(([key, r]) => [key, r.requests, r.denials, r.questions]))
      + measures([t('Active date'), ...columns], a.history.map((r) => [date(r.day), r.requests, claude && period.recorded.includes(r.day) ? r.denials : null, r.questions])) : '');
  const picker = /** @type {HTMLSelectElement} */ ($('change'));
  picker.replaceChildren(...(data.changes || []).map((c) => new Option(date(c.day) + ' · ' + c.sha, c.day)));
  const previous = [...picker.options].find((o) => o.textContent === selection.change);
  if (previous) previous.selected = true;
  picker.hidden = !picker.options.length;
  changeReport();
  $('claude-report').hidden = !claude;
}

function render() {
  if (!data) return;
  view = harnessModel.buildHarness(data, Number(/** @type {HTMLSelectElement} */ ($('period')).value), data.now);
  const { period, lanes, counts, findings } = view;
  renderInsights();

  clearDetail();
  const lanesElement = $('lanes');
  $('report-review').hidden = $('legend').hidden = !period.recorded.length;
  $('source').textContent = t('Files in {folder}', { folder: data.folder });
  if (!period.recorded.length) {
    lanesElement.innerHTML = `<div class="empty">${esc(t('No Claude Code sessions were recorded in this repository in this period.'))}</div>`;
  } else {
    lanesElement.innerHTML = LANES.map(([lane, title, draw]) => {
      const list = lanes[lane];
      const items = list.length
        ? list.map((c) => `<button type="button" class="card ${c.style}" aria-pressed="false" aria-controls="inspector" data-id="${esc(c.id)}">${c.warn ? '<span class="warn" aria-hidden="true">⚠</span>' : ''}${draw(c)}</button>`).join('')
        : `<div class="card none">${esc(t('None'))}</div>`;
      return `<section class="lane"><h2>${esc(title)}<span>${counts[lane].designed} + ${counts[lane].undeclared}</span></h2>${items}</section>`;
    }).join('');
  }
  for (const element of document.querySelectorAll('.bar i[data-width]')) {
    /** @type {HTMLElement} */ (element).style.width = `${/** @type {HTMLElement} */ (element).dataset.width}%`;
  }
  for (const element of document.querySelectorAll('.card[data-id]')) {
    element.addEventListener('click', () => {
      select(/** @type {HTMLElement} */ (element).dataset.id, null, true);
    });
  }

  $('findings').innerHTML = findings.map((f, i) => {
    const [title, body] = findingText(f);
    return `<button type="button" class="finding ${f.kind}" data-i="${i}" aria-pressed="false" aria-controls="inspector">`
      + `<span><b>${esc(title)}</b><span class="m">${esc(body)}</span></span><span>${esc(t('Details'))} ›</span></button>`;
  }).join('') || `<div class="sub">${esc(t('No findings for this period.'))}</div>`;
  for (const element of document.querySelectorAll('.finding')) {
    element.addEventListener('click', () => {
      const f = findings[Number(/** @type {HTMLElement} */ (element).dataset.i)];
      select(f.id, f.type, true);
    });
  }

  const since = view.counting.loads ? date(harnessModel.dayOf(Date.parse(view.counting.loads))) : null;
  $('foot').textContent = [
    t('Designed: the files of the repository and ~/.claude, read when the view opened. Observed: what Worktabs recorded. Tokens are estimated from the length of the text.'),
    since ? t('Load reasons, reads, and subagent loads are counted since {day}.', { day: since }) : '',
  ].filter(Boolean).join(' ');

  if (!shows('claude') || (!period.recorded.length && !fromMap)) {
    selection.card = selection.finding = null;
    fromMap = false;
  }
  if (!view.instructions.has(selection.card)) drawMap(shows('claude') ? view.instructions : null, null);
  if (shows('claude')) select(selection.card, selection.finding, false, fromMap);
}

function fillRepos() {
  const picker = /** @type {HTMLSelectElement} */ ($('repo'));
  const repos = data.repos.some((r) => r.repo === data.repo) ? data.repos : [{ repo: data.repo, label: data.label }, ...data.repos];
  picker.innerHTML = repos.map((r) => `<option value="${esc(r.repo)}">${esc(r.label)}</option>`).join('');
  picker.value = data.repo;
  picker.title = data.label;
}

// "All agents" is the page's own; the others are the agents the data names. The choice stays.
function fillAgents() {
  const picker = /** @type {HTMLSelectElement} */ ($('provider'));
  const chosen = picker.value;
  picker.replaceChildren(picker.options[0], ...data.agents.map(({ id }) => new Option(AGENT_NAMES[id].label, id)));
  picker.value = data.agents.some(({ id }) => id === chosen) ? chosen : 'all';
}

let pending = 0;

function closeReport() {
  pending++;
  $('loading').hidden = $('report').hidden = true;
  if (!data) return;
  clearDetail();
  data = view = null;
  $('repo').removeAttribute('title');
  // Remove generated cards, their listeners and the inspector. Keep the static
  // controls, including the period, provider and expanded sections.
  for (const id of ['repo', 'totals', 'notice', 'recording-body', 'coverage', 'breakdown', 'token-body', 'skill-evidence', 'agent-detail', 'cost-title', 'cost-body', 'approval-title',
    'approval-body', 'change', 'change-results', 'findings', 'source', 'instruction-map', 'lanes', 'foot']) {
    $(id).replaceChildren();
  }
}

async function load() {
  const request = ++pending;
  $('report').hidden = true;
  $('loading').hidden = false;
  $('loading').textContent = t('Loading…');
  const next = await window.host.get().catch(() => null);
  if (request !== pending) return;
  if (!next) {
    $('loading').textContent = t('Could not read the harness. Try opening it again.');
    return;
  }
  if (selection.repo !== next.repo || selection.folder !== next.folder) {
    fromMap = false;
    selection = { repo: next.repo, folder: next.folder, card: null, finding: null, change: null };
  }
  data = next;
  fillRepos();
  fillAgents();
  render();
  $('loading').hidden = true;
  $('report').hidden = false;
  $('report').scrollTop = 0;
  placeDetail();
  revealDetail();
}

$('change').addEventListener('change', changeReport);
$('provider').addEventListener('change', render);
$('period').addEventListener('change', render);
$('repo').addEventListener('change', () => window.host.open(/** @type {HTMLSelectElement} */ ($('repo')).value));
$('refresh').addEventListener('click', load);
window.host.onShow(() => load());
attachHeader(closeReport);
