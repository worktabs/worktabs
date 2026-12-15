// The Harness view's page: one repository's harness as designed (its files) laid over what its
// Claude Code sessions used (the record), in four lanes, with an inspector for the card selected
// and the findings above the lanes. What it shows is built by model.js; this puts it into words.

const applyTheme = createPageTheme({ document, window });
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const NUMBER = new Intl.NumberFormat(pageLanguage);
const num = (n) => NUMBER.format(n);
const DATE = new Intl.DateTimeFormat(pageLanguage, { month: 'numeric', day: 'numeric' });
const date = (day) => DATE.format(new Date(harnessModel.startOfDay(day)));
// Token counts, short: 5.5k.
const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const seconds = (ms) => (ms / 1000).toFixed(1);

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
let selection = { repo: null, folder: null, card: null, change: null };

// ---- Cards

function contextCard(c) {
  const how = HOW[c.how] || c.how;
  const lines = [t('Loaded {count}', { count: `<b>${num(c.loaded)}</b>` })];
  if (c.reads) lines.push(t('read by agents {count}', { count: `<b>${num(c.reads)}</b>` }));
  if (c.subagents) lines.push(t('subagents {count}', { count: `<b>${num(c.subagents)}</b>` }));
  const from = c.importedFrom ? t('{how} from {file}', { how: esc(how), file: esc(c.importedFrom) }) : esc(how);
  return `<div class="t"><span class="mono">${esc(fileLabel(c.key))}</span>${chip(c.scope)}</div>`
    + `<div class="m">${c.node ? `${tok(c.node.tokens)} tok · ` : ''}${from}<br>${lines.join(' · ')}</div>${bar(c.loaded, c.sessions)}`;
}

function commandCard(c) {
  const name = c.kind === 'command' ? `/${c.name}` : c.name;
  const kind = c.kind === 'agent' ? t('Subagent') : t('Command');
  return `<div class="t"><span class="mono">${esc(name)}</span>${chip(c.scope)}</div><div class="m">${esc(kind)} · <b>${num(c.used)}</b></div>`;
}

function skillCard(c) {
  const used = c.kind === 'mcp'
    ? t('MCP server · calls {count}', { count: `<b>${num(c.used)}</b>` })
    : t('Used {count}', { count: `<b>${num(c.used)}</b>` });
  const named = c.mentions.length ? `<br>${t('Named in {files}', { files: esc(c.mentions.map((m) => `${m.file}:${m.line}`).join(', ')) })}` : '';
  return `<div class="t"><span class="mono">${esc(c.name)}</span>${chip(c.scope)}</div><div class="m">${used}${named}</div>`;
}

function hookLine(c) {
  const runs = `<b>${num(c.runs)}</b>`;
  const e = c.expected;
  if (e?.complete) return `${t('Ran {runs} / {turns} turns', { runs, turns: num(e.n) })} · ${t('{seconds} s', { seconds: seconds(c.ms) })}`;
  if (e) {
    const line = t('Should run ≤ {count} · spoke {runs}', { count: `<b>${num(e.n)}</b>`, runs });
    return c.blocked ? `${line} · ${t('blocked {count}', { count: `<b>${num(c.blocked)}</b>` })}` : line;
  }
  return t('Spoke {runs}', { runs });
}

