// One width for the chat (the secondary side bar) and one for the primary side bar, shared by all
// tabs and kept in tabs.json, with a pair of their own for Review. VS Code keeps widths per origin
// (port), so left to itself they would change from one project to the next. Only a drag of the
// person's changes the shared widths: one VS Code reduced for a narrow window is not kept, and
// comes back when there is room again. The tabs are injected.
const { EDITOR_PART, RESIZE_PANEL } = require('./secondary-sidebar');

const PARTS = ['chat', 'sidebar'];
// The narrowest VS Code lets the editor get; dragging past it would push the other side bar.
const EDITOR_MINIMUM = 220;
// How long the workbench takes to lay itself out after a drag or a change of size.
const SETTLE_MS = 100;

// Page function: the width of each panel that shows, in CSS pixels, and null for one that does not.
const READ_PARTS = `() => {
  const width = (part) => {
    const element = document.querySelector('.monaco-workbench .part.' + part);
    return element && element.checkVisibility() ? Math.round(element.getBoundingClientRect().width) || null : null;
  };
  return { chat: width('auxiliarybar'), sidebar: width('sidebar') };
}`;

// Run in a tab's page: READ_PARTS beside the editor, or null while the editor is not shown (the
// chat alone, a side bar maximized over it, or the workbench still being built) or has no more
// than its minimum: a narrow window, such as Chat's, has squeezed the side bars then.
const PANEL_WIDTHS_SCRIPT = `(() => {
  const editor = document.querySelector('${EDITOR_PART}');
  return editor && editor.checkVisibility() && editor.getBoundingClientRect().width > ${EDITOR_MINIMUM} + 1 ? (${READ_PARTS})() : null;
})()`;

// Page function: what a tab's page keeps as window.worktabsPanelWidths.
const PAGE_WIDTHS = `() => {
  const resize = ${RESIZE_PANEL};
  const read = ${READ_PARTS};
  const find = (selector) => document.querySelector(selector);
  const part = (name) => find('.monaco-workbench .part.' + name);
  const editorPart = () => find('${EDITOR_PART}');
  const shown = (element) => Boolean(element && element.checkVisibility() && element.getBoundingClientRect().width);
  const wanted = { chat: null, sidebar: null };
  // The workbench's width and which parts showed when last looked at; null until it is built.
  let seen = null;
  // The widths at the mousedown of the drag under way.
  let held = null;
  let settling, sizing, waiting, kept;

  const layout = () => ({
    width: find('.monaco-workbench').getBoundingClientRect().width,
    shown: [editorPart(), part('sidebar'), part('auxiliarybar')].map(shown),
  });
  const fit = () => {
    if (!seen || held) return;
    // The part that narrows goes first: the other may need the room it leaves.
    const now = read();
    const parts = [['sidebar', 'sidebar'], ['chat', 'auxiliarybar']]
      .sort(([a], [b]) => (wanted[a] - now[a]) - (wanted[b] - now[b]));
    for (const [name, bar] of parts) {
      const element = part(bar);
      const editor = editorPart();
      if (wanted[name] === null || !shown(element) || !shown(editor)) continue;
      const width = element.getBoundingClientRect().width;
      const target = Math.min(wanted[name], Math.round(width + editor.getBoundingClientRect().width) - ${EDITOR_MINIMUM});
      if (Math.abs(width - target) > 1) resize(target, bar);
    }
  };
  // Fits only for something that became visible or a new window width: a width changed another
  // way (VS Code's Increase View Width) stays.
  const check = () => {
    if (!seen || held) return;
    const before = seen;
    seen = layout();
    if (seen.width !== before.width || seen.shown.some((now, i) => now && !before.shown[i])) fit();
  };

  const report = () => {
    const before = held;
    held = null;
    const changed = {};
    if (shown(editorPart())) {
      for (const [name, width] of Object.entries(read())) if (width !== null && width !== before[name]) changed[name] = width;
    }
    if (Object.keys(changed).length) {
      Object.assign(wanted, changed);
      if (waiting) waiting(changed);
      else kept = { ...kept, ...changed };
      waiting = null;
    }
    check();
  };
  const end = () => {
    window.removeEventListener('mouseup', end, true);
    window.removeEventListener('blur', end);
    clearTimeout(settling);
    settling = setTimeout(report, ${SETTLE_MS});
  };
  // Only the person's own drags count: the events of RESIZE_PANEL are not trusted.
  window.addEventListener('mousedown', (event) => {
    if (!event.isTrusted || event.button !== 0 || !event.target.closest?.('.monaco-sash.vertical')) return;
    clearTimeout(settling);
    held ??= read();
    window.addEventListener('mouseup', end, true);
    window.addEventListener('blur', end);
  }, true);

  const built = () => Boolean(editorPart() && part('sidebar') && part('auxiliarybar'));
  const start = () => {
    const sizes = new ResizeObserver(() => {
      clearTimeout(sizing);
      sizing = setTimeout(check, ${SETTLE_MS});
    });
    for (const element of [find('.monaco-workbench'), editorPart(), part('sidebar'), part('auxiliarybar')]) sizes.observe(element);
    seen = layout();
    fit();
  };
  if (built()) start();
  else {
    const building = new MutationObserver(() => {
      if (!built()) return;
      building.disconnect();
      start();
    });
    building.observe(document, { subtree: true, childList: true });
  }

  return {
    set(widths) {
      Object.assign(wanted, widths);
      fit();
    },
    next() {
      waiting?.(null);
      waiting = null;
      if (!kept) return new Promise((resolve) => { waiting = resolve; });
      const report = kept;
      kept = null;
      return Promise.resolve(report);
    },
  };
}`;

