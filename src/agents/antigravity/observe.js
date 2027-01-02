const { pathToFileURL } = require('node:url');
const { parseLinuxPath } = require('../../wsl/wsl');
const { hubOrigin } = require('../../tabs/antigravity-hub');

// Runs in Google's wrapper. Its hub posts conversation summaries, including private text.
// Keep explicit titles, IDs and state. The summary text itself can contain the prompt.
function nextUpdate(document, window, origin, folder, win) {
  if (document.__worktabsAntigravity) return document.__worktabsAntigravity.next(origin);
  const method = '/gemini_coder.agent_ui_toolkit.iframe.ExtensionApi/';
  const valid = id => typeof id === 'string' && /^[\w-]{1,200}$/.test(id);
  // A hub can know conversations from more than one workspace. VS Code can encode
  // the Windows drive's colon as %3A. Compare file URIs here so no paths come back.
  function folderKey(uri) {
    try {
      const url = new URL(uri);
      if (url.protocol !== 'file:') return null;
      const key = (url.host + decodeURIComponent(url.pathname)).replace(/\/+$/, '');
      return win ? key.toLowerCase() : key;
    } catch {
      return null;
    }
  }
  const here = folderKey(folder);
  const sent = new Set();
  const queue = [];
  let waiting, shown, source, shownOrigin;
  const hub = () => document.getElementById('jetski-frame')?.contentWindow;
  function next(verified) {
    origin = verified;
    if (queue.length) return queue.shift();
    return new Promise(resolve => {
      waiting?.(null);
      waiting = resolve;
    });
  }

  document.__worktabsAntigravity = { next, get id() { return source === hub() && shownOrigin === origin ? shown : null; } };
  window.addEventListener('message', event => {
    if (!event.isTrusted || (origin && event.origin !== origin) || !event.source || event.source !== hub()) return;
    const { type, channel, source: sender, rpcPath, payload } = event.data || {};
    if (type !== 'postmessage-rpc' || channel !== 'agy-ext-extension-api' || sender !== 'antigravity-iframe') return;
    if (rpcPath === method + 'OnDidChangeUrl') {
      source = event.source;
      shownOrigin = event.origin;
      shown = typeof payload?.path === 'string' ? /^\/c\/([\w-]{1,200})$/.exec(payload.path)?.[1] : null;
      if (origin) return;
    }
    const batch = [];
    if (rpcPath === method + 'OnDidSendChatMessage' && valid(payload?.cascadeId)) {
      sent.add(payload.cascadeId);
      if (sent.size > 100) sent.delete(sent.values().next().value);
      return;
    }
    if (rpcPath === method + 'OnDidChangeConversations' && Array.isArray(payload?.conversations)) {
      for (const item of payload.conversations) {
        const summary = item?.summary;
        if (!valid(item?.cascadeId) || !Array.isArray(summary?.waitingSteps) || ![1, 2, 3, 4].includes(summary.status)) continue;
        const submitted = sent.delete(item.cascadeId);
        const workspaces = summary.workspaces;
        if (Array.isArray(workspaces) && workspaces.length && !workspaces.some(workspace =>
          folderKey(workspace?.workspaceFolderAbsoluteUri) === here)) continue;
        const pending = [];
        for (const request of summary.waitingSteps.slice(0, 100)) {
          const kind = request?.step?.requestedInteraction?.interaction?.case;
          if (kind === 'askQuestion') pending.push('question');
          if (kind === 'permission' || kind === 'runCommand') pending.push('approval');
        }
        const meta = summary.trajectoryMetadata;
        const parent = meta?.parentConversationId;
        const title = summary.annotations?.title;
        batch.push({ threadId: item.cascadeId, submitted, status: summary.status,
          busy: summary.notFullyIdle === true || summary.hasRunningSubagents === true,
          ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 200) } : {}),
          ...(meta?.nestingDepth > 0 && valid(parent) && parent !== item.cascadeId ? { parentThreadId: parent } : {}),
          waiting: summary.waitingSteps.length > 0, pending, interrupted: summary.interrupted === true,
          reason: Number.isSafeInteger(summary.latestExecutorTerminationReason) ? summary.latestExecutorTerminationReason : 0 });
        if (batch.length === 1000) break;
      }
    }
    if (!batch.length && rpcPath !== method + 'OnDidChangeUrl') return;
    const update = { origin: event.origin, batch };
    if (waiting) {
      waiting(update);
      waiting = null;
    } else {
      queue.push(update);
      if (queue.length > 32) queue.shift();
    }
  });
  return next(origin);
}

// The wrapper may load before the redirect. Listen immediately, then check even
// the first snapshot against the origin Electron assigned to this panel.
async function observe(frame, { current, report, folder }) {
  try {
    const linux = parseLinuxPath(folder);
    const win = !linux && process.platform === 'win32';
    const address = JSON.stringify(pathToFileURL(linux?.path ?? folder, { windows: win }).href);
    while (current()) {
      const origin = JSON.stringify(hubOrigin(frame) ?? null);
      const update = await frame.executeJavaScript('(' + nextUpdate + ')(document, window, ' + origin + ', ' + address + ', ' + win + ')');
      if (!current() || !update?.origin || !Array.isArray(update.batch)) return;
      if (update.origin !== hubOrigin(frame)) continue;
      for (const item of update.batch.slice(0, 1000)) report({ ...item, cwd: folder });
    }
  } catch {
    // VS Code replaces the whole frame on reload.
  }
}

module.exports = { observe };