function hookCard(c) {
  if (c.app) return `<div class="t">${esc(t('App hook'))}${chip(c.scope)}</div><div class="m">${esc(c.event)} <b>${num(c.runs)}</b></div>`;
  if (c.unnamed) {
    return `<div class="t">${esc(t('Unnamed hook'))}${chip(c.scope)}</div>`
      + `<div class="m"><span class="mono">${esc(c.command)}</span><br>${esc(c.event)} <b>${num(c.runs)}</b></div>`;
  }
  const what = c.node ? `<span class="mono">${esc(c.name)}</span>${c.matcher ? ` · <span class="mono">${esc(c.matcher)}</span>` : ''}` : `<span class="mono">${esc(c.command.slice(0, 60))}</span>`;
  return `<div class="t">${esc(c.event)}${chip(c.scope)}</div><div class="m">${what}<br>${hookLine(c)}</div>${c.expected ? bar(c.runs, c.expected.n) : ''}`;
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
      return [t('{file} is not loaded', { file: f.key }), t('{from} links to it, but a link is not an @import.', { from: f.from })];
    case 'read-not-loaded':
      return [t('Agents read {file} on their own', { file: f.key }), t('Read by agents: {reads}. Never loaded. Importing it would load it every time ({tokens} tokens).', { reads: num(f.reads), tokens: tok(f.tokens) })];
    case 'loaded-and-read':
      return [t('{file} was read after loading', { file: f.key }), t('Reads after a load in the same session: {count}', { count: num(f.reads) })];
    case 'subagents-reload':
      return [t('Subagents load the instructions again'), t('Subagents: {agents}. Instruction files loaded by them: {loads}, about {tokens} tokens in all.', { agents: num(f.agents), loads: num(f.loads), tokens: tok(f.tokens) })];
    case 'skill-unused':
      return [t('{name} was not used in this period', { name: f.name }), t('Check it against requests that match its description before calling it unused.')];
    case 'hook-silent':
      return [t('{name} never spoke', { name: f.name }), t('A hook that succeeds silently leaves no trace, so this counts what it said, not how often it ran.')];
    case 'hook-spoke':
      return [t('{name} spoke {runs} of at most {expected}', { name: f.name, runs: num(f.runs), expected: num(f.expected) }), t('A hook that succeeds silently leaves no trace, so this counts what it said, not how often it ran.')];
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
    const how = esc(HOW[c.how] || c.how) + (c.importedFrom ? ` · ${esc(t('from {file}', { file: c.importedFrom }))}` : '')
      + (c.linkedFrom ? `<br>${esc(t('Linked, not imported, from {file}', { file: c.linkedFrom }))}` : '');
    return `<h3><span class="mono">${esc(c.key)}</span>${chip(c.scope)}</h3>`
      + `<div class="sub">${c.node ? esc(t('{bytes} bytes ≈ {tokens} tokens', { bytes: num(c.node.bytes), tokens: tok(c.node.tokens) })) + (c.node.paths ? ` · ${esc(c.node.paths.join(', '))}` : '') : esc(t('Not declared in this repository'))}</div>`
      + table([
        [t('Loaded'), how, `<b>${num(c.loaded)}</b>${reasons ? `<br>${reasons}` : ''}${from ? `<br>${t('From {files}', { files: from })}` : ''}`],
        [t('Read'), esc(t('Loaded, so no need')), c.reads ? t('By agents {count}', { count: `<b>${num(c.reads)}</b>` }) : '0'],
        [t('Subagents'), esc(t('Each subagent loads it again')), c.subagents ? `<b>${num(c.subagents)}</b>${c.node ? ` ≈ ${tok(c.subagents * c.node.tokens)} tok` : ''}` : '0'],
      ])
      + `<div class="help">${esc(t('"Loaded" counts Claude Code\'s InstructionsLoaded hook, which says why, or the files the transcript lists, which every session has: each day the larger. "Read" counts Read calls on the file.'))}</div>`;
  }
  if (c.lane === 'hooks') {
    if (!c.node) {
      const why = c.app ? t('Worktabs adds this hook to every conversation it starts, for the state badges. Only its Stop runs are in the transcript, and without times.')
        : c.unnamed ? t('In some sessions Claude Code writes this in place of the command, so these runs cannot be matched to a hook. They are likely the hooks above.')
          : t('Not in the settings files this view reads: it likely comes from a plugin.');
      return `<h3>${esc(c.app ? t('App hook') : c.unnamed ? t('Unnamed hook') : c.event)}${chip(c.scope)}</h3>`
        + `<div class="sub mono">${esc(c.command)}</div><div class="help">${esc(why)}<br>${t('Runs counted: {count}', { count: `<b>${num(c.runs)}</b>` })}</div>`;
    }
    const e = c.expected;
    const parts = e ? e.parts.map(([what, n]) => `${esc(what === 'turns' ? t('turns') : what === 'sessions' ? t('starts') : what)} ${num(n)}`).join(' + ') || esc(t('no matching calls')) : '—';
    return `<h3>${esc(c.event)}${chip(c.scope)}</h3><div class="sub mono">${esc(c.command)}</div>`
      + table([
        [t('When'), esc(c.event) + (c.matcher ? `<br><span class="mono">${esc(c.matcher)}</span>` : ''), parts],
        [t('Ran'), esc(t('Every matching event')) + (e?.since ? `<br>${esc(t('since {day}', { day: date(e.since) }))}` : ''), e ? (e.complete ? `<b>${num(c.runs)}</b>` : `≤ <b>${num(e.n)}</b>`) : '—'],
        [t('Spoke'), '—', `<b>${num(c.runs)}</b>${c.ms ? ` · ${esc(t('{seconds} s', { seconds: seconds(c.ms) }))}` : ''}`],
        [t('Blocked'), esc(t('Exit code 2 blocks')), `<b>${num(c.blocked)}</b>`],
      ])
      + (e && !e.complete ? `<div class="help">${esc(t('The transcript keeps a hook run only when the hook printed something or blocked. "Should run" counts the events its matcher covers, so it is an upper bound.'))}</div>` : '');
  }
  if (c.lane === 'skills') {
    const how = c.kind === 'mcp' ? t('(tool calls)') : c.node ? t('(Skill tool {tool}, typed {typed})', { tool: num(c.viaTool), typed: num(c.typed) }) : '';
    return `<h3><span class="mono">${esc(c.name)}</span>${chip(c.scope)}</h3>`
      + `<div class="sub">${esc(c.node?.description || (c.node ? '' : t('Not declared in this repository')))}</div>`
      + table([[t('Used'), c.mentions.length ? esc(t('Named in {files}', { files: c.mentions.map((m) => `${m.file}:${m.line}`).join(', ') })) : '—', `<b>${num(c.used)}</b> ${esc(how)}`]]);
  }
  return `<h3><span class="mono">${esc(c.name)}</span>${chip(c.scope)}</h3><div class="sub">${esc(c.node?.description || '')}</div>`
    + table([[t('Used'), esc(c.node ? (c.kind === 'agent' ? '.claude/agents' : '.claude/commands') : t('Built in')), `<b>${num(c.used)}</b>`]]);
}

