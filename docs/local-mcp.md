# Local MCP access and assignments

Worktabs can answer “Which conversations need my input?” on the same machine. Access is off by default. The listener uses [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) at `http://127.0.0.1:<port>/mcp` on its own port. Leave the development control port off. Requests with an Origin header, a different Host or no valid bearer credential are refused.

For example instructions and repeatable checks, see [Handoffs across workspaces](mcp-handoffs.md).

## Give one client access

1. Pick an unused local TCP port. Generate a different random credential per client in a private terminal. This Node command creates a new owner-only file in the current directory and prints the digest. Use a private folder outside any project or synced directory. On Windows restrict its permissions to your account.

   ```sh
   node -e "const c=require('node:crypto'), t=c.randomBytes(32).toString('hex'); require('node:fs').writeFileSync('worktabs.token',t,{mode:384,flag:'wx'}); console.log(c.createHash('sha256').update(t).digest('hex'))"
   ```

2. Create `local-mcp.json` beside `tabs.json` in the [data folder](config.md). Save it as UTF-8. Put the printed digest in `tokenHash`. Copy each exact absolute `folder` value from `tabs.json`, including case and JSON escaping. Choose aliases that are safe to share. Replace the example IDs with the `sessionId` or `threadId` in that tab’s saved `conversations`.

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

3. Restart Worktabs. In the intended client’s private MCP settings, add an HTTP server named `worktabs` at `http://127.0.0.1:48741/mcp` with an `Authorization` header of `Bearer <contents of worktabs.token>`. Use the client’s secret store where available. Keep credentials out of shared settings, shell profiles, project files and command lines. Remove the temporary token file after provisioning the client. Worktabs uses the digest only. It never configures other clients for you.
4. Ask that client to call `list_conversations` and show rows with `attention.state` equal to `waiting`. A new client needs a separate entry and credential. A shared client configuration gives **every** user of that configuration the same grant. Only use this feature with trusted local programs. Anyone who can edit your profile can change the grants. Do not forward the port or connect while Worktabs is stopped.

## Scope and lifetime

- Each entry covers one open folder, including a plain folder or a linked worktree. Grant each worktree separately. A different checkout at the same path inherits the grant. Remove stale entries before reusing a path. Client IDs and aliases use 1–64 ASCII letters, digits, underscores or hyphens. Keep aliases and folders unique per client.
- `list_workspaces` returns the alias, an opaque ID, server state, kind and an opaque repository grouping when known. The kind may be `unknown` until Worktabs identifies the repository. Listing reads memory only. It never starts a sleeping server or probes WSL.
- `list_conversations` independently permits the alias, workspace reference and status of the selected conversations. Use `[]` for none. The string `"*"` includes all current and future visible parent conversations in that folder, including restored rows. The response omits paths, titles, prompts, transcripts and provider IDs. Closed tabs, archived rows, internal threads and separate child rows are excluded.
- `state` reports live work. `outcome` records the last known turn result. `activity` is a category and timestamps are Unix milliseconds. `attention` includes active child counts and distinguishes known approvals from questions. Zero counts while waiting mean the reason is unknown. A restored row can be idle and disconnected.
- Edit the file to remove a grant or rotate a digest. Worktabs checks permissions on each request and again when the body arrives. Invalid settings or deleting the file deny further access. Restart to close the socket, change ports or start a listener that was off. Rediscover references after a restart, a credential change or closing and reopening a tab.

## Reproduce the client check

Run `node --test test/local-mcp.test.js` for protocol and access checks. From a development checkout, pass the absolute path to the executable bundled with the respective extension.

```sh
node scripts/mcp-client-check.js codex "<absolute path to codex>"
node scripts/mcp-client-check.js claude "<absolute path to claude>"
```

Each check creates a disposable home, a temporary credential, synthetic conversations and two loopback listeners. The real client receives scripted model responses. The check verifies that only the authorized waiting conversation reaches the second model request. The harness then removes the grant and verifies that repeating a read with the same credential returns HTTP 401. It does not test a live model or the extension panel.

## Send to an existing conversation

Sending is a separate permission. It can start work with the recipient’s tools and access. Only grant it to a trusted client. Prefer a short list of exact conversation IDs. Add `"send_message"` alongside `"list_conversations"` in the selected workspace’s `actions`. Restart the tab’s local server after enabling delivery so the Codex wrapper can join. No client credential goes into that wrapper.

1. Open the recipient in the extension and allow its current turn to finish. Call `list_conversations` again. Look for a `destination` on the intended row. If several rows are hard to tell apart, narrow the grant. Never guess by title or response text.
2. Call `send_message` with a new request ID, for example `{"destination":"<destination from the row>","requestId":"api-example-1","message":"The API returns [] for no matches."}`. Use 1–64 ASCII letters, digits, underscores or hyphens for the ID. Keep messages under 4,096 characters and the whole HTTP request within 16 KiB.
3. To check a receipt, repeat **the same arguments**. Reusing the ID with different arguments reports `conflict`. Receipts last for this app run, up to 4,096 requests. When full, new requests report `limit`. After a restart, old destinations cannot work. Check the conversation before starting a new request.

