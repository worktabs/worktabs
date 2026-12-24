// A tab's immersive chat: VS Code's own maximize of the secondary side bar leaves only the chat
// and what surrounds the grid (title, activity and status bars), and the app makes the tab's view
// larger than its place by that much (window-layout.js), so those fall behind the header and the
// side bar or outside the window. The tabs, their pages and the helper extension are injected.
const { t } = require('../i18n');
const { SECONDARY_VIEW_SCRIPT, firstAnswer, resizeScript, secondaryView } = require('./secondary-sidebar');

const AGENT_CHAT_VIEWS = ['workbench.view.extension.claude-sidebar-secondary', 'workbench.view.extension.codexSecondaryViewContainer'];

// Run in a tab's page: whether the chat is all the workbench shows, and how far the chat is from
// each edge of the page, in CSS pixels. The Settings modal is an editor part too, but not the one
// that ends the immersive chat.
const PAGE_STATE_SCRIPT = `(() => {
  const part = (name) => document.querySelector('.monaco-workbench .part.' + name);
  const shown = (element) => Boolean(element && element.checkVisibility());
  const bar = part('auxiliarybar');
  if (!bar) return null;
  const box = bar.getBoundingClientRect();
  return {
    banner: shown(part('banner')),
    maximized: shown(bar) && !shown(part('editor:not([class*="modal-editor"])')) && !shown(part('sidebar')),
    insets: { left: box.left, top: box.top, right: innerWidth - box.right, bottom: innerHeight - box.bottom },
    ratio: devicePixelRatio,
  };
})()`;

// Run in a tab's page: the primary side bar's width, or null while it is closed.
const SIDEBAR_WIDTH_SCRIPT = `(() => {
  const bar = document.querySelector('.monaco-workbench .part.sidebar');
  return bar && bar.checkVisibility() ? Math.round(bar.getBoundingClientRect().width) : null;
})()`;

// Run in a tab's page: resolves once PAGE_STATE_SCRIPT reads something other than `known`. It
// waits a moment after each change, as VS Code lays itself out after the page has been resized.
function watchScript(known) {
  return `new Promise((resolve) => {
  const read = () => ${PAGE_STATE_SCRIPT};
  const known = ${JSON.stringify(JSON.stringify(known))};
  const workbench = document.querySelector('.monaco-workbench');
  let timer;
  const check = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const now = read();
      if (JSON.stringify(now) === known) return;
      sizes.disconnect();
      classes.disconnect();
      removeEventListener('resize', check);
      resolve(now);
    }, 100);
  };
  const sizes = new ResizeObserver(check);
  const classes = new MutationObserver(check);
  for (const part of document.querySelectorAll('.monaco-workbench :is(.part.editor, .part.sidebar, .part.auxiliarybar, .part.banner)')) sizes.observe(part);
  if (workbench) classes.observe(workbench, { attributes: true, attributeFilter: ['class'] });
  addEventListener('resize', check);
  check();
})`;
}

// visibility keeps the layout and takes the hidden controls out of the tab order; the menu bar's
// buttons set their own, hence the descendants. The command
// palette sits at the top of the page, which is behind the header.
function immersiveCss(top) {
  return `.monaco-workbench .part.titlebar, .monaco-workbench .part.activitybar, .monaco-workbench .part.statusbar,
.monaco-workbench .part.auxiliarybar > .title > .global-actions { visibility: hidden !important; }
.monaco-workbench .part:is(.titlebar, .activitybar, .statusbar) *, .monaco-workbench .part.auxiliarybar > .title > .global-actions * { visibility: hidden !important; }
.monaco-workbench .part.auxiliarybar { border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
.quick-input-widget { margin-top: ${Math.ceil(top)}px !important; }`;
}

