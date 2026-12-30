// The view in the secondary side bar of a tab's VS Code. VS Code 1.139 shows that
// side bar by default (workbench.secondarySideBar.defaultVisibility is visibleInWorkspace), with
// its own chat first (workbench.panel.chat), which chat.disableAIFeatures leaves empty. The Claude
// Code chat is only an icon at its top until it is clicked, and until then the Claude Code
// extension does not build it: the conversation it held does not come back, nor does its claude
// start, so the app's side bar has no row for it. VS Code Web keeps which view it showed per
// origin (port), so this happens on every new port: a tab opened for the first time (a new
// worktree's), or one whose port was taken.

const { PROVIDERS } = require('../agents/providers');
const { sleep } = require('../util');

// The agents' chat views, by the id VS Code gives each.
const AGENT_CHAT_VIEWS = Object.values(PROVIDERS).flatMap(({ chat }) => (chat.view ? [chat.view] : []));
// VS Code's own chat, the view the secondary side bar shows first.
const BUILT_IN_CHAT = 'workbench.panel.chat';

// Run in a tab's page: the id of the view container the secondary side bar shows, 'hidden' when
// that side bar is closed, or null while the page cannot tell yet (the workbench or the view is
// still being built). VS Code puts each view container it has opened there in an element of its
// own with the container's id (its title is a .composite too, without one), and hides all but
// the one shown.
const SECONDARY_VIEW_SCRIPT = `(() => {
  const bar = document.querySelector('.monaco-workbench .part.auxiliarybar');
  if (!bar) return null;
  if (!bar.checkVisibility()) return 'hidden';
  const view = [...bar.querySelectorAll('.composite[id]')].find((element) => element.checkVisibility());
  return view ? view.id : null;
})()`;

// The first answer of `read` that `told` takes, reading again every `interval` while the page
// cannot tell (an answer `told` does not take, or a read that fails). Resolves null when none of
// the `attempts` could tell.
async function firstAnswer(read, told, { attempts = 10, interval = 500 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const answer = await Promise.resolve().then(read).catch(() => null);
    if (told(answer)) return answer;
    if (attempt >= attempts) return null;
    await sleep(interval);
  }
}

// What the secondary side bar shows, from `read` (SECONDARY_VIEW_SCRIPT in the page; null, or
// failing, when it cannot tell). The helper extension says it is up once VS Code has restored its
// views (onStartupFinished comes after that), so the first read tells; while one cannot, it reads
// again for a few seconds. Resolves null when none could tell.
function secondaryView(read, options) {
  return firstAnswer(read, (view) => typeof view === 'string', options);
}

// ---- The chat's width ----------------------------------------------------------------------
//
// VS Code shows the secondary side bar at its own width on a new port (300 pixels), narrow for
// the chat. Until a chat width is known (panel-widths.js), a tab's chat takes a third of the width
// it shares with the editor.

// The chat's part of the width it shares with the editor: the editor gets twice as much.
const CHAT_SHARE = 1 / 3;
// The chat stays as wide as VS Code's default at least, and leaves the editor room for code.
const MIN_CHAT_WIDTH = 300;
const MIN_EDITOR_WIDTH = 400;
// The Settings modal is an editor part too.
const EDITOR_PART = '.monaco-workbench .part.editor:not([class*="modal-editor"])';

// Run in a tab's page: { chat, shared }, the width of the secondary side bar and the width it
// shares with the editor (the two together), or null when that side bar or the editor is not
// shown (closed, being built, or the side bar maximized over the editor). In CSS pixels, as VS
// Code keeps the side bar's width: a pixel width it keeps whatever the size of the window.
const CHAT_WIDTH_SCRIPT = `(() => {
  const bar = document.querySelector('.monaco-workbench .part.auxiliarybar');
  const editor = document.querySelector('${EDITOR_PART}');
  if (!bar || !editor || !bar.checkVisibility() || !editor.checkVisibility()) return null;
  const chat = Math.round(bar.getBoundingClientRect().width);
  const shared = chat + Math.round(editor.getBoundingClientRect().width);
  return chat > 0 ? { chat, shared } : null;
})()`;

