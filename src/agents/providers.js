// Each agent's own module, by its id (agents.js lists them). A shared module asks an agent's object
// what it can do: a section or a function that is not there means that the agent lacks it. Apart
// from agents.js, which installation and page code load.

/**
 * @typedef {InstanceType<typeof import('../conversations/conversation-store').ConversationStore>} ConversationStore
 *
 * What the conversation store, and what reads its rows, asks of the agent whose conversation it is.
 * `handle` applies what the agent reports (store.report); `session` is the store's live row, and
 * `row` one of its conversations().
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
 *   conversationId?: (row: any) => string | undefined,
 *   rolloutOf?: (session: any) => string | null | undefined,
 *   rowFields?: (session: any) => object,
 *   save?: (id: string, session: any) => object,
 *   restore?: (tabId: string, item: any, text: (key: string) => string | null) => { id: string, fields: object } | null,
 * }} ConversationRules
 */

/**
 * What the shared chat modules ask of the agent's chat panel. `extensionId`, in lower case, names
 * the panel's webview frames (chat-frames.js). The rest is what an agent may be able to do:
 *
 * - `probe`: which conversation the panel shows. `id` reads it in the chat's page, with the
 *   functions in `uses`. Without it, no row is marked as in view, and unread marks do not clear by
 *   themselves.
 * - `focusGuard`: the panel needs CHAT_FOCUS_GUARD (chat-frames.js).
 * - `loaded`: what else its frame gets as it loads. `current` says whether the tab is open and
 *   the frame still this agent's chat.
 * - `opened`: reads what the helper answered to /new-conversation. Without it, the call's success
 *   is the answer.
 * - `firstTask`: the app puts a new worktree's task in by `script`, which resolves
 *   { filled, reason }, and tries no more after a reason in `rejected`. Without it, the helper
 *   puts the task in as it opens the chat.
 * - `confirm`: the helper's answer to /reveal does not mean that the conversation is in view:
 *   `script` waits for it in the chat's page, and `wait` until a chat shows it. Without it,
 *   SeenConversations clears the unread mark once the conversation is in view.
 * - `messages`: the agent's words for why a conversation is not shown, which come with its panel
 *   shown. Without `openFailed`, the general message. `restoreFailed` is for an agent that
 *   reports a failed restore later (the store's 'restore-failed').
 *
 * @typedef {{ message: string, detail: string }} Words
 * @typedef {{
 *   extensionId: string,
 *   probe?: { id: (document: any, propsOf: (element: any) => any[], mountedOf: Function) => string | null, uses?: Function[] },
 *   focusGuard?: boolean,
 *   loaded?: (frame: any, app: { current: () => boolean, guidance: any, approvalMode: () => string }) => void,
 *   opened?: (answer: any) => boolean,
 *   firstTask?: { script: (prompt: string, wait?: number) => string, rejected: string[] },
 *   confirm?: {
 *     script: (threadId: string) => string,
 *     wait: (options: { threadId: string, current: () => boolean, read: () => Promise<any[]>, pause: () => Promise<any> }) => Promise<boolean>,
 *   },
 *   messages?: { temporary?: () => Words, openFailed?: (reason?: string) => Words, restoreFailed?: () => Words },
 * }} ChatRules
 */

/**
 * The agent's command line, which its extension bundles. Without it, nothing is run for the agent.
 *
 * - `missing`, `missingInWsl`: what to say when it cannot be run.
 * - `binary`: its path inside the extension, from the platform's names; `executable` adds .exe on
 *   Windows.
 * - `naming`: the arguments and working folder that ask it for a branch name. Without it, no name
 *   is suggested for the agent.
 *
 * @typedef {{
 *   missing: () => string,
 *   missingInWsl: (distro: string) => string,
 *   binary: (names: { system: string, machine: string, executable: (name: string) => string }) => string[],
 *   naming?: (question: { folder: string, instruction: string, prompt: string }) => { args: string[], cwd: string },
 * }} CliRules
 */

/**
 * The agent's sign-ins, for project accounts. Without it, the agent has no account menu, keeps the
 * sign-in it has, and needs no variable.
 *
 * - `home`: the variable that selects an account's folder.
 * - `conflicts`: variables that sign in another way, which keep a named account from being used.
 * - `statusArgs`: the CLI's arguments that ask for the sign-in state, and `isSignedIn` what its
 *   output says. A CLI that fails says signed out.
 *
 * @typedef {{ home: string, conflicts: string[], statusArgs: string[], isSignedIn: (output: string) => boolean }} AccountRules
 */

/**
 * The agent's subscription usage limits. Without it, the footer has no section for the agent and
 * nothing reads its limits.
 *
 * - `label`: what the footer calls it.
 * - `tracker`: keeps one sign-in's limits; in `dataDir`, if given, across restarts.
 * - `args`: the CLI's arguments for a read, and `converse` the talk with it (usage-refresh.js):
 *   `start` sends the first message and `receive` takes each of the CLI's, until `finish` ends the
 *   read with a failure's diagnostic category or with the result.
 *
 * What the shared usage modules ask of a tracker: `providerView` is what the footer shows, and
 * `unpolledView` the same for a sign-in that nothing reads in the background, or null when it
 * cannot be shown. A read starts with `readStarted`, which returns what takes its result and says
 * how it went. The rest it may be asked or told: why it cannot be read now (`readBlocked`), a
 * read that failed or ended, the next one's time, a closed tab, when its limits last came, and to
 * forget those that have reset (`expire`, true when it did).
 *
 * @typedef {{ outcome: string, category: string }} ReadResult
 * @typedef {{
 *   providerView: (now?: number) => { windows: any[], status: string },
 *   unpolledView: (view: any) => any,
 *   readStarted: (attemptAt: number, nextAt: number) => (snapshot: any, now: number) => ReadResult,
 *   readBlocked?: () => string | null,
 *   readFailed?: (attemptAt: number) => void,
 *   readFinished?: (result: ReadResult, attemptAt: number, completedAt: number, nextAt: number) => void,
 *   rescheduled?: (nextAt: number) => void,
 *   clearTab?: (tabId: string) => void,
 *   lastReceivedAt?: () => number | null,
 *   expire?: () => boolean,
 *   take: (...report: any[]) => boolean,
 * }} UsageTrackerRules
 * @typedef {{
 *   label: () => string,
 *   tracker: (dataDir?: string) => UsageTrackerRules,
 *   args: string[],
 *   converse: (read: { send: (message: object) => void, finish: (failure: string | null, result?: object) => void, now: () => number }) =>
 *     { start: () => void, receive: (message: any) => void },
 * }} UsageRules
 */

/** @type {Record<string, { conversations: ConversationRules, chat: ChatRules, cli?: CliRules, accounts?: AccountRules, usage?: UsageRules }>} */
const PROVIDERS = { claude: require('./claude'), codex: require('./codex') };

/** The module of the agent `id` names, or null for one Worktabs does not know. @param {unknown} id */
function providerOf(id) {
  return typeof id === 'string' && Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null;
}

/**
 * The ID the agent knows a row's conversation by, to resume or address it: the row's own, unless
 * the agent keeps another.
 * @param {{ agent?: string, id?: string }} row
 */
function conversationIdOf(row) {
  const own = providerOf(row.agent)?.conversations.conversationId;
  return own ? own(row) : row.id;
}

module.exports = { PROVIDERS, providerOf, conversationIdOf };
