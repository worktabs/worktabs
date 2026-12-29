const { reactAncestors } = require('../../conversations/webview-react');

// Runs in Claude Code's webview. In 2.1.358 the Start session button builds a task and
// awaits startNewConversationTab. The extension pins that request to an editor even when
// the preferred location is the sidebar. Keep the button's own success and retry handling.
function followSuggestions(window, ancestors) {
  window.document.addEventListener('click', event => {
    if (window.IS_SIDEBAR !== true) return;
    const link = event.target.closest?.('[data-server-way] a');
    if (!link) return;
    const { props } = ancestors(link);
    if (!props?.some(p => typeof p.start === 'function' && typeof p.id === 'string')) return;
    const sessions = props.find(p => p.sessions?.activeSession)?.sessions;
    const source = sessions?.activeSession.value;
    const connection = sessions?.context?.comms?.connection?.value;
    const open = connection?.startNewConversationTab;
    const acceptsTask = session => typeof session?.setPermissionMode === 'function' && typeof session.send === 'function';
    if (typeof open !== 'function' || typeof sessions.createSession !== 'function' ||
        !Array.isArray(sessions.sessions?.value) || !acceptsTask(source)) return;

    // Intercept only this click. If the button changes or another handler consumes the
    // click, the next request must still reach the extension.
    const own = Object.hasOwn(connection, 'startNewConversationTab');
    function restore() {
      if (connection.startNewConversationTab !== start) return;
      if (own) connection.startNewConversationTab = open;
      else delete connection.startNewConversationTab;
    }
    async function start(...args) {
      restore();
      const task = args[3];
      if (args.length !== 4 || args.slice(0, 3).some(value => value !== undefined) ||
          typeof task?.prompt !== 'string' || !task.prompt || typeof task.permissionMode !== 'string' ||
          Object.keys(task).length !== 2 || task.permissionMode !== source.permissionMode?.value ||
          sessions.activeSession.value !== source) return open.apply(this, args);

      const previous = new Set(sessions.sessions.value);
      const session = await sessions.createSession();
      if (!acceptsTask(session) || previous.has(session) || session === source ||
          session !== sessions.activeSession.value) return open.apply(this, args);
      // Use the same flags as the extension's start_task handler. Once send starts,
      // a rejected promise must never trigger a second submission in an editor.
      const verdict = await session.setPermissionMode(task.permissionMode, true, true, { keepsDefault: true });
      if (verdict === 'refused' || session.permissionMode?.value !== task.permissionMode || sessions.activeSession.value !== session) {
        throw new Error('The suggested task no longer has the expected session and permission mode.');
      }
      await session.send(task.prompt, [], false, undefined, { expandMentions: false, author: 'pressed' });
    }
    connection.startNewConversationTab = start;
    setTimeout(restore, 0);
  }, true);
}

const CLAUDE_SUGGESTIONS = `(${followSuggestions})(window, ${reactAncestors})`;

module.exports = { CLAUDE_SUGGESTIONS };
