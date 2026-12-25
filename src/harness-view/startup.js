// The local header stays mounted while the workbench navigates. Elapsed time
// is purely visual and never feeds the conversation's stall detector.
function attachStartup() {
  const get = (id) => document.getElementById('startup-' + id);
  const panel = get('panel'), toggle = get('toggle'), details = get('details');
  const retry = get('retry'), cancel = get('cancel'), track = get('track');
  const names = {
    'openai.codex-audio': 'Codex Audio', 'openai.chatgpt': 'Codex',
    'anthropic.claude-code': 'Claude Code', 'worktabs.worktabs-helper': 'Worktabs Helper',
  };
  const nameOf = (id) => Object.hasOwn(names, id) ? names[id] : id;
  const duration = (ms) => t('{seconds} s', { seconds: (Math.max(0, ms) / 1000).toFixed(1) });
  const size = (bytes) => (bytes / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1 });
  function action(stage) {
    switch (stage.phase) {
      case 'prepare': return t('Preparing the environment…');
      case 'sync-wait': return t('Waiting for another extension sync…');
      case 'compare': return t('Checking the extensions…');
      case 'server': return t('Starting code-server…');
      case 'connecting': return t('Connecting to the editor…');
      case 'chat': return t('Opening the chat…');
      case 'transfer': return t('Copying {name}', { name: nameOf(stage.queue[stage.index]) });
      case 'install': return t('Installing {name} · {position} of {count}', {
        name: nameOf(stage.queue[stage.index]), position: stage.index + 1, count: stage.queue.length,
      });
      case 'progress': return stage.amount ? t('Downloading code-server…') : stage.detail;
      default: return stage.detail || t('Starting the tab…');
    }
  }
  function item(label, value) {
    const row = document.createElement('div');
    const text = document.createElement('span'), time = document.createElement('span');
    text.textContent = label;
    time.textContent = value;
    row.append(text, time);
    details.append(row);
    return time;
  }
  function expand(open) {
    details.hidden = !open;
    toggle.textContent = open ? t('Hide details') : t('Show details');
    toggle.setAttribute('aria-expanded', String(open));
  }
  window.host.onStartupFocus(() => {
    if (!panel.hidden) (retry.hidden ? cancel.hidden ? toggle : cancel : retry).focus();
  });
  toggle.onclick = () => expand(details.hidden);
  let timer, previous;
  /** @param {StartupDisplay} display */
  return ({ startup, reveal, workspace, environment }) => {
    clearInterval(timer);
    panel.hidden = !startup && !reveal;
    if (!startup || previous !== startup.since) expand(false);
    previous = startup?.since;
    if (panel.hidden) return;
    panel.classList.toggle('strip', !startup);
    const local = window.host.platform === 'win32' ? 'Windows' : window.host.platform === 'darwin' ? 'macOS' : 'Linux';
    get('workspace').textContent = [workspace, environment || local].join(' · ');
    const waiting = !!reveal && !reveal.opening;
    cancel.hidden = !waiting;
    retry.hidden = !waiting || !reveal.stalled;
    retry.textContent = reveal?.starting || reveal?.ready ? t('Retry') : t('Reload and retry');
    cancel.onclick = () => window.host.respondToReveal(reveal.id, 'cancel');
    retry.onclick = () => window.host.respondToReveal(reveal.id, 'retry');
    get('hint').hidden = !waiting || !startup;
    toggle.hidden = !startup;
    const stage = startup?.stage;
    const warning = reveal?.paused ? t('Opening paused. Retry to continue.')
      : reveal?.stalled ? t('Startup is taking longer than usual.') : '';
    const label = warning || (stage ? action(stage) : reveal.opening ? t('Opening conversation') : t('Waiting for the helper extension…'));
    const title = get('action');
    if (title.textContent !== label) title.textContent = label;
    title.title = label;
    const transfer = stage?.phase === 'transfer';
    const part = transfer && stage.total ? stage.bytes / stage.total : stage?.progress;
    track.classList.toggle('measured', Number.isFinite(part));
    track.classList.toggle('paused', !!reveal?.paused);
    get('fill').style.width = Number.isFinite(part) ? Math.min(100, Math.max(0, part * 100)) + '%' : '';
    const bytes = get('bytes');
    bytes.textContent = transfer && stage.bytes != null ? (stage.total
      ? t('{amount} / {total} MB', { amount: size(stage.bytes), total: size(stage.total) })
      : t('{amount} MB', { amount: size(stage.bytes) })) : stage?.amount || '';
    details.replaceChildren();
    let current;
    if (stage) {
      for (const step of startup.history) item(action(step.stage), duration(step.duration));
      const label = stage.phase === 'install' && stage.total
        ? t('{name} · {amount} MB', { name: nameOf(stage.queue[stage.index]), amount: size(stage.total) }) : action(stage);
      current = item(label, '');
      current.parentElement.classList.add('current');
      for (const id of stage.queue?.slice(stage.index + 1) || []) item(nameOf(id), t('Pending'));
    }
    const since = startup?.since ?? reveal.since;
    const tick = () => {
      const now = Date.now();
      get('elapsed').textContent = t('{seconds} s', { seconds: Math.max(0, Math.floor((now - since) / 1000)) });
      if (current) current.textContent = duration(now - startup.step);
    };
    tick();
    timer = setInterval(tick, 1000);
  };
}
