// Tries new versions of code-server and the extensions before any tab restarts on them: starts
// code-server on an empty folder in a hidden view and checks what the tabs rely on. The view, the
// server manager and the session cookie are injected.
const fs = require('fs');
const path = require('path');
const { t, listText } = require('../i18n');
const { AGENTS, agentFor } = require('../agents/agents');
const { providerOf } = require('../agents/providers');
const { agentChatFrames } = require('../conversations/chat-frames');
const { folderUrl } = require('./code-server-launch');
const { sleep: wait } = require('../util');

// The code-server instance that tries out new versions.
const UPDATE_PROBE_ID = 'update-check';

const CODEX_EXTENSION = AGENTS.codex.extension.toLowerCase();

const WORKBENCH_SCRIPT = `({
  login: /\\/login\\/?$/.test(location.pathname),
  workbench: !!document.querySelector('.monaco-workbench'),
  title: document.title,
  explorer: document.querySelector('.activitybar .action-item a')?.getAttribute('aria-label') || '',
})`;

// Waits until the page shows VS Code with `folderName` open, in the display language set.
// Throws with what went wrong.
/**
 * @param {import('electron').WebContents} contents
 * @param {string} folderName
 * @param {{ locale?: string, timeout?: number, sleep?: (ms: number) => Promise<any>, now?: () => number }} [options]
 */
async function waitForWorkbench(contents, folderName, { locale, timeout = 60000, sleep = wait, now = Date.now } = {}) {
  const deadline = now() + timeout;
  for (;;) {
    const page = await within(contents.executeJavaScript(WORKBENCH_SCRIPT), Math.min(10000, Math.max(0, deadline - now())), null);
    if (page?.login) throw new Error(t('The login page appeared (code-server may have changed how it authenticates)'));
    // The window title shows the open folder's name. With a display language set, the
    // Explorer's label should not be the English one (languagepacks.json was not understood).
    const opened = page?.workbench && page.title.includes(folderName);
    const english = locale !== 'en' && /^Explorer\b/.test(page?.explorer || '');
    if (opened && !english) return;
    if (now() > deadline) {
      if (english) throw new Error(t('The display language did not become {locale} (the way language packs load may have changed)', { locale }));
      throw new Error(page?.workbench ? t('The folder did not open (title: {title})', { title: page.title }) : t('VS Code did not appear within 60 seconds'));
    }
    await sleep(500);
  }
}

// Waits until the extensions that activate at startup have, in the instance's log since `since`.
async function waitForActivation(manager, instanceId, since, expected, { timeout = 60000, sleep = wait, now = Date.now } = {}) {
  const deadline = now() + timeout;
  for (;;) {
    const { activated, failed } = await manager.extensionActivation(instanceId, since);
    const broken = expected.find((id) => failed.has(id));
    if (broken) throw new Error(t('The extension {id} failed to start', { id: broken }));
    const missing = expected.filter((id) => !activated.has(id));
    if (!missing.length) return;
    if (now() > deadline) throw new Error(t('The extensions {ids} did not start within 60 seconds', { ids: listText(missing) }));
    await sleep(1000);
  }
}

// What `promise` resolves, or `fallback` once `ms` have passed: a page whose main thread is stuck
// never answers.
function within(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, fallback); }),
  ]).finally(() => clearTimeout(timer));
}

// Waits until the agent's chat has started by its own check (ChatRules). `openChat`: has the
// helper in the hidden instance, once it has registered, open the view of a chat that does not open
// itself there.
async function waitForAgentChat(contents, agent, { openChat = null, timeout = 60000, answerTimeout = 10000, sleep = wait, now = Date.now } = {}) {
  const deadline = now() + timeout;
  const name = AGENTS[agent].label;
  const { started, leaveStandIn } = providerOf(agent).chat;
  const script = `(${started})(document)`;
  let left = !leaveStandIn;
  let opened = !openChat;
  const responds = async () => {
    if (!(await within(contents.executeJavaScript('true'), answerTimeout, false))) {
      throw new Error(t('VS Code stopped responding while the {name} chat started', { name }));
    }
  };
  for (;;) {
    await responds();
    if (!opened) opened = await within(openChat(agent), answerTimeout, false);
    if (opened) {
      for (const frame of agentChatFrames(contents, agent)) {
        if (await within(frame.executeJavaScript(script), answerTimeout, false)) {
          await responds();
          return;
        }
        if (!left) left = await within(frame.executeJavaScript(`(${leaveStandIn})(document)`), answerTimeout, false);
      }
    }
    if (now() >= deadline) throw new Error(t('The {name} chat did not start within 60 seconds', { name }));
    await sleep(1000);
  }
}

