// The first conversation of a worktree just added: the agent's chat opens and gets the task. The
// helper extension puts it in as it opens the chat, unless the agent's module has a script that
// does (providers.js).
const { providerOf } = require('../agents/providers');
const { TASK_WAIT } = require('./page-wait');

// How long a chat has to show its composer for the task. The helper opens the new conversation as
// soon as the tab's extension host is up, before the chat has started: Codex's starts in about 8
// seconds, and in 10 or more on a busy machine (three worktrees added at once).
const COMPOSER_WAIT = 60000;

// Whether the helper's answer to /new-conversation says that the chat opened. An agent whose
// helper answers with more than the call's success reads it (`opened`).
const chatOpened = (chat, answer) => (chat.opened ? chat.opened(answer) : Boolean(answer));

// Keep opening, bounded input retries, cancellation, and recovery testable without Electron.
// `fill(wait)`: puts the task in the chat, waiting in its page for up to `wait` milliseconds;
// resolves the result, or null when there is no chat to ask. `pause()`: until the page may have a
// chat to ask (it has loaded a frame).
async function startTaskConversation({ agent, prompt, open, fill, current, recover, pause,
  wait = COMPOSER_WAIT, now = Date.now }) {
  if (!current()) return;
  const { chat } = providerOf(agent);
  let answer;
  try { answer = await open(); } catch { answer = null; }
  if (!current()) return;
  const opened = chatOpened(chat, answer);
  if (!chat.firstTask) {
    // The helper put the task in as it opened the chat.
    if (!opened) await recover();
    return opened;
  }
  if (opened && !prompt) return true;
  if (opened) {
    for (const end = now() + wait; now() < end;) {
      if (!current()) return;
      let result;
      try { result = await fill(Math.min(TASK_WAIT, end - now())); } catch { result = null; }
      if (!current()) return;
      if (result?.filled) return true;
      if (chat.firstTask.rejected.includes(result?.reason)) break;
      if (!result) await pause();
    }
  }
  if (current()) await recover();
}

module.exports = { chatOpened, startTaskConversation };