// Run in a tab's page, any number of times: the widths the tab is to have, and fits them.
function panelWidthsScript(widths) {
  return `((widths) => {
  window.worktabsPanelWidths ??= (${PAGE_WIDTHS})();
  window.worktabsPanelWidths.set(widths);
})(${JSON.stringify(widths)})`;
}

// Run in a tab's page: resolves with the parts the person's next drag changed ({ chat: 420 }), or
// null once another call takes over.
const NEXT_DRAG_SCRIPT = 'window.worktabsPanelWidths ? window.worktabsPanelWidths.next() : null';

const isWidth = (width) => Number.isInteger(width) && width > 0;

// `tabs`: the open tabs by id. `inFront(tab)`: whether it is the tab the person sees. `save()`:
// saves tabs.json, where toJSON() goes. `view()`: the header's choice (views.js).
function createPanelWidths({ tabs, inFront, save, view = () => 'code' }) {
  // In CSS pixels, as VS Code keeps the width of a side bar; null while not known.
  const widths = { code: { chat: null, sidebar: null }, review: { chat: null, sidebar: null } };
  const kind = () => (view() === 'review' ? 'review' : 'code');
  // Review takes Code's width until the person has set one there.
  const get = (part) => widths[kind()][part] ?? widths.code[part];
  const shown = () => ({ chat: get('chat'), sidebar: get('sidebar') });

  const alive = (tab) => tabs.get(tab.id) === tab && !tab.view.webContents.isDestroyed();
  const run = async (tab, script) => tab.view.webContents.executeJavaScript(script);

  // Sends the widths of the chosen view to the running tabs. `from`: the tab that has them.
  function apply(from) {
    for (const tab of tabs.values()) {
      if (tab !== from && tab.server === 'running' && alive(tab)) run(tab, panelWidthsScript(shown())).catch(() => {});
    }
  }

  // Takes the widths among `next` that are valid. `from`: the tab whose page has them already.
  function remember(next, from, into = kind()) {
    let changed = false;
    for (const part of PARTS) {
      if (!isWidth(next?.[part]) || next[part] === widths[into][part]) continue;
      widths[into][part] = next[part];
      changed = true;
    }
    if (!changed) return;
    save();
    apply(from);
  }

  // The tab's VS Code page has loaded: gives it the widths, then takes its drags until the page
  // or the tab goes.
  async function follow(tab) {
    try {
      if (!alive(tab)) return;
      await run(tab, panelWidthsScript(shown()));
      while (alive(tab)) {
        const report = await run(tab, NEXT_DRAG_SCRIPT);
        if (!report || !alive(tab)) return;
        remember(report, tab);
      }
    } catch { /* The page has gone; the next one is followed as it loads. */ }
  }

  // The first widths, as after an update: those the tab in front shows.
  async function seed(tab) {
    if (PARTS.every((part) => widths.code[part] !== null) || !inFront(tab) || !alive(tab)) return;
    suggest(await run(tab, PANEL_WIDTHS_SCRIPT).catch(() => null));
  }

  // Takes only the widths not known yet. First widths are Code's, which Review follows.
  function suggest(next) {
    remember(Object.fromEntries(PARTS.filter((part) => widths.code[part] === null).map((part) => [part, next?.[part]])), undefined, 'code');
  }

  return {
    // Takes panelWidths from tabs.json. `chatWidths`: the chat's width in each repository's primary,
    // the one read last at the end, kept instead before #596. Remove after 2027-06-26. See #485.
    load(saved, chatWidths) {
      const known = saved || { code: { chat: Object.values(chatWidths || {}).at(-1) } };
      for (const [into, parts] of Object.entries(widths)) {
        for (const part of PARTS) parts[part] = isWidth(known[into]?.[part]) ? known[into][part] : null;
      }
    },
    toJSON: () => ({ code: { ...widths.code }, review: { ...widths.review } }),
    get,
    apply,
    remember,
    suggest,
    follow,
    seed,
  };
}

module.exports = { NEXT_DRAG_SCRIPT, PANEL_WIDTHS_SCRIPT, createPanelWidths, panelWidthsScript };