// `hiddenView`: makes a hidden view in the window, with `close()` to take it away. `reserved`:
// the ports the tabs keep (TabPorts.reserved). `connect`: sets the instance's session cookie.
// `startupExtensions`: those of the extensions that activate at startup (updates.js). `timing`:
// { sleep, now, answerTimeout } for the waits.
function createUpdateProbe({ dataDir, config, servers, hiddenView, reserved, connect, clearPortStorage, startupExtensions, timing = {} }) {
  // Throws with what went wrong. `extraIds`: extensions to expect besides those configured.
  // `codex`: also start the Codex chat, if Codex is installed. By default only when the
  // extensions tried out include Codex, so that a Codex that does not start leaves unrelated
  // updates alone.
  return async function probeInstance(extraIds = [], { codex: tryCodex = false } = {}) {
    const manager = servers();
    // The new versions are installed by now.
    const expected = startupExtensions(config.resolvedExtensionsDir, [...new Set([...config.resolvedExtensions, ...extraIds])]);
    // A pack member affects its parent's chat too. Chat activation can be lazy.
    const affected = new Set(extraIds.map((id) => agentFor([id])));
    if (tryCodex && expected.includes(CODEX_EXTENSION)) affected.add('codex');
    // The chats to wait for: of the affected agents, those that can tell whether they have
    // started. One that opens itself here is waited for first.
    const chats = [...affected].flatMap((agent) => {
      const chat = providerOf(agent)?.chat;
      return chat?.started ? [{ agent, opensOnStart: chat.opensOnStart }] : [];
    });
    const opening = chats.filter((chat) => chat.opensOnStart);
    const asked = chats.filter((chat) => !chat.opensOnStart);
    const view = hiddenView();
    const since = Date.now();
    let port = 0;
    let folder;
    try {
      // Nobody can answer a trust prompt in the hidden view. Only this instance
      // gets the exception, and it always opens a fresh, empty folder.
      folder = await fs.promises.mkdtemp(path.join(dataDir, `${UPDATE_PROBE_ID}-`));
      const settings = Object.assign({ 'security.workspace.trust.enabled': false }, ...opening.map((chat) => chat.opensOnStart));
      // Not on a tab's port, whose VS Code state it would write to. A chat that can open itself
      // does so here, as the tabs leave that to Worktabs.
      let cookie;
      ({ port, cookie } = await manager.start(UPDATE_PROBE_ID, folder, 0, {
        avoid: reserved(UPDATE_PROBE_ID), settings,
      }));
      await connect(port, cookie);
      view.webContents.loadURL(folderUrl(port, folder)).catch(() => {});
      await waitForWorkbench(view.webContents, path.basename(folder), { locale: config.resolvedLocale, ...timing });
      await waitForActivation(manager, UPDATE_PROBE_ID, since, expected, timing);
      for (const { agent } of opening) await waitForAgentChat(view.webContents, agent, timing);
      for (const { agent } of asked) await waitForAgentChat(view.webContents, agent, { ...timing, openChat: view.openChat });
    } finally {
      try {
        view.close();
        // While its code-server still holds the port, so that no tab takes it meanwhile.
        if (port) await clearPortStorage([port]);
      } finally {
        manager.stop(UPDATE_PROBE_ID);
        // Leave anything an extension wrote in place. The next probe gets its own folder.
        if (folder) await fs.promises.rmdir(folder).catch(() => {});
      }
    }
  };
}

module.exports = { UPDATE_PROBE_ID, createUpdateProbe, waitForActivation, waitForAgentChat, waitForWorkbench };
