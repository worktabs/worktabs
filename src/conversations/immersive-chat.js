// Chat, Review or Code is one choice for the app, which only the person changes; every tab follows
// it, the tabs behind entering Review only once they come to the front (review-view.js). A
// tab in Chat shows its immersive chat: VS Code's own maximize of the secondary side bar leaves
// only the chat and what surrounds the grid (title, activity and status bars), and the app makes
// the tab's view larger than its place by that much (window-layout.js), so those fall behind the
// header and the side bar or outside the window. While two tabs share the window (tab-pair.js), the
// one with the chat shows it alone in Review and Code too, and the other one shows no chat. The
// choice, the tabs, their pages and the helper extension are injected.
const { t } = require('../i18n');
const { sleep, within } = require('../util');
const { openedChatFile } = require('./chat-file-links');
const { PANEL_WIDTHS_SCRIPT } = require('./panel-widths');
const { createReviewView } = require('./review-view');
const { AGENT_CHAT_VIEWS, SECONDARY_VIEW_SCRIPT, ensureAgentChat, firstAnswer, secondaryView } = require('./secondary-sidebar');

// Run in a tab's page: whether the chat is all the workbench shows, and how far the chat is from
// each edge of the page, in CSS pixels. The Settings modal is an editor part too, but not the one
// that ends the immersive chat.
const PAGE_STATE_SCRIPT = `(() => {
  const part = (name) => document.querySelector('.monaco-workbench .part.' + name);
  const shown = (element) => Boolean(element && element.checkVisibility());
  const bar = part('auxiliarybar');
  if (!bar) return null;
  const box = bar.getBoundingClientRect();
  const editor = part('editor:not([class*="modal-editor"])');
  return {
    banner: shown(part('banner')),
    maximized: shown(bar) && !shown(editor) && !shown(part('sidebar')),
    codexSettings: shown(editor) && shown(editor.querySelector(
      '.editor-group-container.active .tab.active[data-resource-name^="webview-chatgpt.panelView-"][aria-label="Codex Settings"]')),
    insets: { left: box.left, top: box.top, right: innerWidth - box.right, bottom: innerHeight - box.bottom },
    width: innerWidth, height: innerHeight, ratio: devicePixelRatio,
  };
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

// The viewer shows a JPEG, so these layout operations run in Chromium beside
// code-server. Ship them with the agent. Only their names cross the viewer RPC.
const hostedChatScripts = {
  view: SECONDARY_VIEW_SCRIPT,
  widths: PANEL_WIDTHS_SCRIPT,
  state: PAGE_STATE_SCRIPT,
  cover: `(() => {
    const page = ${PAGE_STATE_SCRIPT};
    if (!page?.maximized || page.banner) return false;
    const sheet = window.worktabsChatStyle ??= new CSSStyleSheet();
    sheet.replaceSync((${immersiveCss.toString()})(page.insets.top));
    if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets.push(sheet);
    return true;
  })()`,
  uncover: `(() => {
    const sheet = window.worktabsChatStyle;
    if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
    delete window.worktabsChatStyle;
  })()`,
};

// How long the cover of a starting tab waits for Chat once its page has loaded: the helper
// extension registers within a few seconds, and past this the person is better off seeing the page
// (a helper that never comes, or a dialog VS Code holds it up with). A dialog by itself does not
// end the wait: an extension's own can show while the tab still enters Chat, and lies over it then.
const COVER_LIMIT_MS = 15000;

// Claude Code opens its chat by itself soon after it first starts in a folder.
const OWN_CHAT_MS = 15000;

// During startup the agent can open the bar before VS Code identifies its view.
function chatStaysScript(startupRemainingMs) {
  return `new Promise((resolve) => {
  const end = Date.now() + ${startupRemainingMs};
  const bar = document.querySelector('.monaco-workbench .part.auxiliarybar');
  if (!bar) return resolve(false);
  const shown = () => bar.checkVisibility() && (Date.now() < end || ${JSON.stringify(AGENT_CHAT_VIEWS)}.includes(${SECONDARY_VIEW_SCRIPT}));
  let timer;
  const finish = (seen) => {
    clearTimeout(timer);
    sizes.disconnect();
    changes.disconnect();
    delete window.worktabsStopOwnChat;
    resolve(seen);
  };
  const check = () => {
    if (!shown()) {
      clearTimeout(timer);
      timer = null;
    } else timer ??= setTimeout(() => {
      timer = null;
      if (shown()) finish(true);
    }, 300);
  };
  const sizes = new ResizeObserver(check);
  const changes = new MutationObserver(check);
  sizes.observe(bar);
  changes.observe(bar, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
  window.worktabsStopOwnChat = () => finish(false);
  check();
})`;
}

// How long the window waits for the tabs to enter Chat before it takes Chat's width: for the tab in
// front, and then for the hidden ones. A page that is loading, or an SSH host that has gone, may
// not answer for minutes.
const FRONT_LIMIT_MS = 3000;
const HIDDEN_LIMIT_MS = 500;

// Run in a tab's page while it is covered: resolves true once VS Code shows the Restricted Mode
// banner, where the helper never registers and the person has to see how to trust the folder.
function blockedScript(limit) {
  return `new Promise((resolve) => {
  const end = Date.now() + ${limit};
  const check = () => {
    const found = Boolean(document.querySelector('.monaco-workbench .part.banner')?.checkVisibility());
    if (found || Date.now() > end) resolve(found);
    else setTimeout(check, 200);
  };
  check();
})`;
}

// `runCheck`: TabLifecycle.runCheck. `helpers`: the tabs whose helper extension has registered.
// `layout` lays the views out from `tab.immersive`; `changed` publishes.
// `seedWidths(tab)` and `suggestWidths(widths)`: fill in the shared panel widths while not known (panel-widths.js).
// `chosen()` reads the choice (views.js) and `keep(view)` saves it; `inFront(tab)`: whether
// it is in the window, `inView(tab)`: whether no page of the app covers it either. `count`: createReviewCount().
// `pair`: createTabPair(). `showAgentChat(tab)`: createChatPanel()'s.
function createImmersiveChat({ tabs, runCheck, helpers, callHelper, tabAgent, seedWidths, suggestWidths, layout, changed, messageBox,
  chosen, keep, chatRequest = (_tab, _action) => null, supportsChat = (_tab) => true,
  switchWidth = (_view) => () => {}, inFront, inView, count, coverLimit = COVER_LIMIT_MS,
  pair = { roleOf: (_tab) => null, folder: () => null, code: () => undefined, notAlone: (_tab) => false }, showAgentChat = async (_tab) => {} }) {
  const { roleOf } = pair;
  // The side bar marks the tab's own worktree from then on.
  const notAlone = (tab) => { if (pair.notAlone(tab)) changed(); };
  const review = createReviewView({ callHelper, tabAgent, messageBox, inFront, inView, count });
  // Per tab, for one server start and page: the last request's number, the queue the requests run
  // in, what was done to the page, whether the tab is `aside` (in the workbench although the choice
  // is Chat, until the next press), `ready` (what has to happen before the editor may be hidden),
  // the covers waiting for Chat, `side` (its own chat is hidden beside another tab's, or may be),
  // and `review` (review-view.js).
  // Forgetting a tab drops it, which also outdates what runs.
  const states = new WeakMap();
  // For a worktree's tab: the file a link in the chat beside it opened, and that chat's tab.
  const files = new WeakMap();
  let activation = { since: Date.now() };
  const viewOf = (tab) => (roleOf(tab) === 'chat' ? 'chat' : chosen());

  // A tab has come to the front; `tab`: the one whose code it shows. In Review it is left alone once
  // shown, as the person may have opened a file there, unless there is something new to review.
  function activated(tab) {
    activation = { since: Date.now() };
    if (!tab) return;
    void count.refresh(tab);
    if (viewOf(tab) !== 'review' || !canEnter(tab)) return;
    if (states.get(tab)?.review === 'shown' && !count.unreviewed(tab)) return;
    void enterReview(tab, { quiet: true }).catch(() => {});
  }
  const stateOf = (tab) => {
    if (!states.has(tab)) {
      states.set(tab, { request: 0, queue: Promise.resolve(), maximized: false, sidebar: null, css: null,
        aside: false, ready: Promise.resolve(), supersede: () => {}, covers: new Set(), side: false, startingUntil: 0, stopOwnChat: null, review: 'maybe' });
    }
    return states.get(tab);
  };

  const uncoverStart = (state) => { for (const done of state.covers) done(); };

  // A global Chat press also waits on hidden tabs. Older supervisors cannot
  // measure the chat and would hold the button pending through every retry.
  const canEnter = (tab) => Boolean(tab) && tab.server === 'running' && helpers.has(tab.id) && supportsChat(tab);

  // `supersede`: the steps still queued or running give way to this one.
  function request(tab, step, { supersede = true } = {}) {
    const state = stateOf(tab);
    let superseded;
    if (supersede) {
      state.request++;
      state.supersede();
      superseded = new Promise((resolve) => { state.supersede = () => resolve(undefined); });
    }
    const number = state.request;
    const sameRun = runCheck(tab);
    const current = () => states.get(tab) === state && (!supersede || state.request === number)
      && sameRun() && !tab.view.webContents.isDestroyed();
    const done = state.queue.then(() => (current() ? step(tab, state, current, superseded) : undefined));
    state.queue = done.catch(() => {});
    return done;
  }

  // Lays the view out for the chat at the distances `page` reads, and hides what still shows.
  async function apply(tab, state, page, current) {
    const contents = tab.view.webContents;
    const { left, top, right, bottom } = page.insets;
    if (state.css?.top !== top) {
      const old = state.css;
      const cover = chatRequest(tab, 'cover');
      if (cover) {
        if (!(await cover)) throw new Error('Chat layout changed');
        state.css = { top, hosted: true };
      } else {
        state.css = { key: await contents.insertCSS(immersiveCss(top)), top };
        if (old) await contents.removeInsertedCSS(old.key);
      }
    }
    if (!current()) return false;
    // The viewer stretches the capped JPEG independently on each axis. Its
    // bounds are already in DIPs and can change without a new Linux layout.
    const bounds = state.css.hosted && page.width > 0 && page.height > 0 ? tab.view.getBounds() : null;
    const x = bounds?.width ? bounds.width / page.width : contents.getZoomFactor();
    const y = bounds?.height ? bounds.height / page.height : contents.getZoomFactor();
    const dips = (pixels, scale) => Math.max(0, Math.round(pixels * scale));
    const insets = { left: dips(left, x), top: dips(top, y), right: dips(right, x), bottom: dips(bottom, y) };
    const immersive = tab.immersive || {};
    if (state.css.hosted && JSON.stringify(insets) === JSON.stringify(immersive.insets)) return true;
    immersive.insets = insets;
    tab.immersive = immersive;
    layout();
    return true;
  }

  // Undoes what the app did to the page and its view; VS Code's own layout is left as it is.
  async function uncover(tab, state) {
    const { css } = state;
    state.css = null;
    if (css?.hosted) await chatRequest(tab, 'uncover')?.catch(() => {});
    else if (css) await Promise.resolve(tab.view.webContents.removeInsertedCSS(css.key)).catch(() => {});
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

  // Beside another tab's chat, a tab hides its own, and has it back afterwards if it was open.
  async function sideChat(tab, state, current, fromWatcher = false) {
    const hidden = roleOf(tab) === 'code';
    if (!canEnter(tab) || (!hidden && !state.side)) return;
    const view = await secondaryView(() => tab.view.webContents.executeJavaScript(SECONDARY_VIEW_SCRIPT));
    if (!current()) return;
    if (fromWatcher && (view === 'hidden' || (Date.now() >= state.startingUntil && !AGENT_CHAT_VIEWS.includes(view)))) return;
    state.side = true;
    // With or without its chat, Review is another layout, which the tab enters again.
    if (state.review === 'shown') state.review = 'maybe';
    if (!(await callHelper(tab.id, '/side-chat', { hidden, open: view !== 'hidden' }))) {
      state.stopOwnChat?.();
      return;
    }
    if (hidden) {
      if (current() && !state.stopOwnChat) void hideOwnChat(tab, state).catch(() => {});
      return;
    }
    state.side = false;
    // It was not put there while it was hidden, on a new port.
    await showAgentChat(tab);
  }

  async function enterStep(tab, state, current, superseded, { ready, quiet }) {
    await review.leave(tab, state);
    if (!current() || tab.immersive || !canEnter(tab)) return;
    // A later request must not wait for this.
    await Promise.race([ready, superseded]);
    if (!current()) return;
    await sideChat(tab, state, current);
    if (!current()) return;
    const contents = tab.view.webContents;
    const run = (action) => chatRequest(tab, action) ?? contents.executeJavaScript(hostedChatScripts[action]);
    let banner = false;
    try {
      const agent = tabAgent(tab);
      const showChat = () => agent && callHelper(tab.id, '/show-chat', { agent });
      if (!(await ensureAgentChat(() => run('view'), current, showChat))) return;
      // Already hidden by a request this one replaced: the width read then stands.
      const sidebar = state.maximized ? state.sidebar : (await run('widths'))?.sidebar ?? null;
      if (!current()) return;
      state.maximized = true;
      state.sidebar = sidebar;
      if (!(await callHelper(tab.id, '/chat-layout', { maximized: true, sidebar }))) throw new Error('not maximized');
      const page = await firstAnswer(() => run('state'), (now) => Boolean(now && (now.maximized || now.banner)), { attempts: 30, interval: 100 });
      if (!current()) return;
      // In Restricted Mode the banner carries the way to trust the folder.
      banner = Boolean(page?.banner);
      if (!page || banner) throw new Error('cannot cover the workbench');
      if (!(await apply(tab, state, page, current))) return;
      changed();
      uncoverStart(state);
      watch(tab, state, page);
    } catch {
      if (!current()) return;
      // Trusting the folder ends Restricted Mode, and the tab then follows the choice.
      state.aside = !banner;
      await leaveStep(tab, state);
      uncoverStart(state);
      if (!quiet && inFront(tab)) messageBox({ type: 'warning', message: t('Could not show the chat on its own. The full workbench is shown.') });
      notAlone(tab);
    }
  }

  async function enterReviewStep(tab, state, current, superseded, { ready, quiet }) {
    await leaveStep(tab, state);
    if (!current() || !canEnter(tab)) return;
    await Promise.race([ready, superseded]);
    if (!current()) return;
    await sideChat(tab, state, current);
    if (current()) await review.enter(tab, state, current, { quiet, beside: roleOf(tab) === 'code' });
  }

  // For Review, only Chat is left: Review's own layout stays until the tab enters it again.
  async function codeStep(tab, state, current, superseded, { ready }) {
    if (viewOf(tab) !== 'review') await review.leave(tab, state);
    if (current()) await leaveStep(tab, state);
    // What the tab starts with may show the chat.
    if (roleOf(tab) === 'code') await Promise.race([ready, superseded]);
    if (current()) await sideChat(tab, state, current);
  }

  // VS Code has started again, maybe with the layout an immersive chat or Review left.
  async function resumeStep(tab, state) {
    // Only the extension host restarted.
    if (tab.immersive) return;
    // A hosted page outlives its viewer, including any style left by Chat.
    await chatRequest(tab, 'uncover');
    const { sidebar } = await callHelper(tab.id, '/chat-layout', { maximized: false, leftover: true, beside: roleOf(tab) === 'code' }, { result: true }) || {};
    // The page fits the shared width by itself once the editor shows.
    if (sidebar) suggestWidths({ sidebar });
    if (viewOf(tab) !== 'review') await review.leave(tab, state);
  }

  // Follows the page while the chat is immersive. VS Code leaves its maximized state by itself
  // when something shows the editor, for one.
  async function watch(tab, state, seen) {
    const started = Date.now();
    const sameRun = runCheck(tab);
    const immersive = tab.immersive;
    const current = () => tab.immersive === immersive && states.get(tab) === state;
    while (current()) {
      // Waiting for a layout event inside a remote call would hit the SSH timeout.
      let page;
      if (state.css?.hosted) {
        await sleep(500);
        if (!current() || !state.css) return;
        if (!inView(tab)) continue;
        page = await chatRequest(tab, 'state')?.catch(() => null);
      } else {
        page = await tab.view.webContents.executeJavaScript(watchScript(seen)).catch(() => null);
      }
      if (!current()) return;
      if (!page) {
        if (state.css?.hosted) {
          await leaveStep(tab, state);
          return;
        }
        if (forget(tab)) changed();
        return;
      }
      if (!page.maximized || page.banner) {
        state.aside = !page.banner;
        const active = activation;
        const requested = state.request;
        const activeCustomEditor = () => callHelper(tab.id, '/active-custom-editor', {}, { result: true });
        const linked = state.aside && inFront(tab)
          && openedChatFile(tab.view.webContents, Math.max(started, active.since), activeCustomEditor).catch(() => null);
        // The restore does nothing more to the workbench, but the helper must stop keeping it.
        await leaveStep(tab, state);
        const unchanged = () => active === activation && inFront(tab) && states.get(tab) === state
          && requested === state.request && sameRun() && !tab.view.webContents.isDestroyed();
        const link = await linked;
        if (link && unchanged() && await showBeside(tab, state, link, unchanged)) return;
        // With modal editors disabled, opening Codex Settings also restores the workbench.
        const settings = state.aside && page.codexSettings && inView(tab);
        const code = (link || settings) && unchanged() && chosen() === 'chat';
        if (states.get(tab) === state && requested === state.request) notAlone(tab);
        if (code) await choose('code').catch(() => {});
        return;
      }
      seen = page;
      await apply(tab, state, page, current).catch(() => {});
    }
  }

  // Moves the file a link opened in the chat's VS Code to the worktree's, and puts the chat alone
  // again. False when it stays: there is no worktree's tab for it, or no file to move.
  async function showBeside(tab, state, link, unchanged) {
    if (!pair.folder() || pair.code()?.server === 'error') return false;
    const file = await callHelper(tab.id, '/take-file', {}, { result: true });
    if (!file || !unchanged()) return false;
    state.aside = false;
    void (chosen() === 'chat' ? choose('code') : take(tab, { quiet: true })).catch(() => {});
    const code = pair.code();
    if (code) files.set(code, { file: { ...file, relative: link.relative }, from: tab });
    if (code && helpers.has(code.id)) openLinked(code);
    return true;
  }

  // Opens the file in the worktree's tab once that has taken its view, or else where it was. That tab
  // may show whole by then: the file has left the chat's tab, so it opens all the same.
  function openLinked(code) {
    const { file, from } = files.get(code) ?? {};
    files.delete(code);
    if (!file) return;
    const open = (tab) => request(tab, () => callHelper(tab.id, '/open-file', tab === from ? { ...file, relative: false } : file), { supersede: false });
    void open(code).then((opened) => (opened ? undefined : open(from))).catch(() => {});
  }

  // The page is gone or going: nothing to undo in it. Returns whether the tab was immersive.
  function forget(tab) {
    const state = states.get(tab);
    if (state) {
      state.supersede();
      uncoverStart(state);
      state.stopOwnChat?.();
      states.delete(tab);
    }
    if (!tab.immersive) return false;
    tab.immersive = null;
    layout();
    return true;
  }

  const enterReview = (tab, { quiet = false } = {}) => {
    const { ready } = stateOf(tab);
    return request(tab, (...args) => enterReviewStep(...args, { ready, quiet }));
  };
  // Has the tab take its view. Review opens its diffs in a tab in front only.
  const take = (tab, { quiet = false } = {}) => {
    const { ready } = stateOf(tab);
    const view = viewOf(tab);
    if (view === 'review' && inFront(tab)) return enterReview(tab, { quiet });
    return request(tab, (...args) => (view === 'chat' ? enterStep : codeStep)(...args, { ready, quiet }));
  };
  const resume = (tab) => request(tab, resumeStep, { supersede: false });

  // The helper extension of a tab has registered. VS Code's leftover layout is undone, `start`
  // shows what the tab starts with, and the tab then takes the choice. The editor stays until
  // `start` resolves or calls its argument: the chat is sized by dragging the sash beside it, and
  // a conversation being opened may switch the agent.
  async function follow(tab, start) {
    await followChoice(tab, start);
    openLinked(tab);
  }

  async function hideOwnChat(tab, state) {
    const contents = tab.view.webContents;
    const stop = () => {
      state.stopOwnChat = null;
      if (!contents.isDestroyed()) void contents.executeJavaScript('window.worktabsStopOwnChat?.()').catch(() => {});
    };
    state.stopOwnChat = stop;
    const beside = () => state.stopOwnChat === stop && roleOf(tab) === 'code' && canEnter(tab);
    try {
      while (beside() && await contents.executeJavaScript(chatStaysScript(Math.max(0, state.startingUntil - Date.now())))) {
        if (beside()) await request(tab, (tab, state, current) => sideChat(tab, state, () => current() && beside(), true), { supersede: false });
      }
    } finally {
      if (state.stopOwnChat === stop) state.stopOwnChat = null;
    }
  }

  async function followChoice(tab, start) {
    const state = stateOf(tab);
    const asked = state.request;
    const current = () => states.get(tab) === state;
    // It starts without its chat then (main.js).
    if (roleOf(tab) === 'code') {
      state.side = true;
      state.startingUntil = Date.now() + OWN_CHAT_MS;
    }
    state.ready = resume(tab).catch(() => {}).then(() => new Promise((sized) => {
      if (!current()) return sized(undefined);
      Promise.resolve().then(() => start(() => sized(undefined))).then(sized, sized);
    }));
    await state.ready;
    await seedWidths(tab);
    // A press meanwhile has taken care of the tab.
    if (!current() || state.request !== asked) return;
    const view = viewOf(tab);
    if (view === 'chat' ? !state.aside : roleOf(tab) === 'code' || (view === 'review' && inFront(tab) && state.review !== 'shown')) {
      await take(tab, { quiet: true });
    }
  }

  // These tabs share the window, or no longer do: each takes its view again.
  function paired(list) {
    for (const tab of list) {
      const state = stateOf(tab);
      if (roleOf(tab) !== 'code') state.stopOwnChat?.();
      if (roleOf(tab) === 'chat') state.aside = false;
      if (viewOf(tab) !== 'chat') uncoverStart(state);
      if (canEnter(tab) && !state.aside) void take(tab, { quiet: true }).catch(() => {});
    }
  }

  // Chat, Review or Code pressed: every tab follows, the hidden ones now, so that switching tabs
  // shows no change of view.
  // Resolves as soon as another press replaces this one: a button takes no press while its last one
  // is pending, so a quick Code, Review, Code would end in Review.
  let choice = 0;
  let replace = () => {};
  function choose(view) {
    const press = ++choice;
    replace();
    const replaced = new Promise((resolve) => { replace = () => resolve(undefined); });
    const resize = switchWidth(view);
    keep(view);
    if (view !== 'chat') resize();
    let front;
    const done = [...tabs.values()].map((tab) => {
      const state = stateOf(tab);
      state.aside = false;
      if (viewOf(tab) !== 'chat') uncoverStart(state);
      const taken = take(tab);
      if (inFront(tab)) front = taken;
      return taken;
    });
    changed();
    if (view !== 'chat') return Promise.race([Promise.all(done).then(() => {}), replaced]);
    // VS Code saves panel sizes when it maximizes chat, and narrowing earlier can shrink them. So
    // the tabs that answer in time go first. The others still follow, later.
    const settled = within(Promise.allSettled([front]), FRONT_LIMIT_MS)
      .then(() => within(Promise.allSettled(done), HIDDEN_LIMIT_MS))
      .then(() => { if (press === choice) resize(); });
    return Promise.race([settled, replaced]);
  }

  // Whether the person has every change of the tab in view: they may have closed the diffs or opened
  // a file over them. They may also leave while VS Code answers, and it cannot tell.
  async function watching(tab) {
    const inReview = () => inView(tab) && chosen() === 'review' && states.get(tab)?.review === 'shown';
    return inReview() && (await callHelper(tab.id, '/review-in-view', {}, { result: true })) === true && inReview();
  }

  // What TabLifecycle awaits before it takes the cover off a tab whose page has loaded, so that a
  // tab starting in Chat does not show the editor first. Null when there is nothing to wait for.
  function hold(tab) {
    if (viewOf(tab) !== 'chat' || tab.immersive || states.get(tab)?.aside) return null;
    const state = stateOf(tab);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        state.covers.delete(done);
        resolve(undefined);
      };
      const timer = setTimeout(done, coverLimit);
      state.covers.add(done);
      tab.view.webContents.executeJavaScript(blockedScript(coverLimit)).then((blocked) => { if (blocked) done(); }, () => {});
    });
  }

  return { canEnter, choose, paired, follow, hold, forget, activated, watching };
}

module.exports = { hostedChatScripts, chatStaysScript, COVER_LIMIT_MS, PAGE_STATE_SCRIPT, blockedScript, createImmersiveChat, immersiveCss, watchScript };
