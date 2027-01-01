// A tab's layout in Review: the chat, Source Control and the diffs of the changed files. The
// helper extension does it and keeps what Code showed; immersive-chat.js runs these steps in the
// tab's queue and keeps `state.review`: 'shown', 'none' (nothing to undo), or 'maybe' (VS Code
// may have come back with the layout Review left).
const { t } = require('../i18n');
const { ensureAgentChat } = require('./secondary-sidebar');

// Run in a tab's page: the view the side bar shows (null while closed) and whether the panel does.
const REVIEW_STATE_SCRIPT = `(() => {
  const side = document.querySelector('.monaco-workbench .part.sidebar');
  const view = side?.checkVisibility() ? [...side.querySelectorAll('.composite')].find((each) => each.id && each.checkVisibility()) : null;
  return { sidebar: view?.id ?? null, panel: Boolean(document.querySelector('.monaco-workbench .part.panel')?.checkVisibility()) };
})()`;

// Run in a tab's page: resolves once an open diff has the focus. The diff editor takes it when its
// contents have loaded, after the helper has answered, and would take the person's typing from the
// chat.
const DIFFS_FOCUSED_SCRIPT = `new Promise((resolve) => {
  const end = Date.now() + 1500;
  const check = () => {
    if (document.activeElement?.closest('.multiDiffEntry')?.checkVisibility() || Date.now() > end) resolve(true);
    else setTimeout(check, 50);
  };
  check();
})`;

// `count`: createReviewCount().
function createReviewView({ callHelper, tabAgent, messageBox, inFront, inView, count }) {
  // `beside`: the tab shows its code beside another tab's chat (tab-pair.js), which keeps the focus.
  async function enter(tab, state, current, { quiet, beside }) {
    const run = (script) => tab.view.webContents.executeJavaScript(script);
    try {
      const agent = tabAgent(tab);
      const showChat = () => callHelper(tab.id, '/show-chat', { agent });
      if (!beside && agent && !(await ensureAgentChat(run, current, showChat))) return;
      const layout = await run(REVIEW_STATE_SCRIPT);
      if (!current()) return;
      const reviewed = count.read(tab);
      // A request that replaces this one has to undo it, however far it got.
      state.review = 'maybe';
      const answer = await callHelper(tab.id, '/review-layout', { shown: true, ...layout }, { result: true });
      if (!answer) throw new Error('no review layout');
      state.review = 'shown';
      if (!current()) return;
      // Changes whose diffs did not open, or opened out of view, keep their number, which also has the
      // next activation open them.
      const counted = reviewed(() => Boolean(answer.diffs) && inView(tab));
      if (answer.diffs && !beside && agent) await run(DIFFS_FOCUSED_SCRIPT);
      if (current() && !beside && agent) await callHelper(tab.id, '/focus-chat');
      await counted;
    } catch {
      if (!current()) return;
      state.review = 'maybe';
      if (!quiet && inFront(tab)) messageBox({ type: 'warning', message: t('Could not show the changes. Try again once VS Code has finished loading.') });
    }
  }

  async function leave(tab, state) {
    if (state.review === 'none') return;
    state.review = 'maybe';
    if (await callHelper(tab.id, '/review-layout', { shown: false })) state.review = 'none';
  }

  return { enter, leave };
}

module.exports = { DIFFS_FOCUSED_SCRIPT, REVIEW_STATE_SCRIPT, createReviewView };
