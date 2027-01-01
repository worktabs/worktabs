// A slow extension host can start long after the workbench. Only a user action may reload it.
const { randomUUID } = require('node:crypto');
const { t } = require('../i18n');
const { providerOf } = require('../agents/providers');
const { chatOpened } = require('./first-conversation');

const STALL_MS = 90000;
const LIMIT_MS = 600000;

// A fresh composer has no session ID yet. Give it a private target so it shares
// history navigation's startup wait, cancellation and retry without adding a row.
const NEW_CHAT = { id: Symbol('new chat') };

function createConversationOpening({ tabs, helpers, sessions, activeId, runCheck, activateTab, openTab, tabAgent,
  callHelper, readTheme, startFirstConversation, showAgentChat, read, focused, messageBox,
  pushState, refreshSeen, reload, log = (_record) => {}, now = () => performance.now(),
  follow = (_tab, start) => start(() => {}),
  schedule = setTimeout, cancel = clearTimeout,
  pause = () => new Promise((resolve) => setTimeout(resolve, 250)) }) {
  function current(tab, request) {
    return activeId() === tab.id && tab.revealRequest === request && request.sameRun();
  }

  function clearWait(tab) {
    cancel(tab.revealTimer);
    tab.revealTimer = null;
    tab.pendingReveal = null;
    tab.revealStatus = null;
    pushState();
  }

  function cancelPending(tab, reason = 'cancelled') {
    if (tab.pendingReveal) tab.revealRequest.trace(reason);
    if (tab.revealStatus || tab.revealTimer != null) clearWait(tab);
    tab.revealRequest = null;
    tab.revealedThread = null;
  }

  // A progress callback extends the quiet period, never the absolute deadline. Ignore
  // already queued callbacks even when the user picked the same conversation twice.
  function watch(tab, request) {
    cancel(tab.revealTimer);
    const remaining = request.deadline - now();
    const delay = request.stalled ? remaining : Math.min(STALL_MS, remaining);
    const timer = tab.revealTimer = schedule(() => {
      if (!current(tab, request) || tab.revealTimer !== timer) return;
      request.stalled = true;
      request.paused = now() >= request.deadline;
      request.trace(request.paused ? 'timeout' : 'stalled');
      if (!request.paused) watch(tab, request);
      publish(tab, request);
    }, Math.max(0, delay));
  }

  function publish(tab, request) {
    tab.revealStatus = {
      id: request.id, since: request.since, stalled: request.stalled, paused: request.paused,
      starting: tab.server === 'starting', ready: helpers.has(tab.id),
    };
    pushState();
  }

  function progress(tab, milestone) {
    const request = tab.revealRequest;
    if (!tab.pendingReveal || !current(tab, request)) return;
    if (request.paused) {
      if (milestone === 'running') publish(tab, request);
      return;
    }
    if (request.milestone !== milestone) request.trace(milestone);
    request.milestone = milestone;
    const changed = request.stalled || milestone === 'running';
    request.stalled = false;
    watch(tab, request);
    if (changed) publish(tab, request);
  }

  async function respond(id, action) {
    const tab = tabs.get(activeId());
    const request = tab?.revealRequest;
    if (!tab?.pendingReveal || request.id !== id || !current(tab, request)) return;
    if (action === 'cancel') return cancelPending(tab);
    if (action !== 'retry' || !request.stalled || request.retrying) return;
    if (!target(tab.id, tab.pendingReveal)) return cancelPending(tab, 'removed');
    request.retrying = true;
    const stillWaiting = () => current(tab, request) && tab.pendingReveal && request.stalled && !helpers.has(tab.id);
    if (tab.server === 'running' && !helpers.has(tab.id)) {
      // The helper may register while the user considers unsaved changes.
      const reloaded = await reload(tab, stillWaiting);
      if (!reloaded && !helpers.has(tab.id)) {
        request.retrying = false;
        return;
      }
    }
    if (!current(tab, request) || !tab.pendingReveal) return;
    const sessionId = tab.pendingReveal;
    cancelPending(tab, 'retry');
    return revealSession(tab.id, sessionId);
  }

  function target(tabId, sessionId) {
    if (sessionId === NEW_CHAT.id) return NEW_CHAT;
    return sessions.conversations(tabId).find((c) => c.id === sessionId);
  }

  function newChat(folder) {
    return revealSession(openTab(folder, { activate: false }), NEW_CHAT.id);
  }

  async function revealSession(tabId, sessionId) {
    const tab = tabs.get(tabId);
    const conversation = tab && target(tabId, sessionId);
    if (!conversation) return false;
    if (tab.revealRequest && tab.revealRequest.opening === sessionId && current(tab, tab.revealRequest)) return true;
    activateTab(tabId, sessionId);
    cancelPending(tab, 'superseded');
    const start = now();
    const id = randomUUID();
    const trace = (event) => log({ id, event, elapsedMs: Math.round(now() - start) });
    const request = tab.revealRequest = {
      id, trace, since: Date.now(), sameRun: runCheck(tab), deadline: start + LIMIT_MS, stalled: false, paused: false,
    };
    trace('selected');
    if (!['starting', 'running'].includes(tab.server)) {
      trace('unavailable');
      await messageBox({ type: 'warning', message: t('The conversation could not be opened.'),
        detail: t('Start the tab and select the conversation again.') });
      return false;
    }
    trace(tab.server);
    if (!helpers.has(tabId)) {
      tab.pendingReveal = sessionId;
      watch(tab, request);
      publish(tab, request);
      return true;
    }
    return open(tab, request, conversation);
  }

  async function open(tab, request, conversation) {
    request.opening = conversation.id;
    const show = () => {
      if (!current(tab, request) || !request.opening) return;
      tab.revealStatus = { id: request.id, since: request.since, opening: true };
      pushState();
    };
    // Keep an existing wait visible through dispatch. Avoid resizing the editor
    // for fast reveals when the helper was already available.
    if (tab.pendingReveal) {
      cancel(tab.revealTimer);
      tab.revealTimer = null;
      tab.pendingReveal = null;
      show();
    } else {
      tab.revealTimer = schedule(show, 400);
    }
    try {
      if (conversation === NEW_CHAT) return await startChat(tab, request);
      await dispatch(tab, request, conversation);
    } finally {
      request.opening = null;
      if (tab.revealRequest === request) {
        cancel(tab.revealTimer);
        tab.revealTimer = null;
        if (tab.revealStatus) clearWait(tab);
      }
    }
  }

  async function startChat(tab, request) {
    // A worktree added just before this choice must not open its initial draft on a later reload.
    tab.newConversation = null;
    const agent = tabAgent(tab);
    if (!agent) {
      await messageBox({ type: 'warning', message: t('No enabled agent is available in this tab.') });
      return false;
    }
    const { chat } = providerOf(agent);
    const answer = await callHelper(tab.id, '/new-conversation', { agent, fresh: true }, { result: Boolean(chat.opened), ...chat.openOptions });
    if (!current(tab, request) || tab.server !== 'running') return false;
    if (chatOpened(chat, answer)) return true;
    await messageBox({ type: 'warning', message: t('The new chat could not be opened.') });
    return false;
  }

  async function dispatch(tab, request, conversation) {
    const tabId = tab.id;
    const sessionId = conversation.id;
    const { agent } = conversation;
    const { chat } = providerOf(agent);
    // An agent that reports a failed restore later ends the wait for the conversation by it.
    const restorable = Boolean(chat.messages?.restoreFailed);
    const valid = () => current(tab, request) && tab.server === 'running' &&
      (!restorable || tab.revealedThread === sessionId);
    tab.revealedThread = restorable ? sessionId : null;
    tab.revealedAgent = agent;
    // An agent's own words for a conversation that is not shown come with its panel shown.
    const explain = async (words) => {
      await callHelper(tabId, '/show-chat', { agent });
      if (valid()) await messageBox({ type: 'warning', ...words });
    };
    if (conversation.ephemeral && chat.messages?.temporary) {
      request.trace('temporary');
      return explain(chat.messages.temporary());
    }
    request.trace('reveal');
    const answer = await callHelper(tabId, '/reveal', {
      sessionId: conversation.threadId || sessionId, agent,
    }, { result: true, ...chat.openOptions });
    request.trace('helper-response');
    const opened = chat.confirm && answer?.opened ? await chat.confirm.wait({ threadId: conversation.threadId, current: valid,
      read: () => read(tab, conversation.threadId, agent), pause,
    }) : answer?.opened;
    if (!valid()) return request.trace('stale');
    request.trace(opened ? 'opened' : 'failed');
    // Without a confirmation the helper's answer can come before the panel switches, so
    // SeenConversations checks which conversation is in view. A confirmed one is in view.
    if (opened && focused()) {
      if (chat.confirm && sessions.markSeen(tabId, sessionId)) pushState();
      refreshSeen();
    }
    if (opened) return;
    if (chat.messages?.openFailed) return explain(chat.messages.openFailed(answer?.reason));
    await messageBox({ type: 'warning', message: t('The conversation could not be opened.'),
      detail: t('Select the conversation from the chat history or try again.') });
  }

  function helperRegistered(tabId, endpoint) {
    const tab = tabs.get(tabId);
    if (tab?.server !== 'running') return;
    const previous = helpers.get(tabId);
    if (previous && previous.port === endpoint.port && previous.token === endpoint.token) return;
    helpers.set(tabId, endpoint);
    readTheme(tab);
    // Chat or Code (immersive-chat.js) is applied once what the tab starts with shows.
    return follow(tab, (sized) => show(tab, sized));
  }

  // What a tab shows once its helper extension has registered.
  function show(tab, sized) {
    const tabId = tab.id;
    if (tab.pendingReveal) {
      const request = tab.revealRequest;
      if (!current(tab, request)) return cancelPending(tab);
      request.trace('registered');
      if (request.paused) return publish(tab, request);
      const conversation = target(tabId, tab.pendingReveal);
      if (!conversation) return cancelPending(tab, 'removed');
      return open(tab, request, conversation);
    }
    // A worktree just added from the side bar starts with a new Claude conversation, with the
    // prompt of its task in the input if it has one; the secondary side bar is left to that. Any
    // other tab gets the Claude chat there in place of VS Code's own. A tab opened for the first
    // time has its chat sized either way.
    if (tab.newConversation) {
      const { prompt } = tab.newConversation;
      tab.newConversation = null;
      return startFirstConversation(tab, prompt, null, sized);
    } else {
      return showAgentChat(tab);
    }
  }

  function restoreFailed(tabId, sessionId) {
    const tab = tabs.get(tabId);
    if (activeId() !== tabId || tab?.revealedThread !== sessionId) return;
    tab.revealedThread = null;
    // The row may have been hidden meanwhile: the tab keeps whose it was.
    const agent = target(tabId, sessionId)?.agent ?? tab.revealedAgent;
    callHelper(tabId, '/show-chat', { agent });
    messageBox({ type: 'warning', ...providerOf(agent).chat.messages.restoreFailed() });
  }

  return { progress, respond, newChat, revealSession, helperRegistered, restoreFailed, cancelPending };
}

module.exports = { createConversationOpening };
