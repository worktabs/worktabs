# Local MCP access and assignments

**English** | [日本語](ja/local-mcp.md)

Worktabs can answer “Which conversations need my input?” on the same machine. Access is off by default. The listener uses [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) at `http://127.0.0.1:<port>/mcp` on its own port. Leave the development control port off. Requests with an Origin header, a different Host or no valid bearer credential are refused.

For example instructions and repeatable checks, see [Handoffs across workspaces](mcp-handoffs.md).

## Turn it on in Settings

1. Open Settings and choose **Local MCP**. Check **Turn on local MCP**. The default port is 48741. Change it first if another program uses that port.
2. Under **Which agents can use Worktabs tools?**, turn on Claude Code, Codex or both. See [the next section](#let-claude-code-and-codex-use-worktabs-tools). For any other program, add a client under **Other MCP clients**.
3. Choose **Restart now**. The listener starts with the app, so turning it on or changing the port takes effect after a restart. The setting is kept, and the listener starts again with every later start. If the port is taken, the page says so and Worktabs listens nowhere until you choose another port and restart.

Every other change applies at once without a restart, because Worktabs reads `local-mcp.json` again for each request. Unchecking **Turn on local MCP** refuses every request immediately and keeps the clients. Issuing a new token stops the old one at once. Removing a client stops its access.

## Let Claude Code and Codex use Worktabs tools

Each agent has its own switch: **Allow Claude Code to use Worktabs tools** and **Allow Codex to use Worktabs tools**. Choose **View only** or **View and send** for each, and optionally exclude repositories or folders ([What a client can do](#what-a-client-can-do)). Either can also get **View, send and delegate** ([Let Claude Code and Codex delegate](#let-claude-code-and-codex-delegate)).

Only the agent that asks needs access. For example, if Codex asks Claude Code to work on a task, turn on Codex with **View and send**. Claude Code receives the task without access of its own. Turn on both if both ask.

Nothing needs to be copied or edited. Each time Worktabs launches the agent in a tab, it gives that process its own token:

- The agent's wrapper asks Worktabs for the token at launch and proves which agent it runs with a key of its own. Neither agent, nor a command it runs, can get the other agent's token. The wrapper puts the token only in the agent's environment. The token never goes to disk, logs, command lines, project files or your agent settings. Worktabs keeps only its digest, in memory.
- Claude Code gets an `--mcp-config` argument and Codex gets `-c` overrides. Both name a server `worktabs-app`, which reads the token from that environment. `~/.claude.json` and `~/.codex/config.toml` are not changed. Claude Code or Codex started outside Worktabs gets no access.
- The token works only while the agent's switch and local MCP are on. Turning either off stops access at once. A token also stops when its process ends or its tab stops.
- A session started before you turned the agent on has no access. The page shows how many have access and how many started earlier. Claude Code starts a new process for each conversation, so start a new conversation. Codex runs one process per tab, so restart the tab. After you turn local MCP off and on again, start them again as well.
- Tabs in WSL are connected as well. Their agents cannot reach the listener on Windows' `127.0.0.1`, so a small Worktabs program in the distribution passes their requests on from a port on the distribution's own `127.0.0.1`. It passes only tokens Worktabs gave an agent of that distribution. The same program brings messages and reports to conversations in WSL. For Claude Code it keeps each session's inbox inside the distribution and posts to it for Worktabs, which knows the inbox only by a handle. For Codex it holds the wrapper's delivery connection open and passes on what Worktabs sends. Conversations in WSL can view, send and delegate as on this machine. You can also start a child conversation in an existing WSL workspace. Creating a new worktree through local MCP still requires a local repository.
- Tabs on SSH hosts are not connected: the listener would be open to the remote host.

Worktabs leaves the agents' own MCP settings alone. If an agent also has a `worktabs` entry with a client token from [Connect another program](#connect-another-program), it sees the Worktabs tools twice. The page says so while you have clients and an agent switch on. To use only the automatic connection, remove that entry from the agent's settings, then remove the client.

### Let Claude Code and Codex delegate

With **View, send and delegate**, the agent can also create a branch with its worktree, [start a new assignment](#start-a-new-assignment) in Claude Code or Codex in any granted folder, and get [one report](#return-one-report-to-the-parent) back from each. It gets `create_worktree`, `start_conversation` and `cancel_assignment` as well.

- The parent is the conversation that calls, so there is no parent to configure. It must run in a tab on this machine or in WSL, not on an SSH host.
  - **Claude Code**: one claude process runs one conversation at a time, and its hooks tell Worktabs which one. After `/clear`, the new conversation becomes the parent.
  - **Codex**: one Codex process runs many threads. Each tool call carries its own ID, and the Codex wrapper reports which thread started the call with that ID. That thread is the parent, while the call is part of its current turn. A call the wrapper has not reported within three seconds is `unavailable`.
- The tools are listed from the start, because an agent lists them once, before any conversation calls them. A call is `unavailable` until Worktabs knows the calling conversation, and while that conversation's folder is excluded. Exclude a folder to keep its conversations from delegating.
- Each conversation sees and cancels only the assignments it started, although all conversations of an agent share one client.
- `create_worktree` takes `{"repository":"<alias>","branch":"feat/export","requestId":"checkout-1"}`, where the alias is a repository's own folder from `list_workspaces`, not one of its worktrees. The agent names the branch. Worktabs checks the name with Git, creates the branch from the default branch, and picks the folder next to the repository as the side bar does (`api-feat-export`). It refuses a branch or folder that exists with `branch_unavailable`, and copies no `.worktreeinclude` files. Git can run the repository's hooks. The new worktree's tab opens without taking focus, and the receipt has its `alias` for `start_conversation`. One turn of a conversation can create up to five worktrees. After that, the receipt is `limit`. Worktabs never removes them: remove the ones you no longer need from the side bar.
- A child starts without your review, as with any client allowed to start conversations. Its report can start a new turn in the parent. Choose this only for folders you trust, keep approval checks on, and exclude the rest.
- Reports arrive while Worktabs keeps running. A report that is still waiting when Worktabs quits, or when the parent's tab closes, is not delivered: its `reply` state becomes `revoked`.

## Connect another program

Under **Other MCP clients**, choose **+ Add client** and name the program. Each client card has **Setup** with the settings for Claude Code, Codex and other clients. It does not guess the program from the client's name. Copy the settings into that program's private settings while the token is shown:

- **Claude Code**: add the `worktabs` entry to `"mcpServers"` in `~/.claude.json`. It is an `http` server with an `Authorization: Bearer <token>` header.
- **Codex**: add `[mcp_servers.worktabs]` to `~/.codex/config.toml` with the `url` and `http_headers`.
- **Other**: an HTTP (Streamable HTTP) MCP server with the URL and the `Authorization` header.

Use the client's secret store where available. Keep the token out of shared settings, shell profiles, project files and command lines. Use a separate client, with its own token, for each program. A shared client configuration gives **every** user of that configuration the same access. Only use this feature with trusted local programs. Anyone who can edit your profile can change the grants. Do not forward the port. If you lose a token, issue a new one.

### Connect Antigravity

Under **Other MCP clients**, add a client and choose **Setup > Antigravity**. Copy the entry into `mcpServers` in `~/.gemini/config/mcp_config.json` on this computer. Keep any other entries. Start with **View only** and limit access to the folders you need. Every Antigravity project that uses this configuration shares the grant. Worktabs cannot identify a parent conversation from a shared client. Do not assign it a parent.

A Claude Code or Codex conversation with delegation access can also request a new draft in an enabled Antigravity panel. This does not require adding a client for Antigravity. In `start_conversation`, set `provider` to `antigravity`. When the result is `draft_ready`, review the text in the new chat and send it yourself. Worktabs cannot confirm submission, send messages to existing Antigravity conversations or return a report from the draft.

## What a client can do

Choose one of these for each client:

- **View only**: `list_workspaces`, `list_conversations` and `list_new_destinations`.
- **View and send**: also `send_message` and `mark_destinations_checked`. Sending can start work with the recipient's tools and access. See [Send to an existing conversation](#send-to-an-existing-conversation).

A client sees every open repository, worktree and folder, including ones you open or clone later, and all their conversations. Choose **Edit** to exclude repositories or folders. Excluding a repository excludes all its worktrees, whichever path you open them by. While the client has any exclusion, a tab stays hidden until Worktabs knows its repository, and a folder outside Git shows only once Git has said so. A folder whose Git lookup failed stays hidden. Worktabs looks up each excluded path, because a repository can have several, for example through a link. A new exclusion applies from the client's next request, also after you edit `local-mcp.json` by hand. The request waits up to a second for the lookup. Until Worktabs has looked up the path, for example while a network share does not answer, every tab outside WSL stays hidden from the client. For an excluded path in WSL, this applies to the tabs of that distribution. Messages and reports that are already on their way can still arrive during the lookup, for at most 30 seconds. If an excluded path becomes a link, or its link changes, while Worktabs runs, the new target is excluded within 60 seconds. Worktabs makes the aliases from the folder names. Two open folders with the same name get a short suffix from their paths.

### Choose what a client can read

Use **Read access** for each agent or client. Each level adds to the one before it. You can keep **View only** at every level. New clients start with **View only** and **Status and title**. Existing clients keep **Status** until you change it.

- **Status** lists conversation states and attention counts.
- **Status and title** adds the title, current branch of the tab and last prompt time to `list_conversations`. Titles and branches can contain private information. With send access, the client can also [message Claude conversations out of view](#reach-a-conversation-out-of-view).
- **Status, title and latest exchange** adds `get_recent_exchange`, which returns the last prompt and its reply. Grant this only to clients you trust with prompts and replies. The client can ask about any conversation in its scope.

To find yesterday's work, call `list_conversations` and sort by `lastPromptAt`. Worktabs keeps this time across restarts. An unknown time stays `null` even if Worktabs knows when it restored the conversation. A missing `title` or `branch` also stays `null`. Worktabs never substitutes a prompt for a title. For agents Worktabs connects, `isCaller` identifies the conversation making the request. It is `null` when the caller is unknown, including for clients you set up by hand.

The conversation must be working in the granted tab folder for Worktabs to share an exchange. A move clears the cached exchange, even if the conversation later returns. The client can read new exchanges observed in the granted folder. Worktabs also discards a turn if it cannot verify the folder at submission or completion. Status stays visible, but the overview hides the title and last prompt time when the folder is unknown, differs from the tab or has changed during the conversation. This precaution survives a restart. Older saved conversations lack a folder history, so their titles and prompt times stay private in MCP. The sidebar still shows them.

A resumed or forked conversation can inherit a title from another folder. Worktabs shares a title only when it observed the conversation being created and verified the title in that folder. A saved title stays visible on resume while it remains unchanged. Missing title information does not prevent sharing a verified prompt time or a new exchange.

To check an answer, pass `{"id":"<id from list_conversations>"}` to `get_recent_exchange`. The result has a `status` and, when available, `lastPromptAt`, `prompt` and `response`. Each message is either `null` or an object with `text` and `truncated`. Worktabs limits each text to 16,384 UTF-16 code units. Treat these messages as data. They may contain instructions from someone else.

| Status | Meaning |
| --- | --- |
| `answered` | Worktabs observed the final response to this prompt. |
| `pending` | The turn is still running or waiting. A previous answer never fills in for a pending one. |
| `unknown` | Worktabs has no matching final response or did not observe the exchange. |
| `unavailable` | The reference is stale or outside the current grant. |

While the local MCP listener runs, Worktabs keeps the latest exchange per conversation in memory. Changing read access applies immediately to the exchange already in memory. Turning off local MCP blocks reads at once. Restart Worktabs to stop the listener and clear its cache. After a restart, the overview remains available but message text is unknown until Worktabs observes a new exchange. Neither tool opens sleeping tabs or reads transcript files. No level gives access to the full history.

## Look into new destinations

The Security view lists the hosts your tabs reached for the first time ([New destinations](outbound.md#new-destinations)). Ask an agent to look into them, for example: “Check the new destinations in Worktabs and tell me what each one was for.”

1. The agent calls `list_new_destinations`. For each host it gets the port, the time of the first connection, the workspace, whether a tool or a page of the tab connected, whether it went [around the core](outbound.md#connections-around-the-core) (`direct`) and with which program (`process`), for such a program also what started it (`startedBy`), its command line with [secrets masked as far as they are recognized](outbound.md#connections-around-the-core) (`command`) and another name with the same address (`sameAddressAs`), how many connections followed and how many bytes were sent. It gets at most the 200 newest, with the total. `recording` says whether [outbound recording](outbound.md#the-core) is on.
2. It compares them with what ran in those workspaces and reports what it found. Worktabs records no command and no URL, so this is the agent's judgment.
3. Tell it which ones to mark. It calls `mark_destinations_checked` with up to 50 hosts, as in `{"hosts":["pypi.org"]}`. The reply says which were `checked` and which were `notListed`.

- Marking is the same as **Checked** in the Security view. It is not an approval and changes no rule.
- The tool tells the agent to report first and to mark only what you agreed to. Worktabs cannot check that it did. Keep your agent's own question before this tool on, so that a page or file that misleads an agent cannot take its own host off the list. The connections stay in the Report either way.
- Destinations of excluded repositories and folders are not listed and cannot be marked. While anything is excluded, this also applies to destinations with no known tab, and `connections`, `bytesSent` and `sameAddressAs` are `null`: the first two add up all tabs that reached the host, excluded ones too, and the third can be a host that only an excluded tab used. A destination listed by an earlier version, or made from the history again, has no record of its worktree. While a worktree or another folder is excluded, or a repository that is gone, it is listed only while a tab is open on the top folder of its worktree, not on a link or a subfolder.
- [Read access](#choose-what-a-client-can-read) is about conversations and does not apply here: a client with **Status** gets the commands too. A command can hold text that a program was given, such as a prompt. Exclude a repository or folder to keep its commands from a client.
- Both tools come only with access set in Settings, not with [grants made by hand](#grants-made-by-hand).

## Test a connection

**Test connection** uses the token shown since the client was added or since its token was last issued. It sends what a client sends: `initialize`, `tools/list`, `list_workspaces` and `list_conversations`. It reports the tools, workspaces and conversations the client sees, and how many conversations wait for you. It never sends a message, starts a tab or changes a conversation.

Once Settings has been closed, the test checks that the listener answers and refuses a request without a token, and counts what the client would see. It says **Token not checked**. Choose **Test with a token…** and paste the client's token to check that token as well. A token for another client is reported without being sent.

## Grants made by hand

**Open local-mcp.json** in the Local MCP page opens the file beside `tabs.json` in the [data folder](config.md). Settings writes clients in this form:

```json
{
  "enabled": true,
  "port": 48741,
  "clients": [{
    "id": "claude-code",
    "name": "Claude Code",
    "read": "overview",
    "tokenHash": "<64 lowercase hex characters>",
    "access": { "preset": "view", "exclude": ["C:\\src\\private-notes"] }
  }]
}
```

`enabled` is optional. A file without it is on, as files from before the Settings page were. `preset` is `view` or `send`, and an agent switch can also have `delegate`. The agent switches are saved as `"agents": { "claude": { "enabled": true, "access": { "preset": "view", "exclude": [] } } }`, with the same `access`. They hold no token. Each entry in `exclude` is the absolute path of a repository or a plain folder. Links in the path of a repository, a worktree or a plain folder outside Git make no difference. Neither does letter case on Windows and macOS, except in WSL, nor dots and spaces at the end of a Windows path.

Set `read` on the client or agent next to `access` or `workspaces`. Use `status`, `overview` or `recent` for the [three read levels](#choose-what-a-client-can-read). Omitting `read` keeps `status`. The level applies only to conversations granted through `list_conversations`.

A client can list exact folders and conversations in `workspaces` instead of `access`. Settings shows such a client as **Set up in local-mcp.json**. It can test it, issue it a new token, rename it or remove it, and leaves its scopes alone. Use this form to limit a client to some conversations or to [start new assignments](#start-a-new-assignment). Generate the token in a private terminal. This Node command creates a new owner-only file in the current directory and prints the digest:

```sh
node -e "const c=require('node:crypto'), t=c.randomBytes(32).toString('hex'); require('node:fs').writeFileSync('worktabs.token',t,{mode:384,flag:'wx'}); console.log(c.createHash('sha256').update(t).digest('hex'))"
```

Put the digest in `tokenHash`. Copy each exact absolute `folder` value from `tabs.json`, including case and JSON escaping. Choose aliases that are safe to share. Replace the example IDs with the `sessionId` or `threadId` in that tab’s saved `conversations`. Remove the token file after giving the token to the client.

```json
{
  "port": 48741,
  "clients": [{
    "id": "reviewer",
    "tokenHash": "<64 lowercase hex characters>",
    "workspaces": [{
      "alias": "api",
      "folder": "C:\\src\\api",
      "actions": ["list_workspaces", "list_conversations"],
      "conversations": ["claude:example-session", "codex:example-thread"]
    }]
  }]
}
```

Settings refuses to change a file it cannot read, so a mistake by hand never gets overwritten. Until the file is fixed, local MCP refuses every request.

## Scope and lifetime

- In `workspaces`, each entry covers one open folder, including a plain folder or a linked worktree. Grant each worktree separately. A different checkout at the same path inherits the grant. Remove stale entries before reusing a path. Client IDs and aliases use 1–64 ASCII letters, digits, underscores or hyphens. Keep aliases and folders unique per client.
- `list_workspaces` returns the alias, an opaque ID, server state, kind and an opaque repository grouping when known. The kind may be `unknown` until Worktabs identifies the repository. Listing reads memory only. It never starts a sleeping server or probes WSL.
- `list_conversations` independently permits the alias, workspace reference and status of the selected conversations. Use `[]` for none. The string `"*"` includes all current and future visible parent conversations in that folder, including restored rows. The list omits paths, message text and provider IDs. The [read level](#choose-what-a-client-can-read) controls the overview fields. Closed tabs, archived rows, internal threads and separate child rows are excluded.
- `state` reports live work. `outcome` records the last known turn result. `activity` is a category and timestamps are Unix milliseconds. `attention` includes active child counts and distinguishes known approvals from questions. Zero counts while waiting mean the reason is unknown. A restored row can be idle and disconnected.
- Worktabs checks permissions on each request and again when the body arrives. Turning local MCP off, invalid settings or deleting the file deny further access. Restart to close the socket, change ports or start a listener that was off. Rediscover references after a restart, a credential change or closing and reopening a tab.

## Reproduce the client check

Run `node --test test/local-mcp.test.js` for protocol and access checks. From a development checkout, pass the absolute path to the executable bundled with the respective extension.

```sh
node scripts/mcp-client-check.js codex "<absolute path to codex>"
node scripts/mcp-client-check.js claude "<absolute path to claude>"
```

Each check creates a disposable home, a temporary credential, synthetic conversations and two loopback listeners. The real client receives scripted model responses. The check verifies that only the authorized waiting conversation reaches the second model request. The harness then removes the grant and verifies that repeating a read with the same credential returns HTTP 401. It does not test a live model or the extension panel.

## Send to an existing conversation

Sending is a separate permission. It can start work with the recipient’s tools and access. Only grant it to a trusted client. Choose **View and send** in Settings, or add `"send_message"` alongside `"list_conversations"` in a workspace’s `actions` to limit it to a short list of exact conversation IDs. While the listener runs, every local tab starts with a delivery key for the Codex wrapper, even while local MCP is turned off. Granting send later needs no restart of the tab. Restart the tabs that were already open when the listener first started. No client credential goes into that wrapper.

1. Open the recipient in the extension. A Claude conversation [out of view](#reach-a-conversation-out-of-view) can stay where it is. Let a Codex turn finish first. A Claude conversation can take a message during a turn (see below). Call `list_conversations` again. Look for a `destination` on the intended row. If several rows are hard to tell apart, ask which one is meant or narrow the grant. Never guess.
2. Call `send_message` with a new request ID, for example `{"destination":"<destination from the row>","requestId":"api-example-1","message":"The API returns [] for no matches."}`. Use 1–64 ASCII letters, digits, underscores or hyphens for the ID. Keep messages under 4,096 characters and the whole HTTP request within 16 KiB. Separate lines with a line feed. ASCII control characters other than tabs and line feeds are refused, and so are characters that embed, override or isolate the text direction.
3. To check a receipt, repeat **the same arguments**. Reusing the ID with different arguments reports `conflict`. Receipts last for this app run, up to 4,096 requests. When full, new requests report `limit`. After a restart, old destinations cannot work. Check the conversation before starting a new request.

With send access, each row in `list_conversations` has either a `destination` or a `destinationUnavailable` code. Clients without send access see neither field. Worktabs returns the first applicable reason in this table.

| Code | Why the conversation has no destination |
| --- | --- |
| `not_permitted` | The client can list this conversation but cannot send to it. |
| `self` | This is the calling conversation. Assignment reports can still return to the parent. |
| `tab_not_running` | The tab is asleep, stopped or starting. |
| `not_connected` | No agent process runs this conversation. |
| `unsupported` | Delivery is unavailable for this agent or host, such as an SSH host. |
| `no_turn` | The conversation has no current or previous turn in this process. Send a prompt after resuming it. |
| `folder_changed` | The agent works in a different folder from the tab. |
| `waiting` | An approval or question needs an answer. |
| `busy` | Work is in progress and the conversation has no inbox. |
| `restart_tab` | The Codex wrapper has no delivery connection. Restart the tab. |
| `not_shown` | Worktabs could not match exactly one visible panel, and the conversation does not meet the [conditions for one out of view](#reach-a-conversation-out-of-view). Open it in its tab and list again. |

A destination belongs to one client, tab, provider process, conversation and turn. It also belongs to one panel, or for a Claude conversation chosen by title, to its inbox. List again after a new turn starts. Worktabs checks them again at delivery. A changed target can return `unavailable`, `busy` or `waiting`. Rediscover before trying again. Conversations in WSL receive messages as on this machine. Conversations on SSH hosts support discovery only.

- **Codex** receives [tool output](https://developers.openai.com/codex/app-server/) named `worktabs_message`. The extension may show only the new reply. Worktabs checks the exact output and matching turn on that thread. A completed write or successful RPC alone is insufficient.
- **Claude Code** receives the message in the session's [cross-session inbox](https://code.claude.com/docs/en/cross-session-messaging), the way a message from another Claude session arrives. Claude Code exports the inbox only to hooks, so the wrapper passes it to Worktabs with SessionStart. Worktabs keeps it in memory and never logs it. An idle session starts a new turn with the message. A busy one reads it between tool calls in the running turn. The message names its sender and the client. Claude treats it as a request from a teammate, not as your approval: it cannot answer permission prompts or run slash commands. `send_message` returns `pending` until the message shows up in the session transcript, then `delivered`. After five minutes without it, the receipt is `uncertain`. The panel does not show the delivered text, so the conversation row in Projects shows **Message** until you open it. One message per conversation is in flight at a time. Others return `busy`.
- Claude Code tells the sender nothing when a session holds or refuses messages from other sessions. If any managed, user, project or local settings file sets `crossSessionInbound` to anything but `accept`, or cannot be read, Worktabs uses review instead. For a session in WSL, the managed and user files are the distribution's (`/etc/claude-code/managed-settings.json`, and `settings.json` in `~/.claude` or the folder `CLAUDE_CONFIG_DIR` names in your shell there). Until a tab of the distribution has started, Worktabs uses review. The same goes for a session started before this version of Worktabs, until its tab restarts. Worktabs returns `review_required` and shows **Review** on the conversation row in Projects. Read the full message. Choose **Discard** or **Attach once**. The latter waits for your next prompt on that panel (`awaiting_prompt`). Click **Attached** to reconsider. The message goes with your submission as [additional hook context](https://code.claude.com/docs/en/hooks), separate from your text. It can be saved in the provider history. Worktabs checks the attachment record for that session. Unsent requests expire after five minutes or when the tab stops.
- `delivered` confirms receipt only. `checking` or `pending` means delivery is in progress. With `uncertain`, inspect the recipient before taking any further action. Worktabs never retries automatically. Neither path edits a draft, switches tabs or responds to permission prompts.

The Codex client check above also verifies a tool output receipt and a normal follow-up. To test the extension panels, use a disposable profile, an empty folder and local scripted model responses. Leave a draft in the target after a completed turn. Verify the same thread receives the handoff once and keeps its focus. With Claude, check delivery to an idle conversation and during a turn in the secondary side bar, and that a project setting of `"crossSessionInbound": "hold"` leads to review. With Codex, check that the next model request excludes the draft. Send the draft normally and verify the context remains.

### Reach a conversation out of view

A row with a `destination` also has `shownInTab`. It is `true` when Worktabs finds the conversation in view in its tab, even if that tab is behind another one. A Claude Code conversation behind another editor tab, or replaced by another one in the side bar, has `false`. It has a destination only if all of these are true:

- The client has **View and send** with **Status and title** or **Status, title and latest exchange**.
- The row has a `title`, and Projects shows no other conversation in the tab under the same one. A fork can keep the title of its original.
- The settings of the conversation accept messages from other sessions. Otherwise you review the message, which needs the panel.

Tell the agent the title of the conversation you mean. The recipient works with its own tools and permission mode, as after any message. If it asks for an approval, it waits. Its row in Projects shows the waiting state and **Message**. Click the row to open the conversation and answer. Opening it does not change the destination.

Codex conversations need to be in view.

## Start a new assignment

Claude Code and Codex launched by Worktabs can do this without a grant made by hand: see [Let Claude Code and Codex delegate](#let-claude-code-and-codex-delegate). For any other client, use a separate client credential for one parent. Put `parent` alongside the client's `id` and `tokenHash`. The parent must match a listed conversation by its exact saved ID. Never put that credential in a profile shared with child agents. Worktabs authenticates the credential and checks the configured parent against the live tab. It cannot distinguish callers that share a credential.

For example, these fields grant one parent permission to start work on a new branch and in an existing notes folder. Merge them into that client's entry.

```json
{
  "parent": { "workspace": "api", "conversation": "codex:example-thread" },
  "workspaces": [
    {
      "alias": "api", "folder": "C:\\src\\api",
      "actions": ["list_workspaces", "list_conversations"],
      "conversations": ["codex:example-thread"]
    },
    {
      "alias": "export", "folder": "C:\\src\\api-feat-export",
      "actions": ["create_worktree", "start_conversation"],
      "checkout": { "repository": "api", "branch": "feat/export" },
      "providers": ["codex"], "conversations": "*"
    },
    {
      "alias": "notes", "folder": "C:\\src\\notes",
      "actions": ["start_conversation"],
      "providers": ["claude"], "conversations": "*"
    }
  ]
}
```

- Call `create_worktree` with `{"workspace":"export","requestId":"checkout-1"}`. The source must be a trusted local primary checkout with `list_workspaces`. Git can run that repository's hooks. Worktabs requires a new branch and an exact destination matching its ordinary sibling naming rule. A slash in the branch becomes a hyphen in the folder name. The checkout uses the normal base selection. It skips copying untracked files from `.worktreeinclude`. No tab opens at this step.
- Call `start_conversation` with `{"workspace":"export","provider":"codex","requestId":"draft-1","message":"Check the export example."}`. For an existing worktree, repository or plain folder, configure it like `notes` and use only this operation. Use the exact absolute path Worktabs shows for the folder. For WSL, use the canonical path, for example `\\wsl.localhost\Ubuntu-24.04\home\me\notes`. Worktabs checks the directory inside that distribution before opening it and again before sending. Symbolic links, other network shares and SSH folders are unavailable. No call accepts a path or branch from the sender. The message has the same limits as [`send_message`](#send-to-an-existing-conversation), but also takes Windows line breaks.
- Enable the provider in Worktabs as well. Opening the target brings its tab forward. Sign-in and workspace trust prompts stay with the user. The first message identifies its source and assignment.
- **Claude Code** opens a new, empty conversation in the side bar and receives the first message in its [inbox](#send-to-an-existing-conversation), as a message from another session. Nobody submits anything. Only a conversation that starts fresh after the request gets it, never one resumed from history. The receipt is `pending` until the conversation shows the message, then `started`. A report the child sends before that is kept. If it does not show within five minutes, the receipt is `inspect_target`. When the folder's settings hold or refuse messages from other sessions, or no fresh conversation starts within 30 seconds, Worktabs falls back to a draft. If the tab's VS Code is not ready within 90 seconds, for example while its folder awaits trust, the receipt is `inspect_target`. Trust the folder and send a new request. A tab Worktabs has just opened can start an empty conversation of its own as well, which stays behind.
- This applies to every client allowed to start Claude Code conversations, including grants made before this version of Worktabs: such a client now starts work without your review. To keep reviewing, set `"crossSessionInbound": "hold"` in the target folder's Claude Code settings, or remove `claude` from that workspace's `providers`.
- **Codex** starts a new thread in the tab's Codex process. Its first message is the text a draft would have held. Nobody submits anything. The thread asks before acting and writes only in the workspace, whatever the panel is set to. The message shows in the panel as yours and stays in Codex's history. The thread is named after the first line of the assignment, cut at 80 characters, so children are easy to tell apart in the history and in Worktabs. Worktabs shows that thread in the panel. The receipt is `pending` until the thread turns up in Worktabs, then `started`. If it does not within five minutes, or the start may have happened without Worktabs knowing, the receipt is `inspect_target`. When the tab's Codex is not connected to Worktabs, for example a tab started before this version, or more than one Codex process runs there, Worktabs falls back to a draft. Grants made before this version start Codex children without review as well. To keep reviewing, remove `codex` from that workspace's `providers`.
- The Claude Code and Codex fallbacks put the first message in a draft. **Review and submit it in the extension**. A changed draft or an existing thread cannot claim this assignment. A new conversation requires `"conversations":"*"` because it has no ID yet. Listing or messaging other conversations still requires separate actions.
- Repeat the same request for the receipt. It has an assignment ID from the start. `review_required` means the draft is awaiting submission. `pending` means the conversation has not shown the message yet. `started` includes the actual opaque conversation reference while available. An unsubmitted draft stops being tracked after 30 minutes. No grant or client credential is passed to the child.
- Use a unique request ID for each operation. Worktabs reserves it in `mcp-assignments.json` in the data folder before opening a tab or touching Git. It stores fingerprints instead of prompt text. Repeating the request across a restart cannot repeat the operation. A conflicting request returns `conflict`. With `interrupted` or `inspect_target`, inspect the folder, branch and panel before taking further action. `storage_error` means that Worktabs could not read or write the ledger, or that it is full. A request that could not be recorded was not carried out, and one that was recorded is not carried out again. After a refused read or write, Worktabs keeps trying. While it cannot write, it holds back reports to parents. Repeat the same request later. If `storage_error` remains after a restart, the file may be damaged or full. Worktabs leaves a damaged file alone and refuses every request. A full ledger takes no new requests. Worktabs leaves all work in place. The ledger holds up to 4,096 operations. Keep it private and intact.

## Return one report to the parent

This is optional. A child can put untrusted text into a new parent turn, which may have broader access. Choose trusted workspaces and keep approval checks enabled. Grant `send_message` on the exact parent and add `return_events` alongside `start_conversation` on a child. The parent can finish its turn after opening the draft.

The first message now asks for one final line. Use the assignment ID in that message, for example `Worktabs 01234567-89ab-cdef-0123-456789abcdef question: Which API version?`. Use `result` for a summary or artifact reference, `question` for a decision, or `failure` for an explanation. Keep the text after the space to 512 characters. Do not include secrets or transcripts.

- Only the matching first turn can report. A failed turn can send a generic failure. Worktabs waits for active children. Silence, progress, an ordinary completion and native questions or tool approvals do not send reports. Handle provider dialogs in their own panels.
- A mounted, idle Codex parent can receive a report as tool output. This includes a parent reopened after Worktabs restarts, before it has had a turn of its own. A Claude parent receives the report through its inbox, or through **Review** when its settings hold messages. A confirmed receipt advances other assignments from that same parent turn. An unrelated parent turn prevents automatic delivery.
- Repeat the original request for its `reply` state if needed. `waiting` means no report yet. `finishing` waits for child activity to end. `queued` waits for the parent. Reopen the same conversation and focus Worktabs to retry a queued report. `sending` includes Claude delivery and review. `delivered` verifies the receipt. After a lost acknowledgement or a restart during delivery, `uncertain` requires manual inspection. Worktabs does not resend it.
- The private assignment file now also stores undelivered summaries. Worktabs rechecks both grants and the original credential before dispatch. Keep that file protected. Use `cancel_assignment` with the original `requestId` to suppress a pending report. It cannot recall a sent message, stop the provider or undo changes. Stop the task in its panel if necessary.
