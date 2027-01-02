# Adding an agent

An agent is a product such as Claude Code or Codex. Worktabs installs its VS Code extension and shows its conversations. Shared modules ask the agent's own module what it can do, so a new agent does not need everything those two have.

Start from [`test/support/sample-agent.js`](../../test/support/sample-agent.js), an agent with a chat panel, conversations and nothing else. [`test/sample-agent.test.js`](../../test/sample-agent.test.js) runs the shared modules with it.

## The module

Put it in `src/agents/<id>/index.js` and add it to `PROVIDERS` in [`src/agents/providers.js`](../../src/agents/providers.js). It is a plain object with a section for each area. The typedefs in that file say what every member does.

| Section | Required | Without it |
|---|---|---|
| `conversations` | Yes, with `handle` | |
| `chat` | Yes, with `extensionId` | |
| `cli` | No | Nothing is run for the agent, and no branch name is suggested. `accounts` and `usage` need it |
| `accounts` | No | No account menu. The agent keeps the sign-in it has |
| `usage` | No | No section in the usage footer |
| `mcp` | No | No key or token, no card in Settings, and no messages or starts from other conversations |
| `logs` | No | No JSONL usage in Dashboard, and the Harness report does not list it |
| `history` | No | No separate database reader for Dashboard. Use `logs` for JSONL files. |

In `conversations`, `handle` keeps its rows in the store. A row is listed when it has `conversation: true`. Every other member is optional.

| Without | What happens |
|---|---|
| `save` and `restore` | Rows are gone after a restart |
| `conversationId` | The row's own id resumes it |
| `transcript`, `subagents` | No transcript is followed, and no subagent rows show |
| `rolloutOf` | The progress of a long turn is not read from a log |
| `forgetProcess`, `retireProcess`, `enterState`, `rowFields` | The store does only what it does for every agent |

In `chat`, `ChatRules` says what is lost without each member. Check these first.

- `view`: without it, Worktabs does not recognize the panel in VS Code's secondary side bar, and in Code it stays on the right of the editor.
- `probe` and `confirm`: without both, nothing shows that a conversation is in view. A result that `handle` marks unread (`store.markUnread`) then stays unread until `handle` clears it, its process ends or the row is archived. Until then its tab is not suspended for being idle.

## Reports of its conversations

A conversation appears once the app calls `sessions.report(id, tabId, input, procId)`, which reaches `handle`. Claude Code reports by its hooks, and Codex by events that its wrapper reads from the app server. Both arrive at a route of the hook server ([`hooks.js`](../../src/conversations/hooks.js), handled in [`hook-events.js`](../../src/conversations/hook-events.js)). A new route also goes in `ROUTES` in [`wsl-agent.js`](../../src/wsl/wsl-agent.js) for tabs in WSL.

## Other places

| Where | What to add |
|---|---|
| `src/agents/agent-names.js` | Its `label` and `short` name |
| `src/agents/agents.js` | `extension` (the Marketplace id) and `pack`. In `managedAgentSettings`, any VS Code settings the app sets for it |
| `helper-extension/extension.js` | `CHATS.<id>` with `reveal`, `start` and `show`. An agent that cannot open a given conversation shows its chat and answers `{ opened: false }`. Bump the helper's version |
| `src/sidebar/icons.js`, `src/ui.css` | Its mark and color. Without them it has a speech balloon. A logo also needs its notice in `THIRD_PARTY_NOTICES.md` |
| `eslint.config.js` | Its name in `AGENT_NAME` and `AGENT_TABLES`, so lint keeps shared modules from naming it |
| `src/i18n/ja.json` | The Japanese of its new UI strings |

Some parts know only Claude Code and Codex. Change them if the new agent needs the same.

- `src/tabs/agent-launch-buttons.js`: hiding the agent's button above the editor, and the help text of that setting.
- `src/dialog/`: settings of the agent's own.
- `src/harness-view/usage-model.js`: model colors in Dashboard. Without them, its models are in "Other".
- `src/harness/team.js`, `src/harness/visualizer-tools.js`: what the pinned viewers read.
