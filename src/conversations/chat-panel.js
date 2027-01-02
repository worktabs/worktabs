// The agent chat in a tab's secondary side bar: showing it in place of VS Code's own chat, the
// first conversation of a worktree just added, and its first width (see "The chat's width" in
// secondary-sidebar.js). The tabs' pages, the helper extension and the shared widths are injected.
const { t } = require('../i18n');
const { providerOf } = require('../agents/providers');
const { chatOpened, startTaskConversation } = require('./first-conversation');
const { visibleAgentFrames } = require('./chat-frames');
const {
  BUILT_IN_CHAT,
  CHAT_WIDTH_SCRIPT,
  SECONDARY_VIEW_SCRIPT,
  chatWidth,
  firstAnswer,
  resizeScript,
  secondaryView,
} = require('./secondary-sidebar');
const { AGENTS } = require('../agents/agents');

// `panelWidths`: createPanelWidths(). `runCheck`: TabLifecycle.runCheck.
function createChatPanel({ tabs, runCheck, tabAgent, panelWidths, callHelper,
  messageBox, copy, chatRequest = (_tab, _action) => null, pause = (tab) => frameLoaded(tab.view.webContents, 1000),
  late = (ms = 1000) => new Promise((resolve) => setTimeout(resolve, ms, null)) }) {
  // Puts the agent chat in the tab's secondary side bar when VS Code shows its own chat there, as
  // it does on a new port, leaving the focus where it is. The helper extension does it; that
  // would open the side bar even when it is closed, so the app looks first. A side bar closed, or
  // showing another view, is as the person left it, and stays so. On a new port the tab opens for
  // the first time, and its chat is sized.
  async function showAgentChat(tab) {
    // A tab closed meanwhile has no page to read.
    let hosted;
    const read = () => {
      if (tabs.get(tab.id) !== tab) return 'closed';
      hosted = chatRequest(tab, 'view');
      return hosted ?? tab.view.webContents.executeJavaScript(SECONDARY_VIEW_SCRIPT);
    };
    if ((await secondaryView(read)) !== BUILT_IN_CHAT) return;
    const agent = tabAgent(tab);
    if (!agent) return;
    await callHelper(tab.id, '/show-chat', { agent });
    // Only a local workbench has a sash we can drag from this page.
    if (!hosted) await fitChat(tab);
  }

  // The first agent conversation of a worktree just added from the side bar, with the prompt of
  // its task in the input if it has one (the helper extension shows the chat for it). A new
  // worktree opens for the first time, so its chat is sized as well, as soon as it shows:
  // `sized` is called then, without waiting for the task, which may take a while.
  async function startFirstConversation(tab, prompt, assignment = null, sized = () => {}) {
    const agent = assignment?.provider || tabAgent(tab);
    if (!agent) {
      if (prompt && !assignment) {
        const answer = await messageBox({ type: 'warning', message: t('No enabled agent is available in this tab.'), detail: prompt,
          buttons: [t('Close'), t('Copy task')], defaultId: 0, cancelId: 0 });
        if (answer.response === 1) copy(prompt);
      }
      return false;
    }
    const { chat } = providerOf(agent);
    const sameRun = runCheck(tab);
    const current = () => (!assignment || assignment.current()) && sameRun() && tab.server === 'running' && !tab.view.webContents.isDestroyed();
    let fitted = false;
    const fit = async () => {
      await fitChat(tab);
      fitted = true;
      sized();
    };
    const opened = await startTaskConversation({ agent, prompt, current,
      open: async () => {
        const answer = await callHelper(tab.id, '/new-conversation', { agent, ...(prompt ? { prompt } : {}) }, { result: Boolean(chat.opened), ...chat.openOptions });
        if (current() && chatOpened(chat, answer)) await fit();
        return answer;
      },
      // A page that stops answering, or a frame that goes without settling the script, gives up
      // after the wait.
      fill: async (wait) => {
        const frames = await visibleAgentFrames(tab.view.webContents, agent).catch(() => []);
        if (frames.length !== 1 || !current()) return null;
        const frame = chat.firstTask.frame ? chat.firstTask.frame(frames[0]) : frames[0];
        if (!frame) return null;
        // A delayed page must not insert text after a grant is revoked.
        // A read-only probe can wait for the text the helper has already inserted.
        const timeout = assignment && !chat.firstTask.readOnly ? 0 : wait;
        const result = await Promise.race([frame.executeJavaScript(chat.firstTask.script(prompt, timeout), true)
          .catch(() => null), late(wait + 5000)]);
        if (assignment && result && !result.filled) await late(200);
        return result;
      },
      pause: () => pause(tab),
      recover: async () => {
        if (assignment) return;
        await callHelper(tab.id, '/show-chat', { agent });
        if (!current()) return;
        const answer = await messageBox({ type: 'warning', message: t('The task could not be put in the new conversation.'),
          detail: t('Open a new {agent} conversation and paste this task. Worktabs has not sent it.\n\n{prompt}', { agent: AGENTS[agent].label, prompt: prompt || '' }),
          buttons: prompt ? [t('Close'), t('Copy task')] : [t('Close')], defaultId: 0, cancelId: 0 });
        if (answer.response === 1) copy(prompt);
      },
    });
    if (!current()) return;
    if (!fitted) await fit();
    return opened;
  }

  // The very first chat width: a third of what the chat shares with the editor. Once a width is
  // known, the page keeps it by itself (panel-widths.js).
  async function fitChat(tab) {
    const unknown = () => panelWidths.get('chat') === null;
    if (!unknown()) return;
    const page = (script) => (tabs.get(tab.id) === tab ? tab.view.webContents.executeJavaScript(script) : null);
    const now = await firstAnswer(() => page(CHAT_WIDTH_SCRIPT), Boolean, { attempts: 4 });
    if (!now || !unknown()) return;
    const fitted = await Promise.resolve(page(resizeScript(chatWidth({ shared: now.shared })))).catch(() => null);
    if (fitted && unknown()) panelWidths.suggest({ chat: fitted.chat });
  }

  return { showAgentChat, startFirstConversation, fitChat };
}

// Until a frame of the page has loaded, or `ms` have passed.
function frameLoaded(contents, ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      contents.off('did-frame-finish-load', done);
      resolve(undefined);
    };
    const timer = setTimeout(done, ms);
    contents.on('did-frame-finish-load', done);
  });
}

module.exports = { createChatPanel };