// ---- Drawing

function cards() {
  return Object.values(view.lanes).flat();
}

function comparison(card) {
  if (card?.kind !== 'skill' || !card.node) return '';
  const periods = [[7, t('Last 7 days')], [30, t('Last 30 days')]];
  return '<div class="comparison">' + periods.map(([days, label]) => {
    const result = harnessModel.skillUse(data.record, card.name, Number(days), data.now);
    return `<span>${esc(label)} <b>${result.count === null ? esc(t('No records')) : num(result.count)}</b></span>`;
  }).join('') + '</div>';
}

function select(id, finding = null) {
  selection.card = id;
  const card = cards().find((c) => c.id === id);
  const hint = finding || view.findings.find((f) => f.id === id);
  for (const element of document.querySelectorAll('.card[data-id], .finding')) {
    const { dataset } = /** @type {HTMLElement} */ (element);
    const active = dataset.i !== undefined ? view.findings[Number(dataset.i)] === hint : dataset.id === id;
    element.classList.toggle('selected', active);
    element.setAttribute('aria-pressed', String(active));
  }
  const detail = $('inspector');
  const [title, body] = hint ? findingText(hint) : ['', ''];
  detail.innerHTML = (hint ? `<h3>${esc(title)}</h3><div class="explanation">${esc(body)}</div>` : '')
    + comparison(card) + (card ? inspector(card) : '');
  detail.scrollTop = 0;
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
  const cells = (tag, row) => '<tr>' + row.map((v) => '<' + tag + '>' + esc(v ?? '—') + '</' + tag + '>').join('') + '</tr>';
  return '<div class="measurements"><table><thead>' + cells('th', labels) + '</thead><tbody>'
    + rows.map((row) => cells('td', row)).join('') + '</tbody></table></div>';
}

