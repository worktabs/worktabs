// Each agent's own module, by its id (agents.js lists them). A shared module asks an agent's object
// what it can do: a section or a function that is not there means that the agent lacks it. Apart
// from agents.js, which installation and page code load.

/**
 * @typedef {InstanceType<typeof import('../conversations/conversation-store').ConversationStore>} ConversationStore
 *
 * What the conversation store, and what reads its rows, asks of the agent whose conversation it is.
 * `handle` applies what the agent reports (store.report), and returns true unless it ignored the
 * report, as one of a turn or process that is over; `session` is the store's live row, and
 * `row` one of its conversations(). `workFolders` names the folders a report shows work in, in
 * order (`win`: the agent runs on Windows; `startedIn`: where its tool call began).
 * @typedef {{
 *   handle: (store: ConversationStore, tabId: string, input: any, procId: string | null) => boolean | void,
 *   forgetProcess?: (session: any) => void,
 *   retireProcess?: (session: any, procId: string) => void,
 *   enterState?: (session: any, state: string) => string | undefined,
 *   transcript?: {
 *     release: (store: ConversationStore, session: any) => void,
 *     update: (session: any, records: any[]) => void,
 *     endTasks: (store: ConversationStore, session: any, ends: { id: string, status: string }[]) => void,
 *     pulls: (records: any[]) => string[],
 *     earlierPulls: (range: (file: string, start: number, end: number) => Promise<Buffer>, file: string, end: number, wanted: () => boolean) => Promise<string[]>,
 *   },
 *   subagents?: {
 *     name: (session: any, id: string, names: any) => boolean,
 *     rows: (store: ConversationStore, session: any, now: number) => any[],
 *     dismissQuiet: (store: ConversationStore, session: any) => boolean,
 *     dismiss: (store: ConversationStore, session: any, seq: number) => boolean,
 *   },
 *   conversationId?: (row: any) => string | undefined,
 *   rowId?: (tabId: string, threadId: string) => string,
 *   rolloutOf?: (session: any) => string | null | undefined,
 *   rowFields?: (session: any) => object,
 *   workFolders?: (input: any, system: { win: boolean, startedIn?: unknown }) => string[],
 *   save?: (id: string, session: any) => object,
 *   restore?: (tabId: string, item: any, text: (key: string) => string | null) => { id: string, fields: object } | null,
 * }} ConversationRules
 */

/**
 * What the shared chat modules ask of the agent's chat panel. `extensionId`, in lower case, names
 * the panel's webview frames (chat-frames.js). The rest is what an agent may be able to do:
 *
 * - `view`: the id VS Code gives the panel's view in the secondary side bar. Without it, Worktabs
 *   does not know the panel as an agent's chat there.
 * - `started`: whether the chat has started, asked in its page. Without it, a chat that never
 *   starts is not told, and it is not waited for as new versions are tried (update-probe.js).
 * - `leaveStandIn`: gets past a page that the extension shows before its chat, asked in that page.
 *   Returns whether it did. Without it, the chat is expected to show by itself.
 * - `opensOnStart`: the VS Code settings with which the panel opens by itself, for the hidden
 *   instance that tries new versions out. Without them, the helper is asked to open it.
 * - `probe`: which conversation the panel shows. `id` reads it in the chat's page, with the
 *   functions in `uses`. Without it, no row is marked as in view, and unread marks do not clear by
 *   themselves.
 * - `focusGuard`: the panel needs CHAT_FOCUS_GUARD (chat-frames.js).
 * - `loaded`: what else its frame gets as it loads. `current` says whether the tab is open and
 *   the frame still this agent's chat.
 * - `openOptions`: helper options for opening a chat. A cold start can take longer than the usual timeout.
 * - `opened`: reads what the helper answered to /new-conversation. Without it, the call's success
 *   is the answer.
 * - `firstTask`: `script` inserts or verifies a new worktree's task in the chat or its nested `frame`. It resolves
 *   { filled, reason }, and tries no more after a reason in `rejected`. Without it, the helper
 *   puts the task in as it opens the chat. A `readOnly` script only checks the helper's work.
 * - `confirm`: the helper's answer to /reveal does not mean that the conversation is in view:
 *   `script` waits for it in the chat's page, and `wait` until a chat shows it. Without it,
 *   SeenConversations clears the unread mark once the conversation is in view.
 * - `messages`: the agent's words for why a conversation is not shown, which come with its panel
 *   shown. Without `openFailed`, the general message. `restoreFailed` is for an agent that
 *   reports a failed restore later (the store's 'restore-failed').
 *
 * @typedef {{ message: string, detail: string }} Words
 * @typedef {{
 *   approval?: { key: string, automatic: string, question: () => Words & { buttons: string[] } },
 *   extensionId: string,
 *   view?: string,
 *   started?: (document: any) => boolean,
 *   leaveStandIn?: (document: any) => boolean,
 *   opensOnStart?: Record<string, unknown>,
 *   probe?: { id: (document: any, propsOf: (element: any) => any[], mountedOf: Function) => string | null, uses?: Function[] },
 *   focusGuard?: boolean,
 *   openOptions?: { timeout: number },
 *   loaded?: (frame: any, app: { current: () => boolean, folder: string, report: (input: any) => void, guidance: any, approvalMode: () => string }) => void,
 *   opened?: (answer: any) => boolean,
 *   firstTask?: { readOnly?: boolean, frame?: (wrapper: any) => any, script: (prompt: string, wait?: number) => string, rejected: string[] },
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
 * - `localBinary`: a separate installation in the local user's home, resolved without the extension index.
 * - `binary`: its path inside the extension, from the platform's names; `executable` adds .exe on
 *   Windows.
 * - `naming`: the arguments and working folder that ask it for a branch name. Without it, no name
 *   is suggested for the agent.
 *
 * @typedef {{
 *   missing: () => string,
 *   missingInWsl: (distro: string) => string,
 *   localBinary?: (executable: (name: string) => string) => string,
 *   binary?: (names: { system: string, machine: string, executable: (name: string) => string }) => string[],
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
 *   take?: (...report: any[]) => boolean,
 * }} UsageTrackerRules
 * @typedef {{
 *   label: () => string,
 *   tracker: (dataDir?: string) => UsageTrackerRules,
 *   args: string[],
 *   converse: (read: { send: (message: object) => void, finish: (failure: string | null, result?: object) => void, now: () => number }) =>
 *     { start: () => void, receive: (message: any) => void },
 * }} UsageRules
 */