// Page function: drags the sash between the editor and a side bar, as the mouse would, so that the
// side bar is `width` wide, and returns { chat, shared } as CHAT_WIDTH_SCRIPT reads them after (VS
// Code keeps each part within its own limits), or null as it does. The extension API has no way to
// size a part, and VS Code keeps a width a drag leaves as it keeps one the person drags. A sash
// takes a mousedown on itself, then follows the mousemove and mouseup on its window (VS Code
// 1.139); an event of a script does not move the focus. The secondary side bar is on the editor's
// right, or on its left when the primary side bar is on the right.
const RESIZE_PANEL = `(width, part) => {
  const bar = document.querySelector('.monaco-workbench .part.' + part);
  const editor = document.querySelector('${EDITOR_PART}');
  if (!bar || !editor || !bar.checkVisibility() || !editor.checkVisibility()) return null;
  const barBox = bar.getBoundingClientRect();
  const right = barBox.left >= editor.getBoundingClientRect().left;
  const edge = right ? barBox.left : barBox.right;
  const sash = [...document.querySelectorAll('.monaco-workbench .monaco-sash.vertical')].find((element) => {
    const box = element.getBoundingClientRect();
    return Math.abs(box.left + box.width / 2 - edge) <= 2 && box.top < barBox.bottom && box.bottom > barBox.top;
  });
  if (!sash) return null;
  const box = sash.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = (Math.max(box.top, barBox.top) + Math.min(box.bottom, barBox.bottom)) / 2;
  const to = x + (right ? barBox.width - width : width - barBox.width);
  const mouse = (clientX, buttons) => ({ bubbles: true, cancelable: true, view: window, clientX, clientY: y, button: 0, buttons });
  sash.dispatchEvent(new MouseEvent('mousedown', mouse(x, 1)));
  window.dispatchEvent(new MouseEvent('mousemove', mouse(to, 1)));
  window.dispatchEvent(new MouseEvent('mouseup', mouse(to, 0)));
  // A hidden tab may not get its ResizeObserver calls before the next sash is looked for.
  window.worktabsChatLeft?.();
  return ${CHAT_WIDTH_SCRIPT};
}`;

// RESIZE_PANEL run in a tab's page. `part`: 'sidebar' sizes the primary side bar.
function resizeScript(width, part = 'auxiliarybar') {
  return `(${RESIZE_PANEL})(${JSON.stringify(width)}, ${JSON.stringify(part)})`;
}

// The width a chat takes of `shared` (CHAT_WIDTH_SCRIPT): `wanted`, or a third while none is known,
// within the bounds. A window too narrow for both bounds is shared as without them.
function chatWidth({ shared, wanted = null }) {
  const third = Math.round(shared * CHAT_SHARE);
  const max = shared - MIN_EDITOR_WIDTH;
  return max < MIN_CHAT_WIDTH ? third : Math.min(Math.max(wanted ?? third, MIN_CHAT_WIDTH), max);
}

// The agent chat in the secondary side bar, which `show` asks the helper extension for when it is
// closed or shows something else. Resolves false once `current` says the request is out of date.
async function ensureAgentChat(run, current, show) {
  const view = await secondaryView(() => run(SECONDARY_VIEW_SCRIPT));
  if (!current()) return false;
  if (!AGENT_CHAT_VIEWS.includes(view) && !(await show())) throw new Error('no chat');
  return current();
}

module.exports = {
  ensureAgentChat,
  AGENT_CHAT_VIEWS,
  BUILT_IN_CHAT,
  CHAT_WIDTH_SCRIPT,
  EDITOR_PART,
  MIN_CHAT_WIDTH,
  MIN_EDITOR_WIDTH,
  RESIZE_PANEL,
  SECONDARY_VIEW_SCRIPT,
  chatWidth,
  firstAnswer,
  resizeScript,
  secondaryView,
};