const perTurn = (a) => a.turns ? (a.tools / a.turns).toFixed(1) : null;
const elapsed = (ms) => t('{count} ms', { count: num(Math.round(ms)) });
const providerValue = () => /** @type {HTMLSelectElement} */ ($('provider')).value;

function changeReport() {
  if (!data) return;
  const picker = /** @type {HTMLSelectElement} */ ($('change'));
  selection.change = picker.selectedOptions[0]?.textContent;
  const day = picker.value;
  const comparison = harnessModel.aroundChange(data.record, day, data.now, providerValue());
  const out = $('change-results');
  if (!comparison) {
    out.textContent = !data.changes ? t('Git history is unavailable.') : !day ? t('No recent harness commits.')
      : t('A full day on both sides of this change is needed.');
    return;
  }
  const { before, after } = comparison;
  const range = (a) => date(a.from) + ' – ' + date(a.to);
  const pair = (name, read) => [name, ...[before, after].map((a) => a.days ? read(a) : null)];
  out.innerHTML = measures([t('Recorded activity'), t('Before · {range}', { range: range(before) }), t('After · {range}', { range: range(after) })], [
    [t('Days with records'), before.days, after.days],
    pair(t('Turns'), (a) => a.turns),
    pair(t('Tool calls per turn'), perTurn),
    pair(t('Skill events'), (a) => a.skills),
    pair(t('Mean hook time'), (a) => a.timed ? elapsed(a.ms / a.timed) : null),
  ]) + '<p>' + esc(t('Up to seven full days on each side, across all worktrees. The change day and today are excluded. Workloads and recording coverage may differ.')) + '</p>';
}