/**
 * The local MCP rules for agents with a wrapper. A draft-only agent has just setup help for a
 * manual client and can receive a first message for review. Whether a call, a message or a start
 * is allowed is decided by the shared modules (src/mcp/).
 *
 * - `keyEnv`: the variable of the key its wrapper proves itself with. `client`: what its processes'
 *   client is called, before '@worktabs'. `launchArgs`: what the wrapper puts before the agent's
 *   own arguments.
 * - `caller`: the conversation that made a request, with the store's row for it. The shared module
 *   checks that the row is this agent's, in the token's tab and run by its process. `awaitCaller`:
 *   waits for the wrapper to report which conversation made a tool call. Without it, a wrapper's
 *   reports are not taken.
 * - `processes`: [process ID, tab ID] of its processes that run now, for Settings.
 * - `delivery`: how a message reaches a conversation. Without it, none is sent. With `send`, it
 *   goes at once over the wrapper's delivery stream, without which there is nowhere to send it.
 *   Otherwise `inboxes` keeps the sessions' own inboxes, which the hook server's `event` fills. A
 *   message is posted there without review only when `policy` says 'accept'; else the person
 *   reviews it, in `words`.
 * - `messageText`: a first message's text as a draft gets it.
 * - `start`: starts a conversation with its first message, so that nobody has to submit a draft.
 *   It resolves false to leave the draft. `router` is the assignments (mcp/assignments.js), and
 *   `current` says whether the start may still happen.
 * - `settings`: the words of its card in Settings. `setup`: the help for another program that is
 *   set up like this agent.
 *
 * @typedef {{
 *   send?: (link: any, content: object, target: any) => Promise<any>,
 *   inboxes?: () => any,
 *   event?: string,
 *   policy?: (tab: any, app?: { server?: () => any }) => Promise<string>,
 *   post?: (inboxes: any, inbox: any, content: object, marker: string) => Promise<unknown>,
 *   words?: { attach: (params: object) => string, context: (params: object) => string, taken: () => string },
 * }} DeliveryRules
 *
 * @typedef {{
 *   keyEnv: string,
 *   client: string,
 *   launchArgs: (server: { name: string, url: string, tokenEnv: string }) => string[],
 *   caller: (sessions: any, holder: { tabId: string, procId: string }, message: any, tokens: any) => { id: string, session: any } | null,
 *   awaitCaller?: (tokens: any, holder: { tabId: string, procId: string }, message: any) => Promise<unknown>,
 *   processes: (sessions: any) => [string, string | undefined][],
 *   delivery?: DeliveryRules,
 *   messageText?: (text: string) => string,
 *   start?: (router: any, pending: any, prompt: string, current: () => boolean) => Promise<boolean>,
 *   settings: { allow: () => string, off: () => string, earlier: (count: number) => string, none: () => string },
 *   setup: { where: () => string, text: (endpoint: string, token: string) => string },
 * }} McpRules
 * @typedef {{ draftOnly: true, setup: McpRules['setup'] }} DraftMcpRules
 */