A destination belongs to one client, tab, panel, provider process, conversation and prior turn. Worktabs checks them again at delivery. An unseen panel, a sleeping tab, a changed working folder, a disconnected process or a pending decision can leave the destination absent. A changed target can return `unavailable`, `busy` or `waiting`. Rediscover before trying again. WSL and SSH support discovery only.

- **Codex** receives [tool output](https://developers.openai.com/codex/app-server/) named `worktabs_message`. The extension may show only the new reply. Worktabs checks the exact output and matching turn on that thread. A completed write or successful RPC alone is insufficient.
- **Claude Code** would display a direct message as human input. Worktabs returns `review_required` and shows **Review** on the conversation row in Explorer. Read the full message. Choose **Discard** or **Attach once**. The latter waits for your next prompt on that panel (`awaiting_prompt`). Click **Attached** to reconsider. The message goes with your submission as [additional hook context](https://code.claude.com/docs/en/hooks), separate from your text. It can be saved in the provider history. Worktabs checks the attachment record for that session. Unsent requests expire after five minutes or when the tab stops.
- `delivered` confirms receipt only. `checking` or `pending` means delivery is in progress. With `uncertain`, inspect the recipient before taking any further action. Worktabs never retries automatically. Neither path edits a draft, switches tabs or responds to permission prompts.

The Codex client check above also verifies a tool output receipt and a normal follow-up. To test the extension panels, use a disposable profile, an empty folder and local scripted model responses. Leave a draft in the target after a completed turn. Verify the same thread receives the handoff once and keeps its focus. With Claude, check that nothing is delivered before review and submission. With Codex, check that the next model request excludes the draft. Send the draft normally and verify the context remains.

## Start a new assignment

Use a separate client credential for one parent. Put `parent` alongside the client's `id` and `tokenHash`. The parent must match a listed conversation by its exact saved ID. Never put that credential in a profile shared with child agents. Worktabs authenticates the credential and checks the configured parent against the live tab. It cannot distinguish callers that share a credential.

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
- Call `start_conversation` with `{"workspace":"export","provider":"codex","requestId":"draft-1","message":"Check the export example."}`. For an existing worktree, repository or plain folder, configure it like `notes` and use only this operation. Use canonical absolute local paths. No call accepts a path or branch from the sender.
- Enable the provider in Worktabs as well. Opening a first draft brings the target tab forward. Sign-in and workspace trust prompts stay with the user. The first draft identifies its source and assignment. **Review and submit it in the extension**. A changed draft or an existing thread cannot claim this assignment. A new conversation requires `"conversations":"*"` because it has no ID yet. Listing or messaging other conversations still requires separate actions.
- Repeat the same request for the receipt. It has an assignment ID from the start. `review_required` means the draft is awaiting submission. `started` includes the actual opaque conversation reference while available. An unsubmitted draft stops being tracked after 30 minutes. No grant or client credential is passed to the child.
- Use a unique request ID for each operation. Worktabs reserves it in `mcp-assignments.json` in the data folder before opening a tab or touching Git. It stores fingerprints instead of prompt text. Repeating the request across a restart cannot repeat the operation. A conflicting request returns `conflict`. With `interrupted`, `inspect_target` or `storage_error`, inspect the folder, branch and panel before taking further action. Worktabs leaves all work in place. The ledger holds up to 4,096 operations. Keep it private and intact.

## Return one report to the parent

This is optional. A child can put untrusted text into a new parent turn, which may have broader access. Choose trusted workspaces and keep approval checks enabled. Grant `send_message` on the exact parent and add `return_events` alongside `start_conversation` on a child. Restart both local servers before delegating. The parent can finish its turn after opening the draft.

The first draft now asks for one final line. Use the assignment ID in that draft, for example `Worktabs 01234567-89ab-cdef-0123-456789abcdef question: Which API version?`. Use `result` for a summary or artifact reference, `question` for a decision, or `failure` for an explanation. Keep the text after the space to 512 characters. Do not include secrets or transcripts.

- Only the matching first turn can report. A failed turn can send a generic failure. Worktabs waits for active children. Silence, progress, an ordinary completion and native questions or tool approvals do not send reports. Handle provider dialogs in their own panels.
- A mounted, idle Codex parent can receive a report as tool output. Claude Code still requires **Review**, **Attach once** and your next prompt. A confirmed receipt advances other assignments from that same parent turn. An unrelated parent turn prevents automatic delivery.
- Repeat the original request for its `reply` state if needed. `waiting` means no report yet. `finishing` waits for child activity to end. `queued` waits for the parent. Reopen the same conversation and focus Worktabs to retry a queued report. `sending` includes Claude review. `delivered` verifies the receipt. After a lost acknowledgement or a restart during delivery, `uncertain` requires manual inspection. Worktabs does not resend it.
- The private assignment file now also stores undelivered summaries. Worktabs rechecks both grants and the original credential before dispatch. Keep that file protected. Use `cancel_assignment` with the original `requestId` to suppress a pending report. It cannot recall a sent message, stop the provider or undo changes. Stop the task in its panel if necessary.