function renderInsights() {
  const provider = providerValue();
  const { period } = view;
  const a = harnessModel.activity(data.record, harnessModel.periodDays(period.days, data.now), provider);
  const size = harnessModel.footprint(data.design);
  const claude = provider !== 'codex';
  const codex = provider !== 'claude';
  $('totals').textContent = date(period.from) + ' – ' + date(period.to) + ' · '
    + t('{n} of {days} days with records', { n: num(a.days), days: period.days });
  if (claude && period.recorded.length) $('totals').textContent += ' · ' + t('Claude starts {count}', { count: num(view.totals.sessions) });
  const excluded = claude ? data.excludedDays.filter((day) => day >= period.from && day <= period.to).length : 0;
  const notice = [
    !a.days && t('No activity recorded for this selection.'),
    excluded && t('Days excluded due to legacy estimates: {count}.', { count: num(excluded) }),
    provider === 'all' && a.days && t('Recorded days · Claude Code {claude} · Codex {codex}', { claude: period.recorded.length, codex: a.codex.days }),
    a.startsOnly && t('Starts on days with no turns or tool calls for that agent: {count}.', { count: num(a.startsOnly) }),
  ].filter(Boolean);
  $('notice').hidden = !notice.length;
  $('notice').textContent = notice.join(' ');
  const count = (n) => a.days ? num(n) : '—';
  $('metrics').innerHTML = metric(t('Turns'), count(a.turns)) + metric(t('Tool calls'), count(a.tools))
    + metric(t('Calls per turn'), perTurn(a) ?? '—') + metric(t('Subagent starts'), count(a.agents))
    + metric(t('Skill events'), count(a.skills)) + metric(t('MCP calls'), count(a.mcp));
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
  const costs = $('costs');
  costs.hidden = !claude;
  const reload = view.lanes.context.filter((c) => c.subagents);
  const known = reload.reduce((total, c) => total + c.subagents * (c.node?.tokens || 0), 0);
  $('cost-title').textContent = t('Claude Code · startup ≈ {startup} tokens · timed hooks {time}', {
    startup: tok(size.claude), time: a.timed ? elapsed(a.ms) : '—',
  });
  $('cost-body').innerHTML = '<p>' + esc(t('Startup includes current root files, unconditional rules and imports. Subagent loads with known file sizes account for about {count} tokens.', { count: tok(known) }))
    + ' ' + esc(t('Estimates use current file sizes. Hook times sum measured runs and may overlap. A dash means unavailable.')) + '</p>'
    + (a.timed ? measures([t('Hook'), t('Timed runs'), t('Total'), t('Mean')], Object.entries(a.timings)
      .sort(([, x], [, y]) => y.ms - x.ms).map(([key, timing]) => {
        const hook = view.lanes.hooks.find((c) => c.event + '\t' + c.command === key);
        return [key.split('\t')[0] + ' · ' + (hook?.app ? 'Worktabs' : hook?.name || t('Other hook')), timing.n, elapsed(timing.ms), elapsed(timing.ms / timing.n)];
      })) : '');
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

  const lanesElement = $('lanes');
  $('review').hidden = $('legend').hidden = !period.recorded.length;
  $('source').textContent = t('Files in {folder}', { folder: data.folder });
  if (!period.recorded.length) {
    lanesElement.innerHTML = `<div class="empty">${esc(t('No Claude Code sessions were recorded in this repository in this period.'))}</div>`;
  } else {
    lanesElement.innerHTML = LANES.map(([lane, title, draw]) => {
      const list = lanes[lane];
      const items = list.length
        ? list.map((c) => `<button type="button" class="card ${c.style}" data-id="${esc(c.id)}">${c.warn ? '<span class="warn" aria-hidden="true">⚠</span>' : ''}${draw(c)}</button>`).join('')
        : `<div class="card none">${esc(t('None'))}</div>`;
      return `<section class="lane"><h2>${esc(title)}<span>${counts[lane].designed} + ${counts[lane].undeclared}</span></h2>${items}</section>`;
    }).join('');
  }
  for (const element of document.querySelectorAll('.bar i[data-width]')) {
    /** @type {HTMLElement} */ (element).style.width = `${/** @type {HTMLElement} */ (element).dataset.width}%`;
  }
  for (const element of document.querySelectorAll('.card[data-id]')) {
    element.addEventListener('click', () => {
      select(/** @type {HTMLElement} */ (element).dataset.id);
      $('inspector').scrollIntoView({ block: 'nearest' });
    });
  }

  $('findings').innerHTML = findings.map((f, i) => {
    const [title] = findingText(f);
    return `<button type="button" class="finding ${f.kind}" data-i="${i}">${esc(title)}</button>`;
  }).join('') || `<div class="sub">${esc(t('No findings for this period.'))}</div>`;
  for (const element of document.querySelectorAll('.finding')) {
    element.addEventListener('click', () => {
      const f = findings[Number(/** @type {HTMLElement} */ (element).dataset.i)];
      select(f.id, f);
    });
  }

  const since = view.counting.loads ? date(harnessModel.dayOf(Date.parse(view.counting.loads))) : null;
  $('foot').textContent = [
    t('Designed: the files of the repository and ~/.claude, read when the view opened. Observed: what Worktabs recorded. Tokens are estimated from the length of the text.'),
    since ? t('Load reasons, reads, and subagent loads are counted since {day}.', { day: since }) : '',
  ].filter(Boolean).join(' ');

  const selected = selection.card;
  const keep = selected && cards().some((c) => c.id === selected) ? selected : null;
  const first = findings[0];
  if (keep) select(keep);
  else if (first) select(first.id, first);
  else select(cards()[0]?.id || null);
  $('findings').querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
}

function fillRepos() {
  const picker = /** @type {HTMLSelectElement} */ ($('repo'));
  const repos = data.repos.some((r) => r.repo === data.repo) ? data.repos : [{ repo: data.repo, label: data.label }, ...data.repos];
  picker.innerHTML = repos.map((r) => `<option value="${esc(r.repo)}">${esc(r.label)}</option>`).join('');
  picker.value = data.repo;
}