/**
 * The agent's logs of what its sessions used. Without it, no log folder is looked for, the
 * Dashboard needs a separate history reader and the Harness report does not list it.
 *
 * - `home`: its folder in the user's home, and the variable that names another one.
 * - `folders`: the folders under it that hold logs, which are .jsonl files.
 * - `isLog`: whether a file there is a log, by its name.
 * - `read`: the API calls in complete lines of one, keeping in `state` what later lines need, and
 *   the fix rounds into `prompts` (usage-logs.js).
 * - `splitsReplies`: one reply's usage comes on several lines, which may be read apart, so the
 *   last one counted is kept with the file, to move it (token-usage.js).
 * - `movesLogs`: it moves a log to another folder under the same name.
 * - `isOwnWorktree`: whether a folder (in lower case) is a worktree the agent made for itself,
 *   named after the repository.
 * - `harness`: the Harness report's counts of it (harness-record.js): the record's key that holds
 *   them by day, and the counts (the record's `counting`) a day needs from midnight to be
 *   compared. Without it, the report does not list the agent.
 *
 * @typedef {{
 *   home: { variable: string, folder: string },
 *   folders: string[],
 *   isLog: (name: string) => boolean,
 *   read: (chunk: import('../usage/usage-logs').LogChunk, state: any, resolve: import('../usage/usage-logs').Resolve | null,
 *     prompts: import('../usage/usage-logs').Prompt[]) => import('../usage/usage-logs').Call[],
 *   splitsReplies?: boolean,
 *   movesLogs?: boolean,
 *   isOwnWorktree?: (folder: string) => boolean,
 *   harness?: { daysKey: string, counters: string[] },
 * }} LogRules
 */

/** @typedef {(home: string, since: number, signal: AbortSignal) =>
 *   Promise<{ calls: import('../usage/usage-logs').Call[], failed: string[] }>} HistoryReader */

/** @type {Record<string, { conversations: ConversationRules, chat: ChatRules, cli?: CliRules, accounts?: AccountRules, usage?: UsageRules, mcp?: McpRules | DraftMcpRules, logs?: LogRules, history?: HistoryReader }>} */
const PROVIDERS = { claude: require('./claude'), codex: require('./codex'), antigravity: require('./antigravity') };

/** The module of the agent `id` names, or null for one Worktabs does not know. @param {unknown} id */
function providerOf(id) {
  return typeof id === 'string' && Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null;
}

/**
 * The rules for a Worktabs-launched MCP client. Draft-only agents never receive a key or token.
 * @param {unknown} id
 */
function mcpOf(id) {
  const mcp = providerOf(id)?.mcp;
  return mcp && !('draftOnly' in mcp) ? mcp : null;
}

/** Agents that can receive assignments, including drafts for review. */
const mcpTargets = () => Object.keys(PROVIDERS).filter(id => PROVIDERS[id].mcp);
const mcpAgents = () => Object.keys(PROVIDERS).filter((id) => mcpOf(id));

/** The agents with sign-ins of their own, which project accounts choose between. */
const accountAgents = () => Object.keys(PROVIDERS).filter((id) => PROVIDERS[id].accounts);

/** The account ids of a tab that chose none: each of those agents' standard sign-in. */
const standardAccounts = () => Object.fromEntries(accountAgents().map((id) => [id, '']));

/** Whether the agent's CLI is asked for branch names. @param {unknown} id */
const suggestsBranches = (id) => Boolean(providerOf(id)?.cli?.naming);

/**
 * The agents that keep logs, each with its rules, in the agents' order.
 * @returns {{ id: string, logs: LogRules }[]}
 */
function logAgents() {
  return Object.entries(PROVIDERS).flatMap(([id, { logs }]) => (logs ? [{ id, logs }] : []));
}

/**
 * Each of those agents' own folder, by id: the one its variable names in `env`, from `home`, else
 * its default there.
 * @param {Record<string, string | null | undefined>} env @param {string} home
 * @param {Pick<typeof import('path'), 'join' | 'resolve'>} paths of the system the folders are on
 * @returns {Record<string, string>}
 */
function logHomes(env, home, paths) {
  return Object.fromEntries(logAgents().map(({ id, logs }) => {
    const custom = env[logs.home.variable];
    return [id, custom ? paths.resolve(home, custom) : paths.join(home, logs.home.folder)];
  }));
}

/** The agents the Harness report counts, with where each one's counts are (LogRules' `harness`). */
function harnessAgents() {
  return logAgents().flatMap(({ id, logs }) => (logs.harness ? [{ id, ...logs.harness }] : []));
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

module.exports = { PROVIDERS, providerOf, conversationIdOf, mcpOf, mcpAgents, mcpTargets, accountAgents, standardAccounts, suggestsBranches, logAgents, logHomes, harnessAgents };
