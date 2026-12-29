// A made-up third agent for tests. It has a chat panel and conversations, and nothing else an agent
// may have: it cannot be asked to open a given conversation (its helper would only show the chat),
// and it has no approval states, usage limits, CLI, accounts, local MCP or logs. An agent such as
// Google Antigravity is expected to look much like it. The app never loads this file.
const { AGENT_NAMES } = require('../../src/agents/agent-names');
const { AGENTS } = require('../../src/agents/agents');
const { PROVIDERS } = require('../../src/agents/providers');
const { isSavedId } = require('../../src/conversations/conversation-values');

const ID = 'sample';
const NAMES = { label: 'Sample Agent', short: 'Sample' };
// Mixed case, as Marketplace ids are: what runs in VS Code sees it in lower case.
const EXTENSION = 'Sample.Agent';
const VIEW = 'workbench.view.extension.sample-agent';

const conversations = {
  // One report says how one conversation is: { id, state: 'working' | 'done' | 'error', prompt?,
  // title?, cwd? }. It names no approval or question, so no row ever waits.
  handle(store, tabId, { id, state, prompt, title, cwd }, procId) {
    const session = store.sessions.get(id) ?? store.add(id, { tabId, provider: ID, state: 'idle', since: store.now(),
      procs: new Set(), transcript: null, conversation: true, unread: false, archived: false });
    if (procId) {
      session.procs.add(procId);
      store.procs.set(procId, id);
      store.claim(session, procId);
    }
    store.observeFolder(session, cwd);
    if (title) session.customTitle = title;
    if (prompt) {
      store.submitted(session, store.now(), null, { cwd });
      session.lastPrompt = prompt;
    }
    if (state !== session.state) store.setState(id, session, state);
    store.emit('change', tabId);
  },

  save: (id, session) => ({ agent: ID, id, title: session.customTitle || null, cwd: session.cwd || null,
    ...(session.lastPromptAt ? { lastPromptAt: session.lastPromptAt } : {}), archived: session.archived }),

  restore: (_tabId, item, text) => isSavedId(item.id) ? { id: item.id, fields: { customTitle: text('title') } } : null,
};

// Registers the agent until `context` cleans up (a test's `t`, or node:test itself for a whole
// file). `rules` adds sections to its object, and `rules.chat` adds to its chat section.
function addSampleAgent(context, { chat = {}, ...rules } = {}) {
  AGENT_NAMES[ID] = NAMES;
  AGENTS[ID] = { id: ID, ...NAMES, extension: EXTENSION, pack: [] };
  PROVIDERS[ID] = /** @type {any} */ ({ conversations, chat: { extensionId: EXTENSION.toLowerCase(), view: VIEW, ...chat }, ...rules });
  context.after(() => {
    delete AGENT_NAMES[ID];
    delete AGENTS[ID];
    delete PROVIDERS[ID];
  });
}

module.exports = { addSampleAgent, SAMPLE: { id: ID, names: NAMES, extension: EXTENSION, view: VIEW } };