// The same page spans the window even when the report is closed.
document.body.dataset.platform = window.host.platform;
window.host.onWidth((width) => document.body.style.setProperty('--side', width + 'px'));
$('settings').addEventListener('click', () => window.host.openSettings());
const states = /** @type {const} */ (['waiting', 'working']);
for (const state of states) $(state).addEventListener('click', () => window.host.revealNext(state));
window.host.onCounts((counts) => {
  for (const state of states) {
    const button = $(state);
    const count = counts[state];
    button.hidden = !count;
    if (!count) continue;
    const label = state === 'waiting' ? t('Waiting for approval {count}', { count }) : t('Working {count}', { count });
    button.setAttribute('aria-label', label);
    button.title = label + '\n' + (state === 'waiting'
      ? t('Click to go through the conversations waiting for approval')
      : t('Click to go through the working conversations'));
    button.querySelector('b').textContent = String(count);
  }
});
let pending = 0;

function closeReport() {
  pending++;
  $('loading').hidden = $('report').hidden = true;
  if (!data) return;
  data = view = null;
  // Remove generated cards, their listeners and the inspector. Keep the static
  // controls, including the period, provider and expanded sections.
  for (const id of ['repo', 'totals', 'notice', 'metrics', 'agent-detail', 'cost-title', 'cost-body', 'approval-title',
    'approval-body', 'change', 'change-results', 'findings', 'inspector', 'source', 'lanes', 'foot']) {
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
    selection = { repo: next.repo, folder: next.folder, card: null, change: null };
  }
  data = next;
  fillRepos();
  render();
  $('loading').hidden = true;
  $('report').hidden = false;
  $('report').scrollTop = 0;
  $('findings').querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
}

$('change').addEventListener('change', changeReport);
$('provider').addEventListener('change', render);
$('period').addEventListener('change', render);
$('repo').addEventListener('change', () => window.host.open(/** @type {HTMLSelectElement} */ ($('repo')).value));
$('refresh').addEventListener('click', load);
$('code').addEventListener('click', () => window.host.close());
const icons = createIcons({ document });
$('github').prepend(icons.logo('github'));
$('github').addEventListener('click', () => window.githubBrowser.command('show'));
const browserButtons = $('github-bar').querySelectorAll('button');
for (const button of browserButtons) {
  if (button.value === 'reload') button.append(icons.icon('refresh'));
  if (button.value === 'home') button.append(icons.icon('repo'));
  button.addEventListener('click', () => window.githubBrowser.command(button.value));
}
window.githubBrowser.onState(({ address, back, forward, loading, blocked, failed }) => {
  const field = /** @type {HTMLInputElement} */ ($('github-address'));
  field.value = field.title = address;
  for (const button of browserButtons) {
    if (button.value === 'back') button.disabled = !back;
    if (button.value === 'forward') button.disabled = !forward;
  }
  const status = $('github-status');
  status.textContent = status.title = blocked ? t('Link or download blocked') : failed ? t('Could not open page') : loading ? t('Loading…') : '';
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented) window.host.close();
});
window.host.onHeader(({ empty, visible, mode, canBrowse, graphEnabled, canGraph, distro }) => {
  const browsing = mode === 'github';
  const graph = mode === 'viewer';
  $('empty').hidden = !empty;
  if (empty) {
    $('empty-title').textContent = empty.title;
    $('empty-detail').textContent = empty.detail;
    const bar = /** @type {HTMLProgressElement} */ ($('empty-progress'));
    bar.hidden = !Number.isFinite(empty.progress);
    if (!bar.hidden) bar.value = empty.progress;
  }
  $('code').hidden = !visible && !canBrowse;
  $('agents').hidden = !visible;
  $('github').hidden = !canBrowse;
  $('github').setAttribute('aria-pressed', String(browsing));
  $('github-bar').hidden = !browsing;
  const showing = mode === 'harness';
  $('code').setAttribute('aria-pressed', String(mode === 'code'));
  $('agents').setAttribute('aria-pressed', String(showing || graph));
  const host = distro || (window.host.platform === 'win32' ? 'Windows' : t('This host'));
  $('office-scope').textContent = t('{host} · 24 hours', { host });
  $('office-scope').closest('button').title = t('All projects on {host} in the last 24 hours', { host });
  if (!showing) closeReport();
  showAgents({ visible: graph, report: showing, enabled: graphEnabled, available: canGraph });
});
window.host.onShow(() => load());
window.host.onTheme((theme) => applyTheme(theme));
