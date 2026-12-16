// The subscription usage at the foot of the side bar: Claude's and Codex's windows, each with
// how much of it is used, how much of it has passed, and when it resets. Keeps the provider and the meaning of the percentage
// visible, including at narrow widths.

function createUsageFooter({ element, dom, t }) {
  const { el, agentIcon } = dom;

  // `usage` is the state's { usage, claudeUsage, codexUsage }.
  function render({ usage, claudeUsage, codexUsage }) {
    // A refresh can reorder buckets while the user is reading a window's details.
    const active = element.ownerDocument.activeElement;
    const focusedKey = element.contains(active) && active.dataset.usageKey;
    let restore;
    function describe(node, key, title, label) {
      if (!title) return;
      node.title = title;
      node.tabIndex = 0;
      node.dataset.usageKey = key;
      node.setAttribute('role', 'group');
      node.setAttribute('aria-label', [label, title].join('\n'));
      if (key === focusedKey) restore = node;
    }

    const providers = [];
    if (claudeUsage) providers.push({ name: t('Claude'), ...claudeUsage, agent: 'claude' });
    else if (usage.length) providers.push({ name: t('Claude'), windows: usage, agent: 'claude' });
    if (codexUsage) providers.push({ name: t('Codex'), ...codexUsage, agent: 'codex' });
    element.hidden = !providers.length;
    element.replaceChildren(...providers.map((provider) => {
      const group = el('section', 'usage-provider');
      group.title = provider.title || '';
      const heading = el('div', 'usage-heading');
      heading.append(agentIcon(provider.agent), t('{provider} · Used', { provider: provider.name }));
      describe(heading, provider.agent, provider.title, provider.name);
      group.append(heading);
      if (provider.status) group.append(el('div', 'usage-status', provider.status));
      const multipleBuckets = new Set(provider.windows.map((window) => window.bucket).filter(Boolean)).size > 1;
      let bucket;
      for (const window of provider.windows) {
        if (multipleBuckets && window.bucket && window.bucket !== bucket) {
          bucket = window.bucket;
          group.append(el('div', 'usage-bucket', bucket));
        }
        const row = el('div', `usage-row ${window.level}`);
        const warning = window.level === 'over' ? t('Limit reached') : window.level === 'warn' ? t('Usage warning') : '';
        describe(row, `${provider.agent}:${window.key}`, window.title, [provider.name, window.label, warning].filter(Boolean).join(' '));
        const bar = el('span', 'usage-bar');
        bar.setAttribute('aria-hidden', 'true');
        if (Number.isFinite(window.percent)) {
          const fill = el('span', 'usage-fill');
          fill.style.width = `${Math.max(0, Math.min(window.percent, 100))}%`;
          bar.append(fill);
          // A line where an even pace to the reset would be now: a fill short of it leaves room,
          // a fill past it reaches the limit before the reset.
          if (Number.isFinite(window.pace)) {
            const pace = el('span', 'usage-pace');
            pace.style.left = `${window.pace}%`;
            bar.append(pace);
          }
        }
        const reset = el('span', 'usage-reset', window.detail || (window.resetTime ? `↻ ${window.resetTime}` : ''));
        reset.setAttribute('aria-label', window.detail || window.resets || '');
        const percent = el('span', 'usage-percent', Number.isFinite(window.percent) ? t('{percent}%', { percent: window.percent }) : '—');
        if (!Number.isFinite(window.percent)) percent.setAttribute('aria-label', t('Unknown'));
        row.append(el('span', 'usage-label', window.label), bar,
          percent, reset);
        group.append(row);
      }
      return group;
    }));
    restore?.focus();
  }

  return { render };
}

if (typeof module === 'object') module.exports = { createUsageFooter };
