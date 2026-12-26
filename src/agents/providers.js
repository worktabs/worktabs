// Each agent's own module, by its id (agents.js lists them). A shared module asks an agent's object
// what it can do: a section or a function that is not there means that the agent lacks it. Apart
// from agents.js, which installation and page code load.

/**
 * @typedef {InstanceType<typeof import('../conversations/conversation-store').ConversationStore>} ConversationStore
 *
 * What the conversation store asks of the agent whose conversation it holds. `handle` applies what
 * the agent reports (store.report); `session` is the store's live row.
 * @typedef {{
 *   handle: (store: ConversationStore, tabId: string, input: any, procId: string | null) => void,
 *   forgetProcess?: (session: any) => void,
 *   retireProcess?: (session: any, procId: string) => void,
 *   enterState?: (session: any, state: string) => string | undefined,
 *   transcript?: {
 *     release: (store: ConversationStore, session: any) => void,
 *     update: (session: any, records: any[]) => void,
 *     endTasks: (store: ConversationStore, session: any, ends: { id: string, status: string }[]) => void,
 *   },
 *   subagents?: {
 *     name: (session: any, id: string, names: any) => boolean,
 *     rows: (store: ConversationStore, session: any, now: number) => any[],
 *     dismissQuiet: (store: ConversationStore, session: any) => boolean,
 *     dismiss: (store: ConversationStore, session: any, seq: number) => boolean,
 *   },
 *   rowFields?: (session: any) => object,
 *   save?: (id: string, session: any) => object,
 *   restore?: (tabId: string, item: any, text: (key: string) => string | null) => { id: string, fields: object } | null,
 * }} ConversationRules
 */

/** @type {Record<string, { conversations: ConversationRules }>} */
const PROVIDERS = { claude: require('./claude'), codex: require('./codex') };

/** The module of the agent `id` names, or null for one Worktabs does not know. @param {unknown} id */
function providerOf(id) {
  return typeof id === 'string' && Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null;
}

module.exports = { providerOf };
