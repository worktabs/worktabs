# Local MCP discovery

Worktabs can answer “Which conversations need my input?” on the same machine. Access is off by default. The listener uses [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) at `http://127.0.0.1:<port>/mcp` on its own port. Leave the development control port off. Requests with an Origin header, a different Host or no valid bearer credential are refused.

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

Each check creates a disposable home, a temporary credential, synthetic conversations and two loopback listeners. The real client receives scripted model responses. The check verifies that only the authorized waiting conversation reaches the second model request. It does not test a live model or the extension panel.
