// The window's views (the side bar, the tabs, the page shown without tabs, the dialogs) laid out
// side by side, the side bar's width as its edge is dragged, and the window's place and size kept
// in window.json for the next start. The window, its views and the displays are injected.
const fs = require('fs');
const { chatWidth } = require('../conversations/secondary-sidebar');
const { VIEWS } = require('../views');
const { isHomePage } = require('./harness-view');
const { DEFAULT_WIDTH, fitSidebarWidth, savedSidebarWidth, sidebarLimits } = require('./sidebar-width');

const DEFAULT_WINDOW_SIZE = { width: 1500, height: 950 };
// The header page uses the same height for its navigation row and native controls.
const HEADER_HEIGHT = 36;
// The divider between two tabs lies over their border: its line is DIVIDER_LINE from its left edge
// (divider.html).
const DIVIDER_WIDTH = 6;
const DIVIDER_LINE = 2;

function overlayColors(theme, dark) {
  const isDark = theme ? theme.scheme === 'dark' : dark;
  return { color: '#00000000', symbolColor: isDark ? '#e6e6e6' : '#333333' };
}

/** @returns {import('electron').BaseWindowConstructorOptions} */
function titleBarOptions(platform, theme, dark) {
  if (platform === 'darwin') return { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 11 } };
  return { titleBarStyle: 'hidden', titleBarOverlay: { height: HEADER_HEIGHT, ...overlayColors(theme, dark) } };
}

// When a display is added, removed or rescaled, the window lays out again at once, and again
// after these many milliseconds: Windows moves and rescales the window a moment after the display
// changes.
const DISPLAY_SETTLE_DELAYS = [250, 1500];
const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];

// The window's bounds in its normal (not maximized) state, and whether it was maximized, as of
// the last close or move (Electron works in DIPs, so this holds across displays of different
// scaling). The position is dropped when no display shows enough of the window any more (a
// monitor was unplugged, say): it then opens centered. The size is kept within the display.
// With them, the width the side bar was dragged to. `screen`: Electron's.
// GNOME on Wayland maximizes a new window that covers over 80% of the work area by itself, and
// Electron 45 then stops drawing the views for good. On Linux such a window opens maximized by the
// app instead, which draws.
function restoredWindowState(saved, screen, platform = process.platform) {
  const valid = saved && ['x', 'y', 'width', 'height'].every((key) => Number.isInteger(saved[key])) && saved.width > 0 && saved.height > 0;
  const wanted = valid ? saved : DEFAULT_WINDOW_SIZE;
  // The display the window overlaps most, when it shows enough of the window to grab.
  let shown = null;
  if (valid) {
    const display = screen.getDisplayMatching({ x: saved.x, y: saved.y, width: saved.width, height: saved.height });
    const area = display.workArea;
    const overlapX = Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x);
    const overlapY = Math.min(saved.y + saved.height, area.y + area.height) - Math.max(saved.y, area.y);
    if (overlapX >= 100 && overlapY >= 50) shown = display;
  }
  const area = (shown || screen.getPrimaryDisplay()).workArea;
  const size = { width: Math.min(wanted.width, area.width), height: Math.min(wanted.height, area.height) };
  return {
    bounds: shown ? { x: saved.x, y: saved.y, ...size } : size,
    maximized: Boolean(valid && saved.maximized)
      || (platform === 'linux' && size.width * size.height >= 0.8 * area.width * area.height),
    sidebarWidth: savedSidebarWidth(saved?.sidebarWidth),
  };
}