// `runs`: the tab's current server start (TabLifecycle.runs). `helpers`: the tabs whose helper
// extension has registered. `layout` lays the views out from `tab.immersive`; `changed` publishes.
function createImmersiveChat({ tabs, runs, helpers, callHelper, tabAgent, rememberChatWidth, layout, changed, messageBox }) {
  // Per tab: the last request's number, the queue the requests run in, and what was done to the
  // page. Forgetting a tab drops it, which also outdates what is still running.
  const states = new WeakMap();
  const stateOf = (tab) => {
    if (!states.has(tab)) states.set(tab, { request: 0, queue: Promise.resolve(), maximized: false, css: null });
    return states.get(tab);
  };

  const canEnter = (tab) => Boolean(tab) && tab.server === 'running' && helpers.has(tab.id);

  // `supersede`: the steps still queued or running give way to this one.
  function request(tab, step, { supersede = true } = {}) {
    const state = stateOf(tab);
    if (supersede) state.request++;
    const number = state.request;
    const run = runs(tab.id);
    const current = () => states.get(tab) === state && (!supersede || state.request === number) && tabs.get(tab.id) === tab
      && runs(tab.id) === run && !tab.view.webContents.isDestroyed();
    const done = state.queue.then(() => (current() ? step(tab, state, current) : undefined));
    state.queue = done.catch(() => {});
    return done;
  }

  // Lays the view out for the chat at the distances `page` reads, and hides what still shows.
  async function apply(tab, state, page, current) {
    const contents = tab.view.webContents;
    const { left, top, right, bottom } = page.insets;
    if (state.css?.top !== top) {
      const old = state.css;
      state.css = { key: await contents.insertCSS(immersiveCss(top)), top };
      if (old) await contents.removeInsertedCSS(old.key);
    }
    if (!current()) return false;
    const zoom = contents.getZoomFactor();
    const dips = (pixels) => Math.max(0, Math.round(pixels * zoom));
    const immersive = tab.immersive || {};
    immersive.insets = { left: dips(left), top: dips(top), right: dips(right), bottom: dips(bottom) };
    tab.immersive = immersive;
    layout();
    return true;
  }

  // Undoes what the app did to the page and its view; VS Code's own layout is left as it is.
  async function uncover(tab, state) {
    const { css } = state;
    state.css = null;
    if (css) await Promise.resolve(tab.view.webContents.removeInsertedCSS(css.key)).catch(() => {});
    if (!tab.immersive) return;
    tab.immersive = null;
    layout();
    changed();
  }

  async function leaveStep(tab, state) {
    await uncover(tab, state);
    if (!state.maximized) return;
    state.maximized = false;
    await callHelper(tab.id, '/chat-layout', { maximized: false });
  }

  async function enterStep(tab, state, current) {
    if (tab.immersive || !canEnter(tab)) return;
    const contents = tab.view.webContents;
    const run = (script) => contents.executeJavaScript(script);
    try {
      // The width cannot be read while the editor is hidden.
      await rememberChatWidth(tab);
      const view = await secondaryView(() => run(SECONDARY_VIEW_SCRIPT));
      if (!current()) return;
      if (!AGENT_CHAT_VIEWS.includes(view) && !(await callHelper(tab.id, '/show-chat', { agent: tabAgent(tab) }))) throw new Error('no chat');
      if (!current()) return;
      const sidebar = await run(SIDEBAR_WIDTH_SCRIPT);
      if (!current()) return;
      state.maximized = true;
      if (!(await callHelper(tab.id, '/chat-layout', { maximized: true, sidebar }))) throw new Error('not maximized');
      const page = await firstAnswer(() => run(PAGE_STATE_SCRIPT), (now) => Boolean(now && (now.maximized || now.banner)), { attempts: 30, interval: 100 });
      if (!current()) return;
      // In Restricted Mode the banner carries the way to trust the folder.
      if (!page || page.banner) throw new Error('cannot cover the workbench');
      if (!(await apply(tab, state, page, current))) return;
      changed();
      watch(tab, state, page);
    } catch {
      if (!current()) return;
      await leaveStep(tab, state);
      messageBox({ type: 'warning', message: t('Could not show the chat on its own. The full workbench is shown.') });
    }
  }

  // VS Code has started again, maybe with the layout an immersive chat left when it stopped.
  async function resumeStep(tab, _state, current) {
    // Only the extension host restarted.
    if (tab.immersive) return;
    const { sidebar } = await callHelper(tab.id, '/chat-layout', { maximized: false, leftover: true }, { result: true }) || {};
    if (!sidebar) return;
    const drag = () => current() ? tab.view.webContents.executeJavaScript(resizeScript(sidebar, 'sidebar')) : 'gone';
    await firstAnswer(drag, Boolean, { attempts: 10, interval: 200 });
  }

  // Follows the page while the chat is immersive. VS Code leaves its maximized state by itself
  // when something shows the editor, for one.
  async function watch(tab, state, seen) {
    const immersive = tab.immersive;
    const current = () => tab.immersive === immersive && states.get(tab) === state;
    while (current()) {
      const page = await tab.view.webContents.executeJavaScript(watchScript(seen)).catch(() => null);
      if (!current()) return;
      if (!page) {
        if (forget(tab)) changed();
        return;
      }
      if (!page.maximized || page.banner) {
        // The restore does nothing more to the workbench, but the helper must stop keeping it.
        await leaveStep(tab, state);
        return;
      }
      seen = page;
      await apply(tab, state, page, current).catch(() => {});
    }
  }

  // The page is gone or going: nothing to undo in it. Returns whether the tab was immersive.
  function forget(tab) {
    states.delete(tab);
    if (!tab.immersive) return false;
    tab.immersive = null;
    layout();
    return true;
  }

  return {
    canEnter,
    enter: (tab) => request(tab, enterStep),
    leave: (tab) => request(tab, leaveStep),
    resume: (tab) => request(tab, resumeStep, { supersede: false }),
    forget,
  };
}

module.exports = { PAGE_STATE_SCRIPT, SIDEBAR_WIDTH_SCRIPT, createImmersiveChat, immersiveCss, watchScript };
