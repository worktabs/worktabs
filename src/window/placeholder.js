// The page for a tab that is starting, suspended or failed to start. The header owns the
// message shown when there are no tabs.
const { t } = require('../i18n');

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// A static fallback for the workbench behind the live header.
function progressBar(progress) {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return '';
  const percent = Math.round(Math.min(Math.max(progress, 0), 1) * 100);
  return `<div class="bar" role="progressbar" aria-label="${escape(t('In progress'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><div style="width: ${percent}%"></div></div>`;
}

// A data: URL of a page with `title` and `detail`. `theme`: sidebarTheme's colors, or null
// before a tab's theme has been read, when it is light or dark as the system is. `lang`: the
// page's language. `progress`: the part done of what the detail says (a download, extracting),
// when it is known; a bar under the detail shows it.
function placeholderUrl(title, detail = '', theme = null, lang = 'en', progress = null) {
  const colors = theme
    ? `:root { color-scheme: ${theme.scheme}; --bg: ${theme.vars['--bg']}; --fg: ${theme.vars['--text']}; --muted: ${theme.vars['--text-muted']}; --accent: ${theme.vars['--accent'] || '#0066b8'}; }`
    : `:root { color-scheme: light dark; --bg: #ffffff; --fg: #333333; --muted: #6f6f6f; --accent: #0066b8; }
    @media (prefers-color-scheme: dark) { :root { --bg: #1e1e1e; --fg: #e6e6e6; --muted: #9d9d9d; --accent: #3794ff; } }`;
  const html = `<!doctype html><html lang="${lang}"><meta charset="utf-8"><style>
    ${colors}
    body { margin: 0; height: 100vh; display: grid; place-content: center; gap: 10px; padding: 0 24px;
      text-align: center; background: var(--bg); color: var(--fg);
      font: 14px/1.6 "Segoe UI", "Yu Gothic UI", system-ui, sans-serif; }
    h1 { margin: 0; font-size: 18px; font-weight: 600; }
    p { margin: 0; color: var(--muted); max-width: 640px; overflow-wrap: anywhere; }
    .bar { justify-self: center; width: min(320px, calc(100vw - 48px)); height: 4px; overflow: hidden; border-radius: 2px;
      background: rgb(from var(--accent) r g b / 0.2); }
    .bar > div { height: 100%; background: var(--accent); }
  </style><h1>${escape(title)}</h1><p>${escape(detail)}</p>${progressBar(progress)}`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

// The title, detail, and progress of a tab's page in the lifecycle's `state` ('initial',
// 'starting', 'suspended', 'disconnected', 'error'). `preparing`: code-server and the extensions are still being
// made ready (startup-gate.js), which a tab starting waits for. `agent`: the short name of the tab's
// agent. `progress`: the part done of what a starting tab's detail says (downloading or extracting
// code-server for WSL), when known.
function tabPlaceholder(name, state, detail, preparing, agent, progress = null) {
  if (state === 'initial' || (state === 'suspended' && !agent)) detail = t('Suspended. Select the tab to start it.');
  else if (state === 'starting' && !detail) detail = preparing ? t('Preparing code-server and extensions…') : t('Starting code-server…');
  else if (state === 'suspended') detail = t('Suspended. Click the tab to start it. {agent} conversations can be resumed from the history.', { agent });
  const title = state === 'error' ? t('Could not start {name}', { name }) : name;
  return { title, detail, progress: state === 'starting' ? progress : null };
}

// Keep a snapshot per run. Repeated byte reports update the same step, so they
// neither inflate its history nor reset its elapsed time.
function startupSnapshot(previous, stage, now = Date.now()) {
  const last = previous?.stage;
  const same = last && stage.phase === last.phase && stage.index === last.index &&
    (stage.phase !== 'progress' || stage.detail === last.detail || stage.amount && last.amount);
  const history = previous?.history || [];
  return {
    since: previous?.since ?? now, step: same ? previous.step : now, stage,
    history: !last || same ? history : [...history, { stage: last, duration: now - previous.step }],
  };
}

module.exports = { startupSnapshot, placeholderUrl, tabPlaceholder };