// `views()`: { win, sidebar, dialogView, harnessView, githubView, divider }, once the window is made.
// `pair()`: the tabs that share the window (tab-pair.js), or null. `panelWidths`: createPanelWidths().
function createWindowLayout({ file, screen, views, tabs, pair = () => null, panelWidths, view = () => 'code', header = () => ({ mode: 'code', open: false, empty: null, startup: null, reveal: null }),
  log = (line) => console.error(line) }) {
  // Whether the window was maximized the last time it was saved; a minimized window cannot tell.
  let maximized = false;
  // The width the side bar's edge was dragged to, or null for the default one, which a double
  // click on the edge goes back to.
  let sidebarWidth = null;
  // While the side bar's edge is dragged: the width it is dragged to.
  let drag = null;
  // The same for the divider between two tabs: the chat's width.
  let chatDrag = null;

  const widths = {};
  const slot = (chosen) => `${chosen}Width`;
  // Review takes Code's width until the person has set one there.
  const preferredWidth = (chosen) => widths[slot(chosen)] ?? (chosen === 'review' ? widths.codeWidth : undefined);
  let observedWidth;
  let openingSize;

  function fitWidth(bounds, wanted) {
    const area = bounds.x === undefined ? screen.getPrimaryDisplay().workArea : screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(wanted, area.width);
    if (bounds.x === undefined) return { ...bounds, width };
    const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
    return { ...bounds, x, width };
  }

  function normal(win) {
    return !win.isMinimized() && !win.isMaximized() && !win.isFullScreen() && !win.isSnapped?.();
  }

  // Where the window opens, from window.json (the default size, centered, on the first start).
  function restore() {
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // First start.
    }
    const restored = restoredWindowState(saved, screen);
    maximized = restored.maximized;
    sidebarWidth = restored.sidebarWidth;
    for (const key of VIEWS.map(slot)) {
      const width = saved?.[key];
      if (Number.isSafeInteger(width) && width > 0) widths[key] = width;
    }
    const preferred = preferredWidth(view());
    if (preferred) {
      restored.bounds = fitWidth(restored.bounds, preferred);
      openingSize = { width: restored.bounds.width, height: restored.bounds.height };
    }
    observedWidth = restored.bounds.width;
    return restored;
  }

  function measure(win) {
    const bounds = win.getNormalBounds();
    if (normal(win) && bounds.width !== observedWidth) {
      const key = slot(view());
      const preferred = preferredWidth(view());
      // A display resize can clamp the frame before the delayed save runs.
      if (observedWidth !== undefined && (!preferred || bounds.width !== fitWidth(bounds, preferred).width)) {
        widths[key] = bounds.width;
      }
      observedWidth = bounds.width;
    }
    return bounds;
  }

  // On fractional scales Windows can round the frame outwards by a DIP at
  // either edge. Feeding that extra height back on each switch grows the window.
  function applyBounds(win, next) {
    win.setBounds(next);
    const actual = win.getNormalBounds();
    const dw = actual.width - next.width;
    const dh = actual.height - next.height;
    if ((dw || dh) && Math.abs(dw) <= 2 && Math.abs(dh) <= 2) {
      win.setBounds({ ...next, width: Math.max(1, next.width - dw), height: Math.max(1, next.height - dh) });
    }
    observedWidth = win.getNormalBounds().width;
  }

  function switchWidth(chosen) {
    const { win } = views();
    if (!win || win.isDestroyed()) return () => {};
    const bounds = measure(win);
    const free = normal(win);
    if (free) {
      widths.chatWidth ??= bounds.width;
      widths.codeWidth ??= bounds.width;
    }
    return () => {
      if (!free || win.isDestroyed() || !normal(win)) return;
      const current = measure(win);
      const next = fitWidth(current, preferredWidth(chosen));
      if (next.width === current.width) return;
      applyBounds(win, next);
      layout();
    };
  }

  // Writes window.json. A failed write is logged, not thrown.
  function save() {
    const { win } = views();
    if (!win || win.isDestroyed()) return;
    if (!win.isMinimized()) maximized = win.isMaximized();
    const { x, y, width, height } = measure(win);
    const state = { x, y, width, height, maximized, ...widths, ...(sidebarWidth === null ? {} : { sidebarWidth }) };
    try {
      fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      log(`Could not save the window layout: ${error.message}`);
    }
  }

  function shownWidth(windowWidth) {
    return fitSidebarWidth(drag ?? sidebarWidth ?? DEFAULT_WIDTH, windowWidth);
  }

  let content;
  // The chat's part of the content while two tabs share it, else null.
  let split = null;
  let lastWidth;
  function layout(force = false) {
    const { win, sidebar, dialogView, harnessView, githubView, divider } = views();
    if (!win || win.isDestroyed()) return;
    const { width, height } = win.getContentBounds();
    const state = header();
    const { open, empty, startup, reveal } = state;
    const home = isHomePage(state);
    if (home) drag = null;
    const side = shownWidth(width);
    const top = Math.min(height, HEADER_HEIGHT);
    // Below 520 DIPs the strip puts the controls on their own row (startup.css).
    const strip = width - side < 520 ? 68 : 44;
    const y = Math.min(height, top + (reveal && !startup ? strip : 0));
    content = { x: side, y, width: Math.max(0, width - side), height: height - y };
    sidebar.setVisible(!home);
    // While its edge is dragged, the side bar covers the workbench: see startResize.
    sidebar.setBounds({ x: 0, y: top, width: drag === null ? side : width, height: height - top });
    // Collapse to the header only when the workbench needs the space.
    harnessView?.setBounds({ x: 0, y: 0, width, height: open || empty || startup ? height : y });
    // The GitHub toolbar occupies a second header row, outside the remote page.
    if (githubView) {
      const y = Math.min(height, HEADER_HEIGHT * 2);
      githubView.setBounds({ ...content, y, height: height - y });
    }
    if (harnessView && (force === true || side !== lastWidth)) {
      lastWidth = side;
      harnessView.webContents.send('header:width', side);
    }
    const both = pair();
    if (!both) chatDrag = null;
    split = both && chatWidth({ shared: content.width, wanted: chatDrag ?? sharedChatWidth(both) });
    // The hidden tabs follow once the drag ends: each is a VS Code to lay out again.
    for (const tab of tabs.values()) if (drag === null || tab.view.getVisible()) tab.view.setBounds(tabBounds(tab, both));
    divider?.setVisible(Boolean(both) && !open);
    // It covers the tabs while it is dragged, as the side bar does.
    if (both) divider?.setBounds(chatDrag === null ? { ...content, x: content.x + split - DIVIDER_LINE, width: DIVIDER_WIDTH } : content);
    dialogView?.setBounds({ x: 0, y: 0, width, height });
  }

  // An immersive chat (immersive-chat.js) makes its view larger than its place: the header, the
  // side bar and the tab beside it are in front, and the window clips the rest.
  function tabBounds(tab, both) {
    const place = placeOf(tab, both);
    if (!tab.immersive) return place;
    const { left, top, right, bottom } = tab.immersive.insets;
    return { x: place.x - left, y: place.y - top, width: place.width + left + right, height: place.height + top + bottom };
  }

  function placeOf(tab, both) {
    if (tab === both?.chat) return { ...content, width: split };
    if (tab === both?.code) return { ...content, x: content.x + split, width: content.width - split };
    return content;
  }

  // The panel widths are in the page's pixels, which its zoom makes larger or smaller than DIPs.
  const zoomOf = ({ chat }) => chat.view.webContents.getZoomFactor();
  function sharedChatWidth(both) {
    const width = panelWidths.get('chat');
    return width === null ? null : Math.round(width * zoomOf(both));
  }

  // The divider between two tabs drags as the side bar's edge does. Resolves null once no two tabs
  // share the window.
  function startSplit() {
    layout();
    if (split === null) return null;
    chatDrag = split;
    layout();
    const limit = (wanted) => chatWidth({ shared: content.width, wanted });
    return { width: split, min: limit(0), max: limit(Infinity) };
  }

  function resizeSplit(width) {
    if (chatDrag === null || !Number.isFinite(width)) return;
    chatDrag = width;
    layout();
  }

  // `width` is null when the divider was only clicked. The width is the one all chats share.
  function endSplit(width) {
    const both = pair();
    if (chatDrag !== null && both && Number.isFinite(width)) {
      panelWidths.remember({ chat: Math.round(chatWidth({ shared: content.width, wanted: width }) / zoomOf(both)) });
    }
    chatDrag = null;
    layout();
  }

  // The side bar's right edge drags (sidebar.js). The side bar and the tabs are separate views,
  // so the mouse, once it goes past the edge onto a tab, may move on that tab's page instead.
  // While the edge is dragged, the side bar covers the whole workbench: its page takes the mouse
  // wherever it goes, and draws itself at the width dragged to, transparent beyond it. The tab in
  // front follows as the width changes, as it does when the window is resized.
  function startResize() {
    const { width } = views().win.getContentBounds();
    drag = shownWidth(width);
    layout();
    return { width: drag, ...sidebarLimits(width) };
  }

  function resize(width) {
    if (drag === null || !Number.isFinite(width)) return;
    drag = width;
    layout();
  }

  // `width` is null when the edge was only clicked: the width stays as it was. Dragged back to
  // the default width, the side bar keeps no width of its own again. Resolves the width it now
  // shows at.
  function endResize(width) {
    const { win } = views();
    if (!win) return null;
    const windowWidth = win.getContentBounds().width;
    if (drag === null) return shownWidth(windowWidth);
    if (Number.isFinite(width)) {
      const fitted = fitSidebarWidth(width, windowWidth);
      sidebarWidth = fitted === fitSidebarWidth(DEFAULT_WIDTH, windowWidth) ? null : fitted;
    }
    drag = null;
    layout();
    save();
    return shownWidth(windowWidth);
  }

  // A double click on the edge. Resolves the width the side bar now shows at.
  function resetWidth() {
    sidebarWidth = null;
    layout();
    save();
    return shownWidth(views().win.getContentBounds().width);
  }

  // Lays the views out again whenever the window's content may have changed size. The window's
  // `resize` alone is not enough on Windows: it is not always emitted (electron/electron#44521).
  // When a display is plugged in or out, or its scale changes, the views would keep the size they
  // had at the old scale (a wide margin beside the tab) until the window was resized by hand. The
  // content view's `bounds-changed` comes once its new size is laid out, and the display events,
  // with passes a moment later, catch the window that moves and rescales after them. `timers`:
  // setTimeout and clearTimeout, for the tests. Returns a function that stops the display events.
  function follow({ setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout } = {}) {
    const { win } = views();
    /** @type {ReturnType<typeof setTimeout>[]} */
    let pending = [];
    if (openingSize && normal(win)) {
      const bounds = win.getNormalBounds();
      if (bounds.width !== openingSize.width || bounds.height !== openingSize.height) applyBounds(win, { ...bounds, ...openingSize });
    }
    const fitDisplay = () => {
      if (win.isDestroyed()) return;
      if (observedWidth !== undefined && normal(win)) {
        const bounds = win.getNormalBounds();
        const next = fitWidth(bounds, bounds.width);
        if (next.width !== bounds.width || next.x !== bounds.x) applyBounds(win, next);
      }
      layout();
    };
    const settle = () => {
      pending.forEach((timer) => cancel(timer));
      layout();
      pending = DISPLAY_SETTLE_DELAYS.map((delay) => later(fitDisplay, delay));
    };
    win.on('resize', layout);
    win.contentView.on('bounds-changed', layout);
    for (const event of DISPLAY_EVENTS) screen.on(event, settle);
    return () => {
      pending.forEach((timer) => cancel(timer));
      pending = [];
      for (const event of DISPLAY_EVENTS) screen.removeListener(event, settle);
    };
  }

  // For the development control port.
  function snapshot() {
    const { win } = views();
    return { sidebarWidth, defaultWidth: fitSidebarWidth(DEFAULT_WIDTH, win.getContentBounds().width), dragging: drag !== null };
  }

  return { restore, save, switchWidth, layout, contentBounds: () => content, follow, startResize, resize, endResize, resetWidth,
    startSplit, resizeSplit, endSplit, snapshot };
}

module.exports = { HEADER_HEIGHT, titleBarOptions, overlayColors, DEFAULT_WINDOW_SIZE, DISPLAY_SETTLE_DELAYS, createWindowLayout, restoredWindowState };
